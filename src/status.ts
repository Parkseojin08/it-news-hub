import type { StoredCheckResult } from "./db/repo";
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

function priorStatus(prev: StoredCheckResult[], name: string, version: string): { status: ResultStatus; required: string | null } {
  const same = prev.find((p) => p.packageName === name && p.installedVersion === version);
  if (same) return { status: same.status, required: same.requiredVersion };
  const byName = prev.filter((p) => p.packageName === name);
  const cr = byName.find((p) => p.status === "change_required");
  if (cr) return { status: "change_required", required: cr.requiredVersion };
  if (byName.some((p) => p.status === "resolved")) return { status: "resolved", required: null };
  return { status: "none", required: null };
}

export function applyResults(
  projectId: string,
  prev: StoredCheckResult[],
  results: PackageResult[],
  opts: { reupload: boolean; now: string },
): { rows: StoredCheckResult[]; transitions: Transition[] } {
  const rows: StoredCheckResult[] = [];
  const transitions: Transition[] = [];
  for (const r of results) {
    if (r.state === "skipped") continue;
    const before = priorStatus(prev, r.name, r.version);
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
