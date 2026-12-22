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
  /** 악성 배포판 기록. 수정 버전이 적혀 있지 않아도 영향받지 않는 버전으로 옮기면 된다 */
  malicious?: boolean;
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
 * 악성 버전에서 벗어날 가장 가까운 공개 안정 버전. 같은 메이저의 위 → 같은 메이저의 아래 → 다음 메이저 → 이전 메이저 순으로 찾는다.
 * 지원 중단(deprecated)된 버전은 다른 것이 없을 때만 고른다
 */
function nearestSafe(current: string, info: NpmPackageInfo, avoid: VulnForRecommend[]): string | null {
  const major = semver.major(current);
  const ok = info.versions.filter((v) => semver.valid(v) && !semver.prerelease(v) && v !== current && !avoid.some((x) => x.affects?.(v)));
  const pick = (list: string[]): string | null => {
    const up = list.filter((v) => semver.gt(v, current)).sort(semver.compare);
    const down = list.filter((v) => semver.lt(v, current)).sort(semver.rcompare);
    const same = (v: string) => semver.major(v) === major;
    return up.find(same) ?? down.find(same) ?? up[0] ?? down[0] ?? null;
  };
  return pick(ok.filter((v) => !info.deprecated[v])) ?? pick(ok);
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
 * f. 악성 배포판은 수정 버전이 적혀 있지 않아도, 영향받지 않는 가장 가까운 공개 버전을 권한다 (더 낮은 버전일 수 있다).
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
  /** 수정 버전 없이 버전 목록만 있는 악성 기록 */
  const escape = vulns.filter((v) => v.malicious && v.affects && !nearestFixAbove(current, v.fixedVersions));
  let candidate: string | null = null;
  for (const v of vulns) {
    if (escape.includes(v)) continue;
    const pick = nearestFixAbove(current, v.fixedVersions);
    if (!pick) {
      noFix.add(v.id);
      continue;
    }
    if (!candidate || semver.gt(pick, candidate)) candidate = pick;
  }
  if (!candidate && escape.length === 0) {
    return { recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: [...noFix].sort() };
  }

  // 수정 버전이 레지스트리에 그대로 없으면 같은 메이저의 그 이상 가장 가까운 공개 버전을 쓴다
  // 같은 메이저에 없으면 그보다 높은 가장 가까운 공개 버전(다음 메이저), 그것도 없으면 수정 버전 그대로
  const publish = (v: string) => smallestPublishedAtLeast(v, info.versions) ?? smallestPublishedAbove(v, info.versions) ?? v;
  if (candidate) candidate = publish(candidate);

  for (let round = 0; candidate && round < MAX_ROUNDS; round++) {
    let next: string | null = null;
    for (const v of vulns) {
      if (noFix.has(v.id) || escape.includes(v) || !v.affects || !v.affects(candidate)) continue;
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

  if (escape.length && (!candidate || escape.some((v) => v.affects!(candidate!)))) {
    // 다른 취약점도 피하는 버전을 먼저 찾고, 없으면 악성 버전만이라도 피한다
    const safe = nearestSafe(current, info, vulns.filter((v) => !noFix.has(v.id))) ?? nearestSafe(current, info, escape);
    if (safe) candidate = safe;
    else for (const v of escape) noFix.add(v.id);
    if (safe) for (const v of vulns) if (!escape.includes(v) && v.affects?.(safe)) noFix.add(v.id);
  }
  if (!candidate) return { recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: [...noFix].sort() };

  const majorChange = semver.major(candidate) !== curMajor;
  return {
    recommended: candidate,
    recommendedKind: majorChange ? "fix_major_change" : "fix_same_major",
    majorChange,
    noFixVulnIds: [...noFix].sort(),
  };
}
