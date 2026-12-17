import semver from "semver";
import { buildPlacements, mergePlacement } from "./placement";
import type { PackageRef, Placement } from "./types";

export type LockParseResult =
  | { ok: true; lockfileVersion: number; packages: PackageRef[]; skipped: PackageRef[] }
  | { ok: false; code: "not_json" | "package_json" | "not_lockfile" | "too_many"; message: string };

/**
 * 한 번에 점검하는 패키지 수 상한 (H-3). 점검 하나가 패키지마다 외부 조회를 일으키므로
 * lock 파일 업로드와 목록 재점검 모두 같은 상한을 쓴다. 큰 모노레포 lock 도 보통 수천 개다.
 */
export const MAX_PACKAGES = 10000;

const MSG_NOT_LOCK =
  "package-lock.json 형식이 아닙니다. 프로젝트 루트의 package-lock.json 파일을 올려 주세요 (npm install 로 생성됩니다).";
const MSG_PACKAGE_JSON =
  "package.json 만으로는 설치된 정확한 버전을 알 수 없습니다. 같은 폴더의 package-lock.json 파일을 올려 주세요.";

/** 레지스트리가 아닌 출처 (git, 파일, 링크, 워크스페이스) */
const NON_REGISTRY = /^(git(\+[a-z]+)?:|git@|github:|gitlab:|bitbucket:|file:|link:|workspace:)/i;

function nameFromPath(path: string): string | null {
  const idx = path.lastIndexOf("node_modules/");
  if (idx < 0) return null;
  return path.slice(idx + "node_modules/".length) || null;
}

/** 레지스트리에서 받은 정확한 버전만 점검 대상이다. git/file/link/url 등은 제외한다. */
function isExactRegistryVersion(v: unknown): v is string {
  return typeof v === "string" && semver.valid(v) !== null;
}

export function parseLockfile(text: string): LockParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, code: "not_json", message: MSG_NOT_LOCK };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }
  const obj = data as Record<string, unknown>;
  const lv = obj.lockfileVersion;
  if (typeof lv !== "number") {
    const looksLikePackageJson =
      "dependencies" in obj || "devDependencies" in obj || "scripts" in obj || "name" in obj;
    return looksLikePackageJson
      ? { ok: false, code: "package_json", message: MSG_PACKAGE_JSON }
      : { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }

  const found = new Map<string, PackageRef>();
  const skipped = new Map<string, PackageRef>();
  const add = (name: string | null, version: unknown, via?: Placement) => {
    if (!name) return;
    const v = typeof version === "string" ? version : "";
    const key = `${name}@${v}`;
    if (isExactRegistryVersion(version)) {
      const prev = found.get(key);
      const merged = via && prev?.via ? mergePlacement(prev.via, via) : (via ?? prev?.via);
      found.set(key, merged ? { name, version, via: merged } : { name, version });
    } else if (v) skipped.set(key, { name, version: v });
  };

  const packages = obj.packages;
  if (lv >= 2 && packages && typeof packages === "object") {
    const placements = buildPlacements(packages as Record<string, any>);
    for (const [path, entry] of Object.entries(packages as Record<string, any>)) {
      if (path === "" || !entry || typeof entry !== "object") continue; // 루트 프로젝트
      if (entry.link === true) continue; // 워크스페이스 링크
      // node_modules 밖 경로는 워크스페이스 원본(packages/a 등)이다. 레지스트리 패키지가 아니다
      if (!path.includes("node_modules/")) continue;
      const name = typeof entry.name === "string" ? entry.name : nameFromPath(path);
      // git·파일·링크 의존성은 version 이 semver 여도 레지스트리 버전이 아니다 (같은 이름 공개 패키지와 잘못 대조 방지)
      if (typeof entry.resolved === "string" && NON_REGISTRY.test(entry.resolved)) {
        if (name) skipped.set(`${name}@${entry.resolved}`, { name, version: entry.resolved });
        continue;
      }
      add(name, entry.version, placements.get(path) ?? { direct: [], parents: [], ranges: [], roots: [], devOnly: entry.dev === true, alias: null });
    }
  } else if (obj.dependencies && typeof obj.dependencies === "object") {
    // lockfileVersion 1: 중첩된 dependencies
    const walk = (deps: Record<string, any>) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (!entry || typeof entry !== "object") continue;
        // 별칭 의존성: "npm:실제이름@버전" (v1)
        const alias = typeof entry.version === "string" ? /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(entry.version) : null;
        if (alias) add(alias[1]!, alias[2]);
        else if (typeof entry.resolved === "string" && NON_REGISTRY.test(entry.resolved)) skipped.set(`${name}@${entry.resolved}`, { name, version: entry.resolved });
        else add(name, entry.version);
        if (entry.dependencies && typeof entry.dependencies === "object") walk(entry.dependencies);
      }
    };
    walk(obj.dependencies as Record<string, any>);
  } else {
    return { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }

  if (found.size > MAX_PACKAGES) {
    return {
      ok: false,
      code: "too_many",
      message: `패키지가 너무 많습니다 (${found.size}개). 한 번에 ${MAX_PACKAGES}개까지 점검합니다.`,
    };
  }

  const sort = (a: PackageRef, b: PackageRef) =>
    a.name === b.name ? semver.compare(a.version, b.version) : a.name < b.name ? -1 : 1;
  return {
    ok: true,
    lockfileVersion: lv,
    packages: [...found.values()].sort(sort),
    skipped: [...skipped.values()].sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1)),
  };
}

/** 클라이언트가 보낸 의존성 목록(재점검용) 검증 */
export function validatePackageList(input: unknown): PackageRef[] | null {
  if (!Array.isArray(input) || input.length > MAX_PACKAGES) return null;
  const out: PackageRef[] = [];
  for (const p of input) {
    if (!p || typeof p.name !== "string" || !isExactRegistryVersion(p.version)) return null;
    if (p.name.length > 214) return null;
    // via 모양은 라우트의 zod 스키마가 이미 확인했다
    out.push(p.via && typeof p.via === "object" ? { name: p.name, version: p.version, via: p.via as Placement } : { name: p.name, version: p.version });
  }
  return out;
}
