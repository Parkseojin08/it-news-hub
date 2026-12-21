import semver from "semver";
import { buildPlacements, mergePlacement } from "./placement";
import type { PackageRef, Placement } from "./types";

/** 읽을 수 있는 lock 파일 형식 */
export type LockFormat = "npm" | "yarn" | "pnpm" | "bun";

export type LockParseResult =
  | { ok: true; format: LockFormat; lockfileVersion: number; packages: PackageRef[]; skipped: PackageRef[] }
  | { ok: false; code: "not_json" | "package_json" | "not_lockfile" | "too_many"; message: string };

/**
 * 한 번에 점검하는 패키지 수 상한 (H-3). 점검 하나가 패키지마다 외부 조회를 일으키므로
 * lock 파일 업로드와 목록 재점검 모두 같은 상한을 쓴다. 큰 모노레포 lock 도 보통 수천 개다.
 */
export const MAX_PACKAGES = 10000;

/** 점검할 수 있는 lock 파일 이름 */
export const LOCK_FILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock"] as const;

const MSG_NOT_LOCK =
  "lock 파일 형식이 아닙니다. package-lock.json, npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml, bun.lock 중 하나를 올려 주세요.";
const MSG_PACKAGE_JSON =
  "package.json 만으로는 설치된 정확한 버전을 알 수 없습니다. 같은 폴더의 lock 파일(package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lock)을 올려 주세요.";
const MSG_BUN_BINARY =
  "bun.lockb(바이너리 형식)는 읽을 수 없습니다. 프로젝트에서 bun install --save-text-lockfile 로 bun.lock 을 만들어 올려 주세요 (bun 1.2 이상은 bun.lock 이 기본).";

/** 레지스트리가 아닌 출처 (git, 파일, 링크, 워크스페이스) */
const NON_REGISTRY = /^(git(\+[a-z]+)?:|git@|github:|gitlab:|bitbucket:|file:|link:|workspace:|portal:|exec:)/i;
/** 레지스트리 tarball 이 아닌 resolved 주소 (GitHub tarball·git 저장소) */
const NON_REGISTRY_URL = /codeload\.github\.com|\.git(#|$)|^git|^file:|^link:/i;

function nameFromPath(path: string): string | null {
  const idx = path.lastIndexOf("node_modules/");
  if (idx < 0) return null;
  return path.slice(idx + "node_modules/".length) || null;
}

/** 레지스트리에서 받은 정확한 버전만 점검 대상이다. git/file/link/url 등은 제외한다. */
function isExactRegistryVersion(v: unknown): v is string {
  return typeof v === "string" && semver.valid(v) !== null;
}

/** "name@range" → [name, range]. 범위 이름(@scope/x)의 첫 @ 는 이름에 속한다 */
function splitSpec(spec: string): [string, string] | null {
  const i = spec.indexOf("@", 1);
  if (i <= 0) return null;
  return [spec.slice(0, i), spec.slice(i + 1)];
}
const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");

/** 형식마다 같은 방식으로 모으고, 상한·정렬을 한 곳에서 한다 */
function collector() {
  const found = new Map<string, PackageRef>();
  const skipped = new Map<string, PackageRef>();
  return {
    add(name: string | null, version: unknown, via?: Placement) {
      if (!name) return;
      const v = typeof version === "string" ? version : "";
      const key = `${name}@${v}`;
      if (isExactRegistryVersion(version)) {
        const prev = found.get(key);
        const merged = via && prev?.via ? mergePlacement(prev.via, via) : (via ?? prev?.via);
        found.set(key, merged ? { name, version, via: merged } : { name, version });
      } else if (v) skipped.set(key, { name, version: v });
    },
    skip(name: string, source: string) {
      skipped.set(`${name}@${source}`, { name, version: source });
    },
    finish(format: LockFormat, lockfileVersion: number): LockParseResult {
      if (found.size > MAX_PACKAGES) {
        return { ok: false, code: "too_many", message: `패키지가 너무 많습니다 (${found.size}개). 한 번에 ${MAX_PACKAGES}개까지 점검합니다.` };
      }
      const sort = (a: PackageRef, b: PackageRef) => (a.name === b.name ? semver.compare(a.version, b.version) : a.name < b.name ? -1 : 1);
      return {
        ok: true,
        format,
        lockfileVersion,
        packages: [...found.values()].sort(sort),
        skipped: [...skipped.values()].sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1)),
      };
    },
  };
}
type Collector = ReturnType<typeof collector>;

/**
 * lock 파일을 읽는다. 형식은 파일 이름이 아니라 내용으로 판단한다 (업로드 이름이 바뀌어도 같은 결과).
 * npm(package-lock.json·npm-shrinkwrap.json), yarn(v1·berry), pnpm(v5~v9), bun(bun.lock) 을 읽는다.
 * 고치는 명령어용 위치 정보(via)는 npm lockfileVersion 2 이상에서만 만든다.
 */
export function parseLockfile(input: string): LockParseResult {
  const text = input.replace(/^\uFEFF/, "");
  if (text.includes("\u0000")) return { ok: false, code: "not_lockfile", message: MSG_BUN_BINARY };
  if (/^# yarn lockfile v1/m.test(text) || /^__metadata:\s*$/m.test(text)) return parseYarn(text);
  if (/^lockfileVersion:\s*['"]?\d/m.test(text) && /^(importers|packages|dependencies|specifiers):/m.test(text)) return parsePnpm(text);

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = parseJsonc(text); // bun.lock 은 끝 쉼표가 있는 JSON 이다
    if (data === undefined) return { ok: false, code: "not_json", message: MSG_NOT_LOCK };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }
  const obj = data as Record<string, unknown>;
  if (isBunLock(obj)) return parseBun(obj);
  return parseNpm(obj);
}

function parseNpm(obj: Record<string, unknown>): LockParseResult {
  const lv = obj.lockfileVersion;
  if (typeof lv !== "number") {
    const looksLikePackageJson =
      "dependencies" in obj || "devDependencies" in obj || "scripts" in obj || "name" in obj;
    return looksLikePackageJson
      ? { ok: false, code: "package_json", message: MSG_PACKAGE_JSON }
      : { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }
  const c = collector();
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
        if (name) c.skip(name, entry.resolved);
        continue;
      }
      c.add(name, entry.version, placements.get(path) ?? { direct: [], parents: [], ranges: [], roots: [], devOnly: entry.dev === true, alias: null });
    }
  } else if (obj.dependencies && typeof obj.dependencies === "object") {
    // lockfileVersion 1: 중첩된 dependencies
    const walk = (deps: Record<string, any>) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (!entry || typeof entry !== "object") continue;
        // 별칭 의존성: "npm:실제이름@버전" (v1)
        const alias = typeof entry.version === "string" ? /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(entry.version) : null;
        if (alias) c.add(alias[1]!, alias[2]);
        else if (typeof entry.resolved === "string" && NON_REGISTRY.test(entry.resolved)) c.skip(name, entry.resolved);
        else c.add(name, entry.version);
        if (entry.dependencies && typeof entry.dependencies === "object") walk(entry.dependencies);
      }
    };
    walk(obj.dependencies as Record<string, any>);
  } else {
    return { ok: false, code: "not_lockfile", message: MSG_NOT_LOCK };
  }
  return c.finish("npm", lv);
}

/** 끝 쉼표를 허용하는 JSON (문자열 안은 건드리지 않는다). 읽지 못하면 undefined */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

function isBunLock(obj: Record<string, unknown>): boolean {
  if (!obj.workspaces || typeof obj.workspaces !== "object" || !obj.packages || typeof obj.packages !== "object") return false;
  const first = Object.values(obj.packages as Record<string, unknown>)[0];
  return first === undefined || Array.isArray(first);
}

/** bun.lock 키("send/ms", "@a/b/@c/d")를 설치 경로 조각으로 (범위 이름은 두 조각이 한 이름) */
function bunKeyParts(key: string): string[] {
  const raw = key.split("/");
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) out.push(raw[i]!.startsWith("@") && i + 1 < raw.length ? `${raw[i]}/${raw[++i]}` : raw[i]!);
  return out;
}

/**
 * bun.lock: packages 값은 ["name@version", registry, {deps}, integrity]. 키는 설치 위치("send/ms" = send 아래 ms, 별칭이면 폴더 이름).
 * 고치는 명령어를 만들 수 있도록 npm lock 과 같은 모양(node_modules 경로)으로 바꿔 위치를 계산한다.
 * workspaces 의 "" 는 루트, 그 밖은 워크스페이스 폴더이고 직접 의존성을 선언한다.
 */
function parseBun(obj: Record<string, unknown>): LockParseResult {
  const c = collector();
  const npmLike: Record<string, any> = {};
  for (const [path, w] of Object.entries((obj.workspaces ?? {}) as Record<string, any>)) {
    if (!w || typeof w !== "object") continue;
    npmLike[path] = {
      name: w.name,
      dependencies: w.dependencies,
      devDependencies: w.devDependencies,
      optionalDependencies: w.optionalDependencies,
      peerDependencies: w.peerDependencies,
    };
  }
  const entries: { nm: string; name: string; version: string }[] = [];
  for (const [key, entry] of Object.entries(obj.packages as Record<string, unknown>)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const sp = splitSpec(entry[0]);
    if (!sp) continue;
    const [name, version] = sp;
    const nm = bunKeyParts(key).map((p) => `node_modules/${p}`).join("/");
    if (/^(workspace|root):/.test(version)) {
      npmLike[nm] = { link: true }; // 내 워크스페이스
      continue;
    }
    const meta = (entry[2] && typeof entry[2] === "object" ? entry[2] : {}) as Record<string, any>;
    npmLike[nm] = { name, version, dependencies: meta.dependencies, optionalDependencies: meta.optionalDependencies, peerDependencies: meta.peerDependencies };
    entries.push({ nm, name, version });
  }
  const placements = buildPlacements(npmLike);
  for (const e of entries) {
    if (isExactRegistryVersion(e.version)) {
      const via = placements.get(e.nm);
      c.add(e.name, e.version, via ? { ...via, pm: "bun" } : { direct: [], parents: [], ranges: [], roots: [], devOnly: false, alias: null, pm: "bun" });
    } else c.skip(e.name, e.version);
  }
  return c.finish("bun", typeof obj.lockfileVersion === "number" ? obj.lockfileVersion : 0);
}

/**
 * yarn.lock (v1·berry). 항목 머리줄("a@^1, a@^1.2":) 아래 2칸 들여쓴 version·resolved·resolution 만 읽는다.
 * v1 은 version + resolved 주소, berry 는 resolution("이름@npm:버전") 으로 레지스트리 여부를 판단한다.
 */
function parseYarn(text: string): LockParseResult {
  const c = collector();
  const berry = /^__metadata:\s*$/m.test(text);
  const meta = /^__metadata:\s*\n\s+version:\s*(\d+)/m.exec(text);
  let header: string | null = null;
  let fields: Record<string, string> = {};
  const flush = () => {
    if (header === null || header === "__metadata") return;
    const firstSpec = unquote(header.split(",")[0]!);
    const sp = splitSpec(firstSpec);
    if (!sp) return;
    if (berry) {
      const res = fields.resolution ? splitSpec(fields.resolution) : null;
      if (!res) return;
      let [name, src] = res;
      if (src.startsWith("patch:")) {
        // 패치한 레지스트리 패키지: "patch:이름@npm%3A1.2.3#..." → 원래 버전으로 본다
        const inner = splitSpec(decodeURIComponent(src.slice(6).split("#")[0]!));
        if (!inner) return c.skip(name, src);
        [name, src] = inner;
      }
      if (/^(workspace):/.test(src)) return;
      if (src.startsWith("npm:") && isExactRegistryVersion(src.slice(4))) return c.add(name, src.slice(4));
      return c.skip(name, src);
    }
    let [name, range] = sp;
    if (range.startsWith("npm:")) {
      const real = splitSpec(range.slice(4)); // 별칭 "x@npm:실제이름@범위"
      if (real) [name, range] = real;
    }
    const resolved = fields.resolved ?? "";
    if (NON_REGISTRY.test(range) || NON_REGISTRY_URL.test(resolved)) return c.skip(name, resolved || range);
    c.add(name, fields.version);
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (!line.startsWith(" ") && line.endsWith(":")) {
      flush();
      header = line.slice(0, -1).trim();
      fields = {};
      continue;
    }
    const m = /^ {2}(version|resolved|resolution):?\s+(.+)$/.exec(line);
    if (m) fields[m[1]!] = unquote(m[2]!);
  }
  flush();
  return c.finish("yarn", berry ? Number(meta?.[1] ?? 0) : 1);
}

/**
 * pnpm-lock.yaml (v5~v9). 맨 위 packages: 아래 2칸 들여쓴 키만 읽는다.
 * v9 "이름@버전", v6 "/이름@버전(peer)", v5 "/이름/버전_peer". 버전이 정확한 semver 가 아니면(git·tarball·file) 제외 목록으로.
 */
function parsePnpm(text: string): LockParseResult {
  const c = collector();
  const lv = Number(/^lockfileVersion:\s*['"]?([\d.]+)/m.exec(text)?.[1] ?? 0);
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inPackages = /^packages:\s*$/.test(line);
      continue;
    }
    if (!inPackages) continue;
    const m = /^ {2}(\S.*):\s*$/.exec(line);
    if (!m) continue;
    let key = unquote(m[1]!);
    const registryKey = key.startsWith("/");
    if (registryKey) key = key.slice(1);
    key = key.split("(")[0]!;
    // v5 이하: "이름/버전_peer@버전" (버전 뒤 _ 부터는 peer 표시)
    const v5 = lv < 6 && registryKey ? /^((?:@[^/]+\/)?[^/@]+)\/(\d+\.\d+\.\d+[^/_]*)(?:_.*)?$/.exec(key) : null;
    const sp: [string, string] | null = v5 ? [v5[1]!, v5[2]!] : splitSpec(key);
    if (!sp) {
      c.skip(key, key);
      continue;
    }
    const [name, version] = sp;
    if (isExactRegistryVersion(version)) c.add(name, version);
    else c.skip(name, version);
  }
  return c.finish("pnpm", lv);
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
