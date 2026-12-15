import semver from "semver";
import type { NpmPackageInfo } from "./npmRegistry";
import type { PackageResult } from "./types";

export interface Recommendation {
  recommended: string | null;
  recommendedKind: PackageResult["recommendedKind"];
  majorChange: boolean;
  noFixVulnIds: string[];
}

/** 레지스트리에 실제로 있는 버전 중, target 이상이고 같은 메이저인 가장 낮은 안정 버전 */
function smallestPublishedAtLeast(target: string, published: string[]): string | null {
  const major = semver.major(target);
  const cands = published
    .filter((v) => semver.valid(v) && !semver.prerelease(v))
    .filter((v) => semver.major(v) === major && semver.gte(v, target))
    .sort(semver.compare);
  return cands[0] ?? null;
}

/**
 * 권장 버전 계산 (명세 3-7)
 * a. 취약점이 있으면: 각 취약점마다 현재와 같은 메이저에서 현재보다 높은 가장 가까운 수정 버전을 고른다.
 *    같은 메이저에 없으면 다음 메이저(현재보다 큰 메이저 중 가장 작은 것)의 가장 낮은 수정 버전을 고르고 "메이저 변경".
 *    모든 취약점을 덮도록 고른 버전 중 가장 높은 것을 권장한다.
 * b. 취약점이 없으면 같은 메이저의 최신 안정 버전을 참고로 보여준다.
 * e. 수정 버전 정보가 없는 취약점은 noFixVulnIds 로 돌려준다.
 */
export function recommend(
  current: string,
  vulns: { id: string; fixedVersions: string[] }[],
  info: NpmPackageInfo,
): Recommendation {
  const curMajor = semver.major(current);

  if (vulns.length === 0) {
    const sameMajor = info.versions
      .filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.major(v) === curMajor)
      .sort(semver.rcompare);
    return {
      recommended: sameMajor[0] ?? null,
      recommendedKind: sameMajor[0] ? "same_major_latest" : null,
      majorChange: false,
      noFixVulnIds: [],
    };
  }

  const noFix: string[] = [];
  const picks: { version: string; majorChange: boolean }[] = [];
  for (const v of vulns) {
    const fixes = v.fixedVersions
      .filter((f) => semver.valid(f))
      .filter((f) => semver.gt(f, current))
      .sort(semver.compare);
    if (fixes.length === 0) {
      noFix.push(v.id);
      continue;
    }
    const same = fixes.find((f) => semver.major(f) === curMajor);
    if (same) {
      picks.push({ version: same, majorChange: false });
    } else {
      const nextMajor = Math.min(...fixes.map((f) => semver.major(f)));
      picks.push({ version: fixes.find((f) => semver.major(f) === nextMajor)!, majorChange: true });
    }
  }

  if (picks.length === 0) {
    return { recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: noFix.sort() };
  }
  const best = picks.reduce((a, b) => (semver.gt(b.version, a.version) ? b : a));
  const majorChange = semver.major(best.version) !== curMajor;
  // 수정 버전이 레지스트리에 그대로 없으면 같은 메이저의 그 이상 가장 가까운 공개 버전을 쓴다
  const published = smallestPublishedAtLeast(best.version, info.versions) ?? best.version;
  return {
    recommended: published,
    recommendedKind: majorChange ? "fix_major_change" : "fix_same_major",
    majorChange,
    noFixVulnIds: noFix.sort(),
  };
}
