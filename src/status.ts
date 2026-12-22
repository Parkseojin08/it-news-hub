import type { StoredCheckResult } from "./db/repo";
import { fitsBySource, fitsRanges } from "./placement";
import type { KnownVulns, PackageResult, ResultStatus, VulnSummary } from "./types";

/**
 * 점검 결과 상태 (명세 7)
 * (없음)    + 점검에서 취약점 발견                     → 변경 필요
 * 변경 필요 + 권장 버전 이상으로 올린 lock 파일 재업로드 → 해결됨
 * 변경 필요 + 재점검에서 취약점 없음(권고 철회 등)        → 해결됨 (Q-04)
 * 해결됨    + 새 권고가 그 버전에 해당                 → 변경 필요
 */
export interface Transition {
  packageName: string;
  version: string;
  from: ResultStatus;
  to: ResultStatus;
  result: PackageResult;
}

/**
 * 알릴 일. 직전 결과와 비교해 새로 생긴 것만 담는다 (B-11)
 * - new: "변경 필요"로 바뀌었다
 * - advisory: 이미 "변경 필요"인데 새 취약점이 나왔다
 * - kev: 알던 취약점이 "실제 공격 중"이 됐다
 */
export type FindingReason = "new" | "advisory" | "kev";
export interface Finding {
  packageName: string;
  version: string;
  reason: FindingReason;
  vulnIds: string[];
  result: PackageResult;
}

const idsOf = (v: VulnSummary) => [v.id, ...v.aliases];

/** 저장된 결과가 알던 취약점. 확인에 실패한 결과는 그 전 것을 이어받고, 그것도 없으면 모른다(null) */
function knownOf(row: StoredCheckResult): KnownVulns | null {
  if (row.result.state === "failed") return row.result.known ?? null;
  return { ids: row.result.vulns.flatMap(idsOf), kev: row.result.vulns.filter((v) => v.activelyExploited).flatMap(idsOf) };
}

/** 이 버전, 또는 이 버전으로 바뀌며 사라진 옛 버전에서 알던 취약점 */
function knownVulns(prev: StoredCheckResult[], name: string, version: string, currentKeys: Set<string>): KnownVulns | null {
  const rows = prev.filter((p) => p.packageName === name && (p.installedVersion === version || !currentKeys.has(`${name}@${p.installedVersion}`)));
  const known = rows.map(knownOf);
  // 변경 필요인데 무엇 때문인지 모르는 기록이 있으면 새것인지 가릴 수 없다
  if (rows.some((r, i) => !known[i] && r.status === "change_required")) return null;
  return { ids: known.flatMap((k) => k?.ids ?? []), kev: known.flatMap((k) => k?.kev ?? []) };
}

/**
 * 이전 상태. 같은 이름·버전 기록이 있으면 그것을 쓴다.
 * 없으면 같은 이름의 이전 기록을 이어받되, 그 이전 버전이 지금 의존성에서 사라졌을 때(버전을 올린 경우)만 이어받는다.
 * 이전 버전이 아직 남아 있으면 새 버전은 새 패키지처럼 "없음"에서 시작한다 (리뷰 M: 해결됨·변경 필요 동시 표시 방지).
 */
function priorStatus(
  prev: StoredCheckResult[],
  name: string,
  version: string,
  currentKeys: Set<string>,
): { status: ResultStatus; required: string | null } {
  const same = prev.find((p) => p.packageName === name && p.installedVersion === version);
  const byName = prev.filter((p) => p.packageName === name && !currentKeys.has(`${p.packageName}@${p.installedVersion}`));
  const cr = byName.find((p) => p.status === "change_required");
  // 이 버전이 이미 "없음"으로 있었어도(여러 lock 중 일부만 먼저 올린 경우), 변경 필요였던 옛 버전이 이제 모두 사라졌으면 이어받는다
  if (same && !(same.status === "none" && cr)) return { status: same.status, required: same.requiredVersion };
  if (cr) return { status: "change_required", required: cr.requiredVersion };
  if (byName.some((p) => p.status === "resolved")) return { status: "resolved", required: null };
  return { status: "none", required: null };
}

export function applyResults(
  projectId: string,
  prev: StoredCheckResult[],
  results: PackageResult[],
  /** reupload: 재업로드 여부. Q-04 결정으로 해결 판정에는 쓰지 않고(취약점 0개면 해결됨) 호출 맥락 기록용으로만 둔다 */
  opts: { reupload: boolean; now: string; currentKeys?: Set<string> },
): { rows: StoredCheckResult[]; transitions: Transition[]; findings: Finding[] } {
  // 지금 의존성 전체의 name@version. 일부만 다시 계산할 때는 호출하는 쪽이 넘긴다
  const currentKeys = opts.currentKeys ?? new Set(results.map((r) => `${r.name}@${r.version}`));
  const rows: StoredCheckResult[] = [];
  const transitions: Transition[] = [];
  const findings: Finding[] = [];
  for (const fresh of results) {
    if (fresh.state === "skipped") continue;
    // 목록만으로 다시 점검한 결과(권고 대조·재점검)에는 lock 위치·출처 파일이 없다. 같은 설치본의 이전 결과에서 이어받는다
    const before0 = fresh.via && fresh.sources ? null : prev.find((p) => p.packageName === fresh.name && p.installedVersion === fresh.version)?.result;
    let r: PackageResult = fresh;
    if (before0?.via && !fresh.via) r = { ...r, via: before0.via, fitsParents: fitsRanges(fresh.recommended, before0.via.ranges) };
    if (before0?.sources && !fresh.sources) {
      r = { ...r, sources: before0.sources };
      if (before0.viaBySource) r = { ...r, viaBySource: before0.viaBySource, fitsBySource: fitsBySource(fresh.recommended, before0.viaBySource) };
    }
    const before = priorStatus(prev, r.name, r.version, currentKeys);
    let status: ResultStatus = before.status;
    let required = before.required;
    const known = knownVulns(prev, r.name, r.version, currentKeys);
    const find = (reason: FindingReason, vulns: VulnSummary[]) => {
      if (vulns.length) findings.push({ packageName: r.name, version: r.version, reason, vulnIds: vulns.map((v) => v.id).sort(), result: r });
    };

    if (r.state === "failed") {
      // 확인 실패는 상태를 바꾸지 않는다 ("문제 없음"으로 보지 않는다)
      if (known?.ids.length) r = { ...r, known };
    } else if (r.vulns.length > 0) {
      status = "change_required";
      required = r.recommended;
      if (before.status !== "change_required") find("new", r.vulns);
      else if (known) {
        const isNew = (v: VulnSummary) => !idsOf(v).some((id) => known.ids.includes(id));
        find("advisory", r.vulns.filter(isNew));
        find("kev", r.vulns.filter((v) => v.activelyExploited && !isNew(v) && !idsOf(v).some((id) => known.kev.includes(id))));
      }
    } else if (before.status === "change_required") {
      // 점검 완료 + 취약점 없음이면 해결됨.
      // - 권장 버전 이상으로 올린 lock 재업로드 (명세 7 상태표)
      // - 재업로드 없이 취약점이 사라진 경우(권고 철회, OSV 기록 수정)도 해결됨으로 둔다 (docs/issues.md Q-04)
      status = "resolved";
      required = null;
    }

    if (status !== before.status) {
      // 같은 패키지 이름의 이전 상태가 이미 "변경 필요"였으면 새 전이로 보지 않는다
      transitions.push({ packageName: r.name, version: r.version, from: before.status, to: status, result: r });
    }
    rows.push({
      projectId,
      packageName: r.name,
      installedVersion: r.version,
      status,
      requiredVersion: required,
      result: r,
      checkedAt: opts.now,
    });
  }
  return { rows, transitions, findings };
}
