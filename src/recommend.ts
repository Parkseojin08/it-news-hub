import semver from "semver";
import type { NpmPackageInfo } from "./npmRegistry";
import type { PackageResult } from "./types";

export interface Recommendation {
  recommended: string | null;
  recommendedKind: PackageResult["recommendedKind"];
  majorChange: boolean;
  noFixVulnIds: string[];
}

export interface VulnForRecommend {
  id: string;
  fixedVersions: string[];
  /** 이 버전이 이 취약점의 영향 범위에 드는지 (OSV ranges 평가). 없으면 재검증하지 않는다 */
  affects?: (version: string) => boolean;
}

/** 재검증 반복 상한 (취약점 수보다 많이 돌 일은 없다) */
const MAX_ROUNDS = 50;

/** 레지스트리에 실제로 있는 버전 중, target 이상이고 같은 메이저인 가장 낮은 안정 버전 */
function smallestPublishedAtLeast(target: string, published: string[]): string | null {
  const major = semver.major(target);
  const cands = published
    .filter((v) => semver.valid(v) && !semver.prerelease(v))
    .filter((v) => semver.major(v) === major && semver.gte(v, target))
    .sort(semver.compare);
  return cands[0] ?? null;
}

/** target 이상인 공개 안정 버전 중 가장 낮은 것 (메이저 무관) */
function smallestPublishedAbove(target: string, published: string[]): string | null {
  return published.filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.gte(v, target)).sort(semver.compare)[0] ?? null;
}

/** base 보다 높은 수정 버전 중: base 와 같은 메이저에서 가장 가까운 것, 없으면 다음 메이저의 가장 낮은 것 */
function nearestFixAbove(base: string, fixedVersions: string[]): string | null {
  const fixes = fixedVersions.filter((f) => semver.valid(f) && semver.gt(f, base)).sort(semver.compare);
  if (fixes.length === 0) return null;
  const same = fixes.find((f) => semver.major(f) === semver.major(base));
  if (same) return same;
  const nextMajor = Math.min(...fixes.map((f) => semver.major(f)));
  return fixes.find((f) => semver.major(f) === nextMajor)!;
}

/**
 * 권장 버전 계산 (명세 3-7)
 * a. 취약점이 있으면: 각 취약점마다 현재와 같은 메이저에서 현재보다 높은 가장 가까운 수정 버전을 고른다.
 *    같은 메이저에 없으면 다음 메이저(현재보다 큰 메이저 중 가장 작은 것)의 가장 낮은 수정 버전을 고르고 "메이저 변경".
 *    고른 버전 중 가장 높은 것을 후보로 하고, 후보가 어떤 취약점의 영향 범위에 다시 들면
 *    그 취약점의 후보 이후 수정 버전으로 올려 다시 확인한다 (모든 취약점에서 벗어날 때까지).
 *    후보 이후로 벗어날 수정 버전이 없는 취약점은 "수정 버전 없음"으로 돌려준다.
 * b. 취약점이 없으면 같은 메이저의 최신 안정 버전을 참고로 보여준다.
 * e. 수정 버전 정보가 없는 취약점은 noFixVulnIds 로 돌려준다.
 */
export function recommend(current: string, vulns: VulnForRecommend[], info: NpmPackageInfo): Recommendation {
  const curMajor = semver.major(current);

  if (vulns.length === 0) {
    // 같은 메이저의 최신 안정 버전 (현재보다 낮거나 deprecated 인 버전은 권하지 않는다)
    const sameMajor = info.versions
      .filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.major(v) === curMajor)
      .filter((v) => semver.gte(v, current) && !info.deprecated[v])
      .sort(semver.rcompare);
    return {
      recommended: sameMajor[0] ?? null,
      recommendedKind: sameMajor[0] ? "same_major_latest" : null,
      majorChange: false,
      noFixVulnIds: [],
    };
  }

  const noFix = new Set<string>();
  let candidate: string | null = null;
  for (const v of vulns) {
    const pick = nearestFixAbove(current, v.fixedVersions);
    if (!pick) {
      noFix.add(v.id);
      continue;
    }
    if (!candidate || semver.gt(pick, candidate)) candidate = pick;
  }
  if (!candidate) {
    return { recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: [...noFix].sort() };
  }

  // 수정 버전이 레지스트리에 그대로 없으면 같은 메이저의 그 이상 가장 가까운 공개 버전을 쓴다
  // 같은 메이저에 없으면 그보다 높은 가장 가까운 공개 버전(다음 메이저), 그것도 없으면 수정 버전 그대로
  const publish = (v: string) => smallestPublishedAtLeast(v, info.versions) ?? smallestPublishedAbove(v, info.versions) ?? v;
  candidate = publish(candidate);

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let next: string | null = null;
    for (const v of vulns) {
      if (noFix.has(v.id) || !v.affects || !v.affects(candidate)) continue;
      const up = nearestFixAbove(candidate, v.fixedVersions);
      if (!up) {
        noFix.add(v.id); // 후보 이후로 이 취약점을 벗어나는 수정 버전이 없다
        continue;
      }
      if (!next || semver.gt(up, next)) next = up;
    }
    if (!next) break;
    candidate = publish(next);
  }

  const majorChange = semver.major(candidate) !== curMajor;
  return {
    recommended: candidate,
    recommendedKind: majorChange ? "fix_major_change" : "fix_same_major",
    majorChange,
    noFixVulnIds: [...noFix].sort(),
  };
}
