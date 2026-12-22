// 점검 결과로 "고치는 명령어"를 만든다 (순수 함수, 테스트: fix.test.ts)
// 같은 결과면 언제나 같은 명령어가 나온다. 업로드한 lock 파일의 이름·버전이 그대로 명령어에 들어가므로
// npm 이름 규칙과 정확한 semver 를 통과한 값만 쓴다 (셸에 다른 명령이 끼어들지 못하게).
import type { PackageResult, Placement } from "./types";

/** npm 패키지 이름 (예전 대문자 이름 포함). 셸 특수문자가 없다 */
const NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
/** 정확한 semver */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** 의존성 범위 (^1.2.0, 1.x || 2.x). = 이 들어간 범위는 npm pkg set 이 키와 값을 잘못 나누므로 받지 않는다 */
const RANGE = /^[0-9A-Za-z.^~*|<> +-]+$/;
/** 워크스페이스 경로 (packages/web 등). 상위 폴더(..)로 나가지 않는다 */
const WORKSPACE = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@/-]+$/;

export type GroupId = "direct" | "update" | "override" | "major";

export interface FixItem {
  name: string;
  from: string;
  to: string;
  kev: boolean;
  /** 악성 배포판을 지우는 업데이트 */
  malicious?: boolean;
  /** 더 낮은 버전으로 내림 */
  down?: boolean;
  /** 화면에 붙이는 짧은 설명 */
  note: string;
}

export interface FixGroup {
  id: GroupId;
  /** safe: 같은 메이저·범위 안이라 바로 실행해도 되는 것. check: 동작이 바뀔 수 있어 확인이 필요한 것 */
  risk: "safe" | "check";
  title: string;
  desc: string;
  lines: string[];
  /** 명령을 실행하기 전에 직접 고쳐야 하는 파일 (pnpm 11 이상). 있으면 "명령어 전부 복사"에 넣지 않는다 */
  edit?: { file: string; text: string };
  /** 실행하기 전에 알아야 할 것 */
  warn?: string;
  items: FixItem[];
  /** 지금보다 높은 Node 가 필요한 패키지와, 모두 만족하는 데 필요한 가장 낮은 Node 버전 */
  node: { names: string[]; min: string } | null;
}

export interface ManualItem {
  name: string;
  version: string;
  kev: boolean;
  malicious?: boolean;
  reason: string;
}

export interface WaitItem {
  name: string;
  version: string;
  kev: boolean;
  /** 이번에 올리는 직접 의존성 중 이 패키지에 닿는 것 */
  via: string[];
}

export interface FixPlan {
  groups: FixGroup[];
  manual: ManualItem[];
  /** 직접 의존성을 올리면 함께 바뀔 수 있어 이번에는 명령어를 만들지 않은 것. 실행 뒤 lock 을 다시 올리면 남은 것만 다시 계산한다 */
  waiting: WaitItem[];
  /** 위치 정보가 없거나 일부만 있어 명령어를 만들지 못한 패키지 수 (lock 파일을 다시 올리면 해결) */
  noPlacement: number;
  /** pnpm 으로 버전을 강제하는 항목이 있어 pnpm 버전을 골라야 함 */
  asksPnpm: boolean;
  /** 명령어가 만들어진 패키지 수 */
  fixable: number;
}

type Kind = Placement["direct"][number]["kind"];
type Pm = NonNullable<Placement["pm"]>;
/** 버전을 강제할 패키지 하나. parents 는 이 규칙을 넣을 상위 패키지 전부 */
interface Forced {
  name: string;
  version: string;
  /** package.json 에 쓸 값 (^1.2.3, 내리는 경우 1.2.3) */
  spec: string;
  to: string;
  parents: string[];
  ranges: string[];
}
/**
 * 패키지 관리자별 명령.
 * - install: 직접 의존성 올리기. yarn 은 upgrade·up 이 의존성 종류(dev 등)를 그대로 두므로 종류 옵션이 없다.
 *   multi 는 워크스페이스가 있는 레포인지 (pnpm 9 는 워크스페이스 루트에서 -w 없이 add 하면 실패하고, 워크스페이스가 아니면 -w 가 실패한다)
 * - update: 범위 안 하위 의존성 올리기 (npm update, yarn berry up -R). 없으면 overrides 로
 * - override: package.json 에 버전 강제. keys 는 [] 로 이은 키 (실제 버전마다 확인한 결과는 docs/issues.md D-42)
 */
interface PmCommands {
  install: (kind: Kind, specs: string, ws: string, multi: boolean) => string;
  /** 같은 줄로 묶는 기준 (yarn berry 는 종류·워크스페이스와 상관없이 한 줄) */
  lineKey: (kind: Kind, ws: string) => string;
  update: ((names: string) => string) | null;
  override: { field: string; keys: (f: Forced) => string[]; reinstall: string };
}
const flagged = (cmd: string, flags: Record<Kind, string>, wsOpt: (w: string, multi: boolean) => string): PmCommands["install"] => (kind, specs, ws, multi) =>
  `${cmd}${flags[kind]} ${specs}${wsOpt(ws, multi)}`;
const PM: Record<Pm, PmCommands> = {
  npm: {
    install: flagged("npm install", { prod: "", dev: " -D", optional: " -O", peer: " --save-peer" }, (w) => (w ? ` -w ${w}` : "")),
    lineKey: (k, w) => `${w}|${k}`,
    update: (n) => `npm update ${n}`,
    // "이름@설치 버전" 키는 npm 11.2 미만에서 일부가 적용되지 않는다. 상위 패키지로 좁힌 키는 모든 버전에서 된다
    override: {
      field: "overrides",
      keys: (f) => (f.parents.length ? f.parents.map((p) => `[${p}][${f.name}]`) : [`[${f.name}@${f.version}]`]),
      reinstall: "npm install",
    },
  },
  bun: {
    install: flagged("bun add", { prod: "", dev: " -d", optional: " --optional", peer: " --peer" }, (w) => (w ? ` --cwd ${w}` : "")),
    lineKey: (k, w) => `${w}|${k}`,
    update: null, // bun update 는 직접 의존성만 다룬다
    override: { field: "overrides", keys: (f) => [`[${f.name}]`], reinstall: "bun install" },
  },
  pnpm: {
    install: flagged("pnpm add", { prod: "", dev: " -D", optional: " -O", peer: " --save-peer" }, (w, multi) => (w ? ` --dir ${w}` : multi ? " -w" : "")),
    lineKey: (k, w) => `${w}|${k}`,
    update: null, // pnpm lock 은 하위 의존성의 범위를 남기지 않아 범위 안인지 알 수 없다
    override: { field: "pnpm.overrides", keys: (f) => [`[${f.name}@${f.version}]`], reinstall: "pnpm install" },
  },
  yarn: {
    install: (_k, specs, ws) => `yarn ${ws ? `--cwd ${ws} ` : ""}upgrade ${specs}`,
    lineKey: (_k, w) => w,
    update: null, // yarn v1 은 하위 의존성만 올리는 명령이 없다
    override: { field: "resolutions", keys: (f) => [`[${f.name}]`], reinstall: "yarn install" },
  },
  "yarn-berry": {
    install: (_k, specs) => `yarn up ${specs}`,
    lineKey: () => "",
    update: (n) => `yarn up -R ${n}`,
    // yarn berry 는 설치된 버전이 아니라 상위 패키지가 적은 범위로 찾는다. npm: 을 붙이면 yarn 3 에서 적용되지 않는다
    override: {
      field: "resolutions",
      keys: (f) =>
        f.ranges.length && f.ranges.every((r) => RANGE.test(r))
          ? f.ranges.map((r) => `[${f.name}@${r}]`)
          : f.parents.length
            ? f.parents.map((p) => `[${p}/${f.name}]`)
            : [`[${f.name}]`],
      reinstall: "yarn install",
    },
  },
};
/** 버전 비교 (숫자는 숫자로) */
const newer = (a: string, b: string) => (a.localeCompare(b, "en", { numeric: true }) >= 0 ? a : b);
/** 이름이 많으면 앞의 것만 */
const some = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(", ")} 외 ${names.length - 3}개` : names.join(", "));
/** 화면에 넣는 engines.node 원문. 레지스트리 값이라 길면 자른다 */
const short = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
const KIND_LABEL: Record<Placement["direct"][number]["kind"], string> = { prod: "", dev: "개발용", optional: "선택", peer: "peer" };

const KIND_ORDER: Placement["direct"][number]["kind"][] = ["prod", "dev", "optional", "peer"];

/** 0.x 는 두 번째 숫자, 0.0.x 는 세 번째 숫자가 바뀌어도 호환이 깨질 수 있다 (npm ^ 범위와 같은 기준) */
export function isBreaking(from: string, to: string, majorChange: boolean): boolean {
  if (majorChange) return true;
  const [fa, fb, fc] = from.split(/[.+-]/).map(Number);
  const [ta, tb, tc] = to.split(/[.+-]/).map(Number);
  if (fa !== ta) return true;
  if (fa === 0 && fb !== tb) return true;
  if (fa === 0 && fb === 0 && fc !== tc) return true;
  return false;
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** 상위 패키지가 5개 이상인데 빠짐없다는 표시가 없으면 5개에서 잘린 예전 기록이다 */
const parentsKnown = (v: Pick<Placement, "parents" | "parentsAll">) => v.parentsAll === true || v.parents.length < 5;

/**
 * npm 은 강제한 패키지 아래에서 그 패키지 이름으로 된 바깥 규칙을 다시 보지 않는다.
 * 그래서 상위 패키지도 함께 강제하면 그 위의 상위 패키지에도 같은 규칙을 넣는다 (a → b → c 에서 b, c 를 모두 강제하면 c 는 b 와 a 양쪽에).
 */
function withForcedAncestors(list: Forced[]): Forced[] {
  const above = new Map<string, Set<string>>();
  for (const f of list) above.set(f.name, new Set([...(above.get(f.name) ?? []), ...f.parents]));
  return list.map((f) => {
    const seen = new Set<string>();
    const stack = [...f.parents];
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      stack.push(...(above.get(p) ?? []));
    }
    seen.delete(f.name);
    return { ...f, parents: [...seen].sort() };
  });
}

/** pnpm 11 부터 package.json 의 pnpm.overrides 를 읽지 않고 pnpm-workspace.yaml 만 읽는다 */
export type PnpmMajor = "11" | "10";

export function buildFixPlan(results: PackageResult[], opts: { kevOnly: boolean; pnpm?: PnpmMajor }): FixPlan {
  // 줄 단위 묶음: 같은 그룹·워크스페이스·의존성 종류면 한 줄에 모은다
  const installs = new Map<string, { group: "direct" | "major"; pm: Pm; workspace: string; kind: Kind; specs: string[] }>();
  /** 패키지 관리자 → 범위 안에서 올릴 하위 의존성 이름 */
  const updates = new Map<Pm, string[]>();
  /** 패키지 관리자 → 버전을 강제할 패키지 */
  const forced = new Map<Pm, Forced[]>();
  const multi = results.some((r) => r.via?.direct?.some((d) => d.workspace !== ""));
  const items: Record<GroupId, FixItem[]> = { direct: [], update: [], override: [], major: [] };
  const manual: ManualItem[] = [];
  let noPlacement = 0;
  const fixed = new Set<string>();
  const nodes = new Map<GroupId, { names: string[]; min: string }>();
  const needNode = (group: GroupId, r: PackageResult): string => {
    if (!r.nodeNeed) return "";
    const cur = nodes.get(group) ?? { names: [], min: r.nodeNeed.min };
    if (!cur.names.includes(r.name)) cur.names.push(r.name);
    nodes.set(group, { names: cur.names, min: newer(r.nodeNeed.min, cur.min) });
    return `Node ${short(r.nodeNeed.requires)} 필요`;
  };

  const waiting: WaitItem[] = [];

  const targets = results.filter((r) => r.vulns.length > 0 && (!opts.kevOnly || r.activelyExploited || r.malicious));
  // 이번에 올릴 직접 의존성 이름. 그 아래 간접 의존성은 함께 바뀔 수 있다
  const upgrading = new Set(
    targets
      .filter((r) => r.via && (r.via.direct ?? []).length > 0 && !r.via.alias && r.recommended && r.recommendedKind !== "no_fix")
      .map((r) => r.name),
  );
  for (const r of [...targets].sort(byName)) {
    const kev = r.activelyExploited;
    const bad: Pick<FixItem, "malicious" | "down"> = r.malicious ? { malicious: true } : {};
    const m = (reason: string) => manual.push({ name: r.name, version: r.version, kev, ...bad, reason });
    if (!NAME.test(r.name) || !VERSION.test(r.version)) {
      m("이름이나 버전 형식이 특이해 명령어에서 뺐습니다. 직접 확인하세요.");
      continue;
    }
    if (!r.recommended || r.recommendedKind === "no_fix") {
      m(
        r.malicious
          ? "악성 패키지이고 안전한 버전이 없습니다. 바로 제거하고, 설치한 컴퓨터와 CI 에 있던 비밀값(토큰·키)을 바꾸세요."
          : "아직 고친 버전이 나오지 않았습니다. 대체 패키지를 검토하거나 수정 소식을 기다리세요.",
      );
      continue;
    }
    if (!VERSION.test(r.recommended)) {
      m("권장 버전 형식이 특이해 명령어에서 뺐습니다.");
      continue;
    }
    // 예전 형식으로 저장된 위치 정보에 빠진 칸이 있어도 화면이 깨지지 않게 채운다
    const v: Partial<Placement> | null | undefined = r.via;
    const via: Placement | null = v
      ? { direct: v.direct ?? [], parents: v.parents ?? [], parentsAll: v.parentsAll, ranges: v.ranges ?? [], roots: v.roots ?? [], devOnly: v.devOnly ?? false, alias: v.alias ?? null, pm: v.pm ?? "npm" }
      : null;
    if (!via) {
      noPlacement++;
      continue;
    }
    if (via.alias) {
      m(`별칭(${via.alias})으로 설치돼 있어 package.json 의 "${via.alias}" 항목을 직접 ${r.recommended} 로 바꾸세요.`);
      continue;
    }
    const to = r.recommended;
    const pm: Pm = via.pm ?? "npm";
    const devNote = via.devOnly ? "개발용에서만 쓰임" : "";
    // 악성 버전은 더 낮은 안전한 버전으로 내리기도 한다. ^ 를 붙이면 악성 버전이 다시 설치될 수 있어 그 버전만 쓴다
    const down = newer(r.version, to) === r.version && r.version !== to;
    const spec = down ? to : `^${to}`;
    if (down) bad.down = true;
    const badNote = r.malicious ? (down ? "악성 버전이라 안전한 이전 버전으로 내림" : "악성 버전") : "";

    if (via.direct.length > 0) {
      const badWs = via.direct.find((d) => d.workspace !== "" && !WORKSPACE.test(d.workspace));
      if (badWs) {
        m("워크스페이스 경로 형식이 특이해 명령어에서 뺐습니다.");
        continue;
      }
      // 더 높은 Node 를 요구하면 같은 메이저라도 바로 실행하지 않는다 (yarn v1 은 Node 가 맞지 않으면 설치를 멈춘다)
      const group = isBreaking(r.version, to, r.majorChange) || r.nodeNeed ? "major" : "direct";
      for (const d of via.direct) {
        const key = `${group}|${pm}|${PM[pm].lineKey(d.kind, d.workspace)}`;
        const line = installs.get(key) ?? { group, pm, workspace: d.workspace, kind: d.kind, specs: [] };
        if (line.specs.includes(`"${r.name}@${spec}"`)) continue;
        // ^권장 버전: 그 버전 이상 같은 범위의 최신을 설치한다. 최소 수정 버전에 고정하면
        // 그 버전이 끌고 오는 하위 패키지가 여전히 취약해 한 번 더 고쳐야 하는 경우가 많다.
        // 따옴표: cmd 의 ^ 이스케이프와 zsh 의 ^ 글롭을 피한다 (bash·zsh·PowerShell·cmd 공통)
        line.specs.push(`"${r.name}@${spec}"`);
        installs.set(key, line);
      }
      const where = via.direct.map((d) => [d.workspace || "루트", KIND_LABEL[d.kind]].filter(Boolean).join(" ")).join(", ");
      const stale =
        r.fitsParents === false && via.parents.length
          ? `${some(via.parents)} 아래에는 옛 버전이 따로 남을 수 있음`
          : "";
      items[group].push({ name: r.name, from: r.version, to, kev, ...bad, note: [badNote, where, needNode(group, r), stale].filter(Boolean).join(" · ") });
    } else if (PM[pm].update && r.fitsParents === true && !down) {
      // npm update·yarn up -R 은 하위 의존성도 선언된 범위 안에서 올린다
      const list = updates.get(pm) ?? [];
      if (!list.includes(r.name)) list.push(r.name);
      updates.set(pm, list);
      items.update.push({ name: r.name, from: r.version, to, kev, ...bad, note: [badNote, `${some(via.parents)} 의 범위 안`, needNode("update", r), devNote].filter(Boolean).join(" · ") });
    } else if (!r.malicious && via.roots.some((n) => upgrading.has(n))) {
      waiting.push({ name: r.name, version: r.version, kev, via: via.roots.filter((n) => upgrading.has(n)) });
      continue;
    } else {
      if (pm === "npm" || pm === "yarn-berry") {
        if (!parentsKnown(via)) {
          noPlacement++;
          continue;
        }
        if (via.parents.some((p) => !NAME.test(p))) {
          m("상위 패키지 이름 형식이 특이해 명령어에서 뺐습니다. 직접 확인하세요.");
          continue;
        }
      }
      forced.set(pm, [...(forced.get(pm) ?? []), { name: r.name, version: r.version, spec, to, parents: via.parents, ranges: via.ranges }]);
      const why = !via.parents.length
        ? "상위 범위를 알 수 없음"
        : via.ranges.length
          ? r.fitsParents === true
            ? `${some(via.parents)} 가 씀`
            : `${some(via.parents)} 가 허용하는 범위(${some(via.ranges)}) 밖`
          : `${some(via.parents)} 가 씀`;
      items.override.push({ name: r.name, from: r.version, to, kev, ...bad, note: [badNote, why, needNode("override", r), devNote].filter(Boolean).join(" · ") });
    }
    fixed.add(`${r.name}@${r.version}`);
  }

  const installLines = (group: "direct" | "major") =>
    [...installs.values()]
      .filter((l) => l.group === group)
      .sort((a, b) =>
        a.pm !== b.pm ? (a.pm < b.pm ? 1 : -1) : a.workspace === b.workspace ? KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) : a.workspace < b.workspace ? -1 : 1,
      )
      .map((l) => PM[l.pm].install(l.kind, [...l.specs].sort().join(" "), l.workspace, multi));
  // package.json 편집은 도구와 상관없이 npm pkg set 으로 (Node 가 있으면 어디서나 같은 결과)
  const pmOrder = (m: Map<Pm, unknown>) => [...m.keys()].sort();
  const pnpmYaml = (opts.pnpm ?? "11") === "11";
  const edit: string[] = [];
  const overrideLines = pmOrder(forced).flatMap((pm) => {
    const o = PM[pm].override;
    const list = pm === "npm" ? withForcedAncestors(forced.get(pm)!) : forced.get(pm)!;
    // 같은 키가 겹치면(이름 단위로만 지정하는 bun·yarn v1 의 여러 버전 등) 높은 버전을 쓴다
    const best = new Map<string, Forced>();
    for (const f of list) for (const k of o.keys(f)) if (!best.has(k) || newer(f.to, best.get(k)!.to) === f.to) best.set(k, f);
    if (pm === "pnpm" && pnpmYaml) {
      edit.push("overrides:", ...[...best].map(([k, f]) => `  "${k.slice(1, -1)}": "${f.spec}"`).sort());
      return [o.reinstall];
    }
    // 패키지마다 한 줄. 키가 여러 개면 한 명령에 이어 쓴다
    const lines = list.map((f) => [...best].filter(([, x]) => x === f).map(([k]) => `"${o.field}${k}=${f.spec}"`).sort());
    return [...lines.filter((l) => l.length).map((l) => `npm pkg set ${l.join(" ")}`), o.reinstall];
  });
  const updateLines = pmOrder(updates).map((pm) => PM[pm].update!([...updates.get(pm)!].sort().join(" ")));
  const nameOnly = forced.has("bun") || forced.has("yarn");
  const asksPnpm = forced.has("pnpm");
  // yarn v1 의 lock 에는 어느 워크스페이스가 쓰는지 없다. 루트에서 실행하면 하위 폴더 대신 루트 package.json 에 추가된다
  const yarnWarn = (group: "direct" | "major") =>
    [...installs.values()].some((l) => l.group === group && l.pm === "yarn" && l.workspace === "")
      ? {
          warn: "워크스페이스를 쓰는 레포라면 그 패키지를 package.json 에 적은 폴더에서 실행하세요. yarn 1 의 lock 파일에는 어느 폴더인지 나와 있지 않고, 루트에서 실행하면 루트 package.json 에 추가됩니다.",
        }
      : {};

  const groups: FixGroup[] = [];
  if (items.direct.length) {
    groups.push({
      id: "direct",
      risk: "safe",
      title: "직접 설치한 패키지 올리기",
      desc: "고친 버전 이상, 같은 메이저의 최신으로 올립니다. 함께 딸려 오는 하위 패키지도 새로 받습니다. package.json 범위도 바뀝니다.",
      lines: installLines("direct"),
      ...yarnWarn("direct"),
      items: items.direct,
      node: nodes.get("direct") ?? null,
    });
  }
  if (items.update.length) {
    groups.push({
      id: "update",
      risk: "safe",
      title: "다른 패키지가 쓰는 의존성 올리기",
      desc: "상위 패키지가 허용하는 범위 안이라 package.json 을 건드리지 않고 lock 파일만 바뀝니다.",
      lines: updateLines,
      items: items.update,
      node: nodes.get("update") ?? null,
    });
  }
  if (items.override.length) {
    groups.push({
      id: "override",
      risk: "check",
      title: "범위 밖이라 버전을 강제로 지정하기",
      desc:
        (edit.length
          ? "pnpm-workspace.yaml 의 overrides 로 버전을 강제합니다. pnpm 11 부터 package.json 의 pnpm.overrides 는 읽지 않습니다. "
          : "package.json 에 overrides(yarn 은 resolutions, pnpm 은 pnpm.overrides)를 넣어 버전을 강제합니다. package.json 편집은 npm pkg 로 합니다 (Node 와 함께 설치됨). ") +
        (nameOnly ? "bun·yarn v1 은 이름 단위로만 지정할 수 있어 같은 이름의 모든 설치본이 바뀝니다. " : "") +
        "상위 패키지가 새 버전에서 동작하는지 확인하세요. 상위 패키지를 올려 해결되면 지워도 됩니다.",
      lines: overrideLines,
      ...(edit.length ? { edit: { file: "pnpm-workspace.yaml", text: edit.join("\n") } } : {}),
      items: items.override,
      node: nodes.get("override") ?? null,
    });
  }
  if (items.major.length) {
    groups.push({
      id: "major",
      risk: "check",
      title: "호환이 깨질 수 있는 업데이트",
      desc: "고친 버전이 다음 메이저(0.x 는 두 번째 숫자)에만 있거나, 지금보다 높은 Node 버전이 필요합니다. 바뀐 점(changelog)을 확인한 뒤 실행하세요. 한 번 올린 뒤 lock 파일을 다시 올리면 남은 것을 다시 알려 줍니다.",
      lines: installLines("major"),
      ...yarnWarn("major"),
      items: items.major,
      node: nodes.get("major") ?? null,
    });
  }
  const urgent = (x: ManualItem) => (x.malicious ? 0 : 1);
  return { groups, manual: manual.sort((a, b) => urgent(a) - urgent(b) || byName(a, b)), waiting, noPlacement, asksPnpm, fixable: fixed.size };
}

/** 이 계획이 다루는 취약 패키지 수 (명령어로 올리는 것 + 함께 바뀌는 것 + 직접 확인할 것) */
export const planTotal = (p: FixPlan) => p.fixable + p.waiting.length + p.manual.length + p.noPlacement;

/** 취약 개수와 명령어 개수가 다른 이유를 한눈에 알 수 있는 안내 */
export function planSummary(p: FixPlan): string {
  const total = planTotal(p);
  if (p.fixable === 0) return `취약 ${total}개 중 명령어로 올릴 수 있는 것이 없습니다.`;
  const out = [p.fixable === total ? `취약 ${total}개를 모두 올리는 명령어입니다.` : `취약 ${total}개 중 ${p.fixable}개를 올리는 명령어입니다.`];
  if (p.waiting.length) out.push(`${p.waiting.length}개는 그 패키지가 끌고 온 것이라 함께 올라갈 수 있습니다.`);
  if (p.manual.length) out.push(`${p.manual.length}개는 직접 확인해야 합니다.`);
  return out.join(" ");
}

/** 터미널 종류 */
export type Shell = "unix" | "powershell" | "cmd";

/**
 * 고른 터미널에 맞게 명령을 바꾼다.
 * - PowerShell: npm 대신 npm.cmd (실행 정책으로 npm.ps1 이 막히는 경우가 많다). .cmd 로 넘길 때 PowerShell 이 바깥 따옴표를 벗기면
 *   cmd 가 ^ 를 지우므로 '"…"' 로 감싸 따옴표째 넘긴다
 * - cmd: 경로 구분자를 \ 로, 여러 줄을 && 로 한 줄에 (cmd 는 여러 줄 붙여넣기 중 배치 파일이 끝나면 멈출 수 있다)
 */
export function forShell(lines: string[], shell: Shell): string[] {
  if (shell === "unix" || lines.length === 0) return lines;
  if (shell === "powershell") return lines.map((l) => (l.startsWith("npm ") ? l.replace(/^npm /, "npm.cmd ").replace(/"[^"]*"/g, "'$&'") : l));
  // cmd 는 한 줄이 8191자를 넘으면 잘린다. 넘기 전에 줄을 나눈다
  const out: string[] = [];
  for (const l of lines.map((x) => (x.startsWith("cd ") ? x.replace(/\//g, "\\") : x))) {
    const last = out[out.length - 1];
    if (last !== undefined && last.length + l.length + 4 <= CMD_LIMIT) out[out.length - 1] = `${last} && ${l}`;
    else out.push(l);
  }
  return out;
}
const CMD_LIMIT = 8000;

/** lock 파일 폴더로 이동하는 첫 줄. 레포 루트에서 실행한다고 보고, 형식이 특이하면 null */
export function cdLine(dir: string): string | null {
  if (!dir) return null;
  return WORKSPACE.test(dir) ? `cd ${dir}` : null;
}

/** 그룹들의 명령어를 실행 순서대로 이어 붙인다 (한 줄에 하나, bash·PowerShell·cmd 에 그대로 붙여 넣을 수 있다) */
export function joinLines(groups: FixGroup[]): string {
  return groups.flatMap((g) => g.lines).join("\n");
}
