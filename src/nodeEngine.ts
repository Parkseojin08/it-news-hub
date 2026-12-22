import semver from "semver";
import type { NpmPackageInfo } from "./npmRegistry";
import type { NodeNeed } from "./types";

/** 이보다 낮은 Node 만 막는 요구는 알리지 않는다 (Node 12 는 2022-04 지원 종료. ">=4" 같은 옛 표기가 대부분이다) */
const MIN_NOTABLE_MAJOR = 14;

/** engines.node 가 허용하는 가장 낮은 Node 버전. 읽을 수 없으면 null */
function lowestNode(range: string | undefined): semver.SemVer | null {
  if (!range) return null;
  try {
    return semver.minVersion(range);
  } catch {
    return null;
  }
}

/** "이름@^권장" 으로 설치할 때 실제로 받게 되는 버전: latest 가 범위 안이면 latest, 아니면 범위 안 가장 높은 버전 */
export function installedBy(recommended: string, info: NpmPackageInfo): string {
  const range = `^${recommended}`;
  if (info.latest && semver.satisfies(info.latest, range) && !info.deprecated[info.latest]) return info.latest;
  const inRange = info.versions.filter((v) => semver.satisfies(v, range));
  return semver.maxSatisfying(inRange.filter((v) => !info.deprecated[v]), range) ?? semver.maxSatisfying(inRange, range) ?? recommended;
}

/**
 * 고치는 명령어로 설치될 버전이 지금 버전보다 높은 Node 를 요구하는지.
 * 요구가 그대로거나 낮아지면, 또는 레지스트리에 정보가 없으면 null.
 */
export function nodeNeed(current: string, recommended: string, info: NpmPackageInfo): NodeNeed | null {
  if (!semver.valid(recommended)) return null;
  const version = installedBy(recommended, info);
  const requires = info.engines?.[version];
  const need = lowestNode(requires);
  if (!requires || !need || need.major < MIN_NOTABLE_MAJOR) return null;
  const before = lowestNode(info.engines?.[current]);
  if (before && semver.gte(before, need)) return null;
  return { version, requires, min: need.version };
}
