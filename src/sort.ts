import semver from "semver";
import type { PackageResult } from "./types";

/**
 * 표시 순서 (명세 3-8): 악성 패키지 → 실제 공격 중 → 심각도 높은 순 → deprecated → 나머지.
 * "나머지" 안에서는 확인 실패를 먼저 두어 놓치지 않게 한다. 같은 순위는 이름·버전 순.
 */
function rank(p: PackageResult): number {
  if (p.malicious) return 0; // 점수가 없는 경우가 많아 따로 올린다
  if (p.activelyExploited) return 1;
  if (p.vulns.length > 0) return 2;
  if (p.deprecated) return 3;
  if (p.state === "failed") return 4;
  return 5;
}

export function sortResults(list: PackageResult[]): PackageResult[] {
  return [...list].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    const s = (b.maxScore ?? -1) - (a.maxScore ?? -1);
    if (s !== 0) return s;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return semver.valid(a.version) && semver.valid(b.version) ? semver.compare(a.version, b.version) : a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
  });
}
