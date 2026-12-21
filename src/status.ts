import type { StoredCheckResult } from "./db/repo";
import { fitsBySource, fitsRanges } from "./placement";
import type { PackageResult, ResultStatus } from "./types";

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
): { rows: StoredCheckResult[]; transitions: Transition[] } {
  // 지금 의존성 전체의 name@version. 일부만 다시 계산할 때는 호출하는 쪽이 넘긴다
  const currentKeys = opts.currentKeys ?? new Set(results.map((r) => `${r.name}@${r.version}`));
  const rows: StoredCheckResult[] = [];
  const transitions: Transition[] = [];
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

    if (r.state === "failed") {
      // 확인 실패는 상태를 바꾸지 않는다 ("문제 없음"으로 보지 않는다)
    } else if (r.vulns.length > 0) {
      status = "change_required";
      required = r.recommended;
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
  return { rows, transitions };
}
