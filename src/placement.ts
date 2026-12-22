import semver from "semver";
import type { Placement } from "./types";

/** 상위 패키지 이름을 남기는 상한. 아주 흔한 패키지도 보통 수백 개를 넘지 않는다 */
export const MAX_PARENTS = 500;
/** 예전에는 상위 패키지를 5개까지만 남겼다. 5개 이상이면 잘리지 않았다는 표시를 함께 둔다 */
const OLD_PARENT_LIMIT = 5;

/** 상위 패키지 목록과 "빠짐없음" 표시. npm·yarn 의 버전 강제는 상위 패키지마다 키를 만들어서 하나라도 빠지면 취약한 버전이 남는다 */
export function parentList(all: Iterable<string>, complete = true): Pick<Placement, "parents" | "parentsAll"> {
  const parents = [...new Set(all)].sort();
  if (parents.length < OLD_PARENT_LIMIT) return { parents };
  return complete && parents.length <= MAX_PARENTS ? { parents, parentsAll: true } : { parents: parents.slice(0, MAX_PARENTS) };
}
export const hasAllParents = (p: Placement) => p.parentsAll === true || p.parents.length < OLD_PARENT_LIMIT;

/**
 * lockfileVersion 2·3 의 packages 맵에서 설치본마다 위치를 계산한다.
 * - 직접 의존성: 루트("")나 워크스페이스 원본 경로가 선언했고, Node 해석 규칙으로 그 설치본에 닿는 경우
 * - 상위 범위: node_modules 안의 패키지가 선언한 범위 중 그 설치본에 닿는 것
 * 네트워크 없이 lock 파일만으로 결정되므로 같은 파일이면 결과가 같다.
 */
export function buildPlacements(packages: Record<string, any>): Map<string, Placement> {
  const out = new Map<string, Placement>();
  const parentSets = new Map<string, { parents: Set<string>; ranges: Set<string> }>();
  /** 설치본 → 그것을 쓰는 node_modules 안 설치본 경로 */
  const usedBy = new Map<string, Set<string>>();
  const get = (path: string): Placement => {
    let p = out.get(path);
    if (!p) {
      const entry = packages[path] ?? {};
      const folder = folderName(path);
      const real = typeof entry.name === "string" ? entry.name : folder;
      p = { direct: [], parents: [], ranges: [], roots: [], devOnly: entry.dev === true, alias: real && folder && real !== folder ? folder : null };
      out.set(path, p);
      parentSets.set(path, { parents: new Set(), ranges: new Set() });
    }
    return p;
  };

  for (const [from, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== "object" || entry.link === true) continue;
    const inNodeModules = from.includes("node_modules/");
    const fields: [string, Placement["direct"][number]["kind"]][] = [
      ["dependencies", "prod"],
      ["optionalDependencies", "optional"],
      ["peerDependencies", "peer"],
    ];
    // 설치된 패키지의 devDependencies 는 설치되지 않는다. 루트·워크스페이스 것만 본다
    if (!inNodeModules) fields.push(["devDependencies", "dev"]);
    for (const [field, kind] of fields) {
      const deps = entry[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [dep, range] of Object.entries(deps)) {
        if (typeof range !== "string") continue;
        const target = resolveFrom(packages, from, dep);
        if (!target) continue;
        const p = get(target);
        if (inNodeModules) {
          const s = parentSets.get(target)!;
          s.parents.add(typeof entry.name === "string" ? entry.name : (folderName(from) ?? from));
          s.ranges.add(range);
          if (!usedBy.has(target)) usedBy.set(target, new Set());
          usedBy.get(target)!.add(from);
        } else if (!p.direct.some((d) => d.workspace === from)) {
          // 같은 자리에서 dependencies 와 peerDependencies 에 함께 있으면 앞의 것(prod)을 쓴다
          p.direct.push({ workspace: from, kind });
        }
      }
    }
  }

  // 직접 의존성에서 시작해 아래로 내려가며, 각 설치본에 닿는 직접 의존성 이름을 모은다
  const rootsOf = new Map<string, Set<string>>();
  const realName = (path: string) => (typeof packages[path]?.name === "string" ? packages[path].name : folderName(path)) ?? path;
  const uses = new Map<string, string[]>(); // 부모 → 자식 (usedBy 의 반대)
  for (const [child, parents] of usedBy) for (const par of parents) uses.set(par, [...(uses.get(par) ?? []), child]);
  for (const [path, p] of out) {
    if (p.direct.length === 0) continue;
    const name = realName(path);
    const stack = [path];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (!rootsOf.has(cur)) rootsOf.set(cur, new Set());
      rootsOf.get(cur)!.add(name);
      for (const child of uses.get(cur) ?? []) stack.push(child);
    }
  }

  for (const [path, p] of out) {
    const s = parentSets.get(path)!;
    p.roots = [...(rootsOf.get(path) ?? [])].sort().slice(0, 20);
    Object.assign(p, parentList(s.parents));
    p.ranges = [...s.ranges].sort().slice(0, 50);
    p.direct.sort((a, b) => (a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : 0));
  }
  return out;
}

/** 같은 이름·버전 설치본이 여러 곳에 있으면 하나로 합친다 */
export function mergePlacement(a: Placement, b: Placement): Placement {
  const direct = [...a.direct];
  for (const d of b.direct) if (!direct.some((x) => x.workspace === d.workspace)) direct.push(d);
  direct.sort((x, y) => (x.workspace < y.workspace ? -1 : x.workspace > y.workspace ? 1 : 0));
  return {
    direct,
    ...parentList([...a.parents, ...b.parents], hasAllParents(a) && hasAllParents(b)),
    ranges: [...new Set([...a.ranges, ...b.ranges])].sort().slice(0, 50),
    roots: [...new Set([...a.roots, ...b.roots])].sort().slice(0, 20),
    devOnly: a.devOnly && b.devOnly,
    alias: a.alias ?? b.alias,
    ...(a.pm ?? b.pm ? { pm: a.pm ?? b.pm } : {}),
  };
}

/**
 * 권장 버전이 상위 패키지들의 범위에 모두 드는지. 드는 경우 npm update 이름 만으로 올라간다.
 * 범위가 하나도 없거나(직접 의존성만) semver 범위가 아닌 값(npm:, git 등)이 있으면 판단하지 않는다.
 */
export function fitsRanges(version: string | null, ranges: string[]): boolean | null {
  if (!version || ranges.length === 0) return null;
  for (const r of ranges) {
    if (semver.validRange(r) === null) return false;
    if (!semver.satisfies(version, r)) return false;
  }
  return true;
}

/** lock 파일별 위치마다 fitsRanges */
export function fitsBySource(version: string | null, viaBySource: Record<string, Placement>): Record<string, boolean | null> {
  return Object.fromEntries(Object.entries(viaBySource).map(([k, v]) => [k, fitsRanges(version, v.ranges ?? [])]));
}

function folderName(path: string): string | null {
  const idx = path.lastIndexOf("node_modules/");
  if (idx < 0) return null;
  return path.slice(idx + "node_modules/".length) || null;
}

/**
 * Node 의 모듈 해석 규칙: from/node_modules/dep 부터 상위 폴더로 올라가며 찾는다.
 * node_modules 로 끝나는 폴더는 건너뛴다.
 */
function resolveFrom(packages: Record<string, any>, from: string, dep: string): string | null {
  let dir = from;
  for (let guard = 0; guard < 200; guard++) {
    const base = dir.slice(dir.lastIndexOf("/") + 1);
    if (base !== "node_modules") {
      const cand = (dir ? dir + "/" : "") + "node_modules/" + dep;
      if (cand in packages) return cand;
    }
    if (!dir) return null;
    const i = dir.lastIndexOf("/");
    dir = i < 0 ? "" : dir.slice(0, i);
  }
  return null;
}

/** yarn·pnpm 처럼 설치 경로 대신 "이름@버전" 그래프로 기록하는 lock 의 위치 계산 */
export interface LockGraph {
  nodes: Map<string, { name: string; version: string }>;
  /** from → to (이름@버전), range 는 from 이 선언한 범위 (모르면 null) */
  edges: { from: string; to: string; range: string | null }[];
  /** 루트·워크스페이스가 직접 선언한 의존성. alias 는 선언한 이름이 실제 이름과 다를 때 */
  direct: { to: string; workspace: string; kind: Placement["direct"][number]["kind"]; alias?: string | null }[];
}

export function placementsFromGraph(g: LockGraph, pm: NonNullable<Placement["pm"]>): Map<string, Placement> {
  const out = new Map<string, Placement>();
  const parents = new Map<string, Set<string>>();
  const ranges = new Map<string, Set<string>>();
  const children = new Map<string, string[]>();
  for (const e of g.edges) {
    const from = g.nodes.get(e.from);
    if (!from || !g.nodes.has(e.to)) continue;
    if (!parents.has(e.to)) parents.set(e.to, new Set());
    parents.get(e.to)!.add(from.name);
    if (e.range) {
      if (!ranges.has(e.to)) ranges.set(e.to, new Set());
      ranges.get(e.to)!.add(e.range);
    }
    children.set(e.from, [...(children.get(e.from) ?? []), e.to]);
  }
  const direct = new Map<string, Placement["direct"]>();
  const alias = new Map<string, string>();
  for (const d of g.direct) {
    if (!g.nodes.has(d.to)) continue;
    const list = direct.get(d.to) ?? [];
    if (!list.some((x) => x.workspace === d.workspace)) list.push({ workspace: d.workspace, kind: d.kind });
    direct.set(d.to, list);
    if (d.alias) alias.set(d.to, d.alias);
  }
  // 직접 의존성에서 내려가며 닿는 직접 의존성 이름을 모은다
  const roots = new Map<string, Set<string>>();
  for (const start of direct.keys()) {
    const name = g.nodes.get(start)!.name;
    const stack = [start];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (!roots.has(cur)) roots.set(cur, new Set());
      roots.get(cur)!.add(name);
      for (const c of children.get(cur) ?? []) stack.push(c);
    }
  }
  for (const id of g.nodes.keys()) {
    out.set(id, {
      direct: (direct.get(id) ?? []).sort((a, b) => (a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : 0)),
      ...parentList(parents.get(id) ?? []),
      ranges: [...(ranges.get(id) ?? [])].sort().slice(0, 50),
      roots: [...(roots.get(id) ?? [])].sort().slice(0, 20),
      devOnly: false,
      alias: alias.get(id) ?? null,
      pm,
    });
  }
  return out;
}
