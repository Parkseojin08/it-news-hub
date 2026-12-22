import { describe, expect, test } from "bun:test";
import { buildFixPlan, cdLine, forShell, isBreaking, joinLines, planSummary, planTotal } from "./fix";
import type { PackageResult, Placement } from "./types";

const place = (p: Partial<Placement> = {}): Placement => ({ direct: [], parents: [], ranges: [], roots: [], devOnly: false, alias: null, ...p });

function r(name: string, version: string, extra: Partial<PackageResult> = {}): PackageResult {
  return {
    name,
    version,
    state: "vulnerable",
    failureReasons: [],
    vulns: [{ id: "GHSA-1", aliases: [], summary: "", details: "", score: 7, scoreSource: "cvss_v3", severityLabel: null, fixedVersions: [], activelyExploited: false, url: "" }],
    activelyExploited: false,
    maxScore: 7,
    deprecated: null,
    latest: null,
    recommended: null,
    recommendedKind: "fix_same_major",
    majorChange: false,
    noFixVulnIds: [],
    via: place(),
    fitsParents: null,
    ...extra,
  };
}

const root = (kind: "prod" | "dev" = "prod") => place({ direct: [{ workspace: "", kind }] });

describe("고치는 명령어", () => {
  test("직접 의존성은 운영·개발을 나눠 한 줄씩, 이름순", () => {
    const plan = buildFixPlan(
      [
        r("lodash", "4.17.15", { recommended: "4.17.21", via: root() }),
        r("axios", "1.6.0", { recommended: "1.6.8", via: root() }),
        r("vite", "5.0.0", { recommended: "5.0.13", via: root("dev") }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => g.id)).toEqual(["direct"]);
    expect(plan.groups[0]!.lines).toEqual(['npm install "axios@^1.6.8" "lodash@^4.17.21"', 'npm install -D "vite@^5.0.13"']);
    expect(plan.fixable).toBe(3);
  });

  test("범위 안 간접 의존성은 npm update, 범위 밖은 overrides 다음 npm install", () => {
    const plan = buildFixPlan(
      [
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: place({ parents: ["debug"], ranges: ["^2.0.0"] }) }),
        r("qs", "6.7.0", { recommended: "6.7.3", fitsParents: false, via: place({ parents: ["express"], ranges: ["6.7.0"] }) }),
        r("@babel/traverse", "7.20.0", { recommended: "7.23.2", fitsParents: false, via: place({ parents: ["x"], ranges: ["~7.20.0"] }) }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => [g.id, g.risk])).toEqual([["update", "safe"], ["override", "check"]]);
    expect(plan.groups[0]!.lines).toEqual(["npm update ms"]);
    expect(plan.groups[1]!.lines).toEqual([
      'npm pkg set "overrides[@babel/traverse@7.20.0]=^7.23.2"',
      'npm pkg set "overrides[qs@6.7.0]=^6.7.3"',
      "npm install",
    ]);
  });

  test("메이저가 바뀌면 따로, 워크스페이스는 -w", () => {
    const plan = buildFixPlan(
      [
        r("next", "13.5.0", { recommended: "14.2.10", majorChange: true, recommendedKind: "fix_major_change", via: root() }),
        r("axios", "1.6.0", { recommended: "1.6.8", via: place({ direct: [{ workspace: "packages/web", kind: "prod" }] }) }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => g.id)).toEqual(["direct", "major"]);
    expect(joinLines(plan.groups)).toBe('npm install "axios@^1.6.8" -w packages/web\nnpm install "next@^14.2.10"');
  });

  test("실제 공격 중만 고르기", () => {
    const plan = buildFixPlan(
      [r("a", "1.0.0", { recommended: "1.0.1", via: root(), activelyExploited: true }), r("b", "1.0.0", { recommended: "1.0.1", via: root() })],
      { kevOnly: true },
    );
    expect(joinLines(plan.groups)).toBe('npm install "a@^1.0.1"');
  });

  test("고친 버전 없음·별칭·위치 모름은 명령어에서 빠진다", () => {
    const plan = buildFixPlan(
      [
        r("nofix", "1.0.0", { recommendedKind: "no_fix", via: root() }),
        r("strip-ansi", "6.0.0", { recommended: "6.0.1", via: place({ direct: [{ workspace: "", kind: "prod" }], alias: "str" }) }),
        r("old", "1.0.0", { recommended: "1.0.1", via: null }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups).toEqual([]);
    expect(plan.manual.map((m) => m.name)).toEqual(["nofix", "strip-ansi"]);
    expect(plan.noPlacement).toBe(1);
  });

  test("셸에 끼어들 수 있는 이름·버전·경로는 명령어에 넣지 않는다", () => {
    const plan = buildFixPlan(
      [
        r("evil;rm -rf ~", "1.0.0", { recommended: "1.0.1", via: root() }),
        r("ok", "1.0.0", { recommended: "1.0.1$(whoami)", via: root() }),
        r("ws", "1.0.0", { recommended: "1.0.1", via: place({ direct: [{ workspace: "../x; ls", kind: "prod" }] }) }),
        r("x", "1.0.0 && ls", { recommended: "1.0.1", via: root() }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups).toEqual([]);
    expect(plan.manual).toHaveLength(4);
  });

  test("올리는 직접 의존성 아래 간접 의존성은 overrides 대신 다시 확인 목록으로", () => {
    const plan = buildFixPlan(
      [
        r("express", "4.17.1", { recommended: "4.20.0", via: place({ direct: [{ workspace: "", kind: "prod" }], roots: ["express"] }) }),
        r("qs", "6.7.0", { recommended: "6.7.3", fitsParents: false, via: place({ parents: ["body-parser", "express"], ranges: ["6.7.0"], roots: ["express"] }) }),
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: place({ parents: ["debug"], ranges: ["^2.0.0"], roots: ["express"] }) }),
      ],
      { kevOnly: false },
    );
    expect(joinLines(plan.groups)).toBe('npm install "express@^4.20.0"\nnpm update ms');
    expect(plan.waiting).toEqual([{ name: "qs", version: "6.7.0", kev: false, via: ["express"] }]);
  });

  test("0.x 는 두 번째 숫자가 바뀌면 호환이 깨질 수 있는 쪽으로", () => {
    expect(isBreaking("0.21.0", "0.33.0", false)).toBe(true);
    expect(isBreaking("0.21.0", "0.21.4", false)).toBe(false);
    expect(isBreaking("0.0.3", "0.0.4", false)).toBe(true);
    expect(isBreaking("1.2.0", "1.9.0", false)).toBe(false);
    const plan = buildFixPlan([r("axios", "0.21.0", { recommended: "0.33.0", via: place({ direct: [{ workspace: "", kind: "prod" }] }) })], { kevOnly: false });
    expect(plan.groups.map((g) => g.id)).toEqual(["major"]);
  });

  test("칸이 빠진 예전 위치 정보도 깨지지 않는다", () => {
    const old = { direct: [{ workspace: "", kind: "prod" }] } as unknown as Placement;
    expect(joinLines(buildFixPlan([r("a", "1.0.0", { recommended: "1.0.1", via: old })], { kevOnly: false }).groups)).toBe('npm install "a@^1.0.1"');
  });

  test("bun lock: bun add (개발용 -d, 워크스페이스 --cwd), 하위 의존성은 이름 단위 overrides 후 bun install", () => {
    const bun = (p: Partial<Placement>) => place({ ...p, pm: "bun" });
    const plan = buildFixPlan(
      [
        r("hono", "4.6.0", { recommended: "4.6.5", via: bun({ direct: [{ workspace: "", kind: "prod" }], roots: ["hono"] }) }),
        r("vite", "6.0.0", { recommended: "6.4.6", via: bun({ direct: [{ workspace: "", kind: "dev" }], roots: ["vite"] }) }),
        r("zod", "4.0.0", { recommended: "4.1.0", via: bun({ direct: [{ workspace: "web", kind: "prod" }], roots: ["zod"] }) }),
        // 범위 안이어도 bun 은 하위 의존성을 update 로 올릴 수 없다 → overrides
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: bun({ parents: ["debug"], ranges: ["^2.0.0"], roots: ["other"] }) }),
        r("ms", "2.1.1", { recommended: "2.1.3", fitsParents: false, via: bun({ parents: ["send"], ranges: ["2.1.1"], roots: ["other"] }) }),
        // 올리는 직접 의존성(hono) 아래는 다시 확인 목록으로
        r("qs", "6.7.0", { recommended: "6.7.3", fitsParents: false, via: bun({ parents: ["hono"], ranges: ["6.7.0"], roots: ["hono"] }) }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => g.id)).toEqual(["direct", "override"]);
    expect(plan.groups[0]!.lines).toEqual(['bun add "hono@^4.6.5"', 'bun add -d "vite@^6.4.6"', 'bun add "zod@^4.1.0" --cwd web']);
    expect(plan.groups[1]!.lines).toEqual(['npm pkg set "overrides[ms]=^2.1.3"', "bun install"]);
    expect(plan.waiting.map((w) => w.name)).toEqual(["qs"]);
  });

  test("pnpm: pnpm add (-D, --dir), 하위 의존성은 pnpm.overrides 의 이름@버전", () => {
    const pn = (p: Partial<Placement>) => place({ ...p, pm: "pnpm" });
    const plan = buildFixPlan(
      [
        r("express", "4.17.1", { recommended: "4.20.0", via: pn({ direct: [{ workspace: "", kind: "prod" }], roots: ["express"] }) }),
        r("vitest", "1.0.0", { recommended: "1.6.1", via: pn({ direct: [{ workspace: "packages/web", kind: "dev" }], roots: ["vitest"] }) }),
        r("ms", "2.0.0", { recommended: "2.0.1", via: pn({ parents: ["debug"], roots: ["other"] }) }),
      ],
      { kevOnly: false },
    );
    expect(joinLines(plan.groups)).toBe(
      ['pnpm add "express@^4.20.0"', 'pnpm add -D "vitest@^1.6.1" --dir packages/web', 'npm pkg set "pnpm.overrides[ms@2.0.0]=^2.0.1"', "pnpm install"].join("\n"),
    );
  });

  test("yarn v1: yarn upgrade (종류 유지), 하위는 resolutions 이름 단위 / berry: yarn up, 범위 안이면 yarn up -R", () => {
    const y1 = (p: Partial<Placement>) => place({ ...p, pm: "yarn" });
    const v1 = buildFixPlan(
      [
        r("express", "4.17.1", { recommended: "4.20.0", via: y1({ direct: [{ workspace: "", kind: "prod" }], roots: ["express"] }) }),
        r("lodash", "4.17.15", { recommended: "4.18.0", via: y1({ direct: [{ workspace: "", kind: "dev" }], roots: ["lodash"] }) }),
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: y1({ parents: ["debug"], ranges: ["^2.0.0"], roots: ["other"] }) }),
      ],
      { kevOnly: false },
    );
    expect(joinLines(v1.groups)).toBe(['yarn upgrade "express@^4.20.0" "lodash@^4.18.0"', 'npm pkg set "resolutions[ms]=^2.0.1"', "yarn install"].join("\n"));
    const yb = (p: Partial<Placement>) => place({ ...p, pm: "yarn-berry" });
    const berry = buildFixPlan(
      [
        r("express", "4.17.1", { recommended: "4.20.0", via: yb({ direct: [{ workspace: "", kind: "prod" }, { workspace: "web", kind: "prod" }], roots: ["express"] }) }),
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: yb({ parents: ["debug"], ranges: ["^2.0.0"], roots: ["other"] }) }),
        r("qs", "6.7.0", { recommended: "6.7.3", fitsParents: false, via: yb({ parents: ["x"], ranges: ["6.7.0"], roots: ["other"] }) }),
      ],
      { kevOnly: false },
    );
    expect(joinLines(berry.groups)).toBe(['yarn up "express@^4.20.0"', "yarn up -R ms", 'npm pkg set "resolutions[qs@npm:6.7.0]=^6.7.3"', "yarn install"].join("\n"));
  });

  test("터미널별 형태: PowerShell 은 npm.cmd, cmd 는 \\ 경로와 && 한 줄", () => {
    const lines = ["cd apps/web", 'npm pkg set "overrides[qs@6.7.0]=^6.7.3"', "npm install", 'bun add "x@^1.0.1"'];
    expect(forShell(lines, "unix")).toEqual(lines);
    expect(forShell(lines, "powershell")).toEqual(["cd apps/web", 'npm.cmd pkg set "overrides[qs@6.7.0]=^6.7.3"', "npm.cmd install", 'bun add "x@^1.0.1"']);
    expect(forShell(lines, "cmd")).toEqual(['cd apps\\web && npm pkg set "overrides[qs@6.7.0]=^6.7.3" && npm install && bun add "x@^1.0.1"']);
    expect(forShell([], "cmd")).toEqual([]);
  });

  test("lock 파일 폴더로 이동하는 첫 줄", () => {
    expect(cdLine("")).toBeNull();
    expect(cdLine("web")).toBe("cd web");
    expect(cdLine("apps/client")).toBe("cd apps/client");
    expect(cdLine("../x")).toBeNull();
    expect(cdLine("a; rm -rf ~")).toBeNull();
  });

  test("취약점 없는 패키지는 대상이 아니다", () => {
    expect(buildFixPlan([r("a", "1.0.0", { vulns: [], recommended: "1.0.1", via: root() })], { kevOnly: false }).fixable).toBe(0);
  });
});

describe("개수 안내", () => {
  const express = r("express", "4.17.1", { recommended: "4.20.0", via: place({ direct: [{ workspace: "", kind: "prod" }], roots: ["express"] }) });
  const under = (n: string) => r(n, "1.0.0", { recommended: "1.0.1", fitsParents: false, via: place({ parents: ["express"], ranges: ["1.0.0"], roots: ["express"] }) });
  const plan = (rs: PackageResult[]) => buildFixPlan(rs, { kevOnly: false });
  test("명령어 수가 취약 수보다 적은 이유를 함께 적는다", () => {
    const p = plan([express, under("qs"), under("send"), r("nofix", "1.0.0", { recommendedKind: "no_fix", via: root() })]);
    expect(planTotal(p)).toBe(4);
    expect(planSummary(p)).toBe("취약 4개 중 1개를 올리는 명령어입니다. 2개는 그 패키지가 끌고 온 것이라 함께 올라갈 수 있습니다. 1개는 직접 확인해야 합니다.");
  });
  test("모두 명령어로 올리는 경우와 하나도 없는 경우", () => {
    expect(planSummary(plan([express]))).toBe("취약 1개를 모두 올리는 명령어입니다.");
    expect(planSummary(plan([r("nofix", "1.0.0", { recommendedKind: "no_fix", via: root() })]))).toBe("취약 1개 중 명령어로 올릴 수 있는 것이 없습니다.");
  });
});

describe("더 높은 Node 가 필요한 업데이트", () => {
  const need = (requires: string, min: string) => ({ version: "9.9.9", requires, min });
  test("같은 메이저라도 '바로 실행'에서 빼고, 가장 높은 요구를 모아 보여 준다", () => {
    const plan = buildFixPlan(
      [
        r("a", "1.0.0", { recommended: "1.1.0", via: root(), nodeNeed: need(">=9.5", "9.5.0") }),
        r("b", "1.0.0", { recommended: "1.1.0", via: root(), nodeNeed: need(">=20", "20.0.0") }),
        r("c", "1.0.0", { recommended: "1.1.0", via: root() }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => [g.id, g.risk, g.lines])).toEqual([
      ["direct", "safe", ['npm install "c@^1.1.0"']],
      ["major", "check", ['npm install "a@^1.1.0" "b@^1.1.0"']],
    ]);
    expect(plan.groups[0]!.node).toBeNull();
    expect(plan.groups[1]!.node).toEqual({ names: ["a", "b"], min: "20.0.0" });
    expect(plan.groups[1]!.items[1]!.note).toContain("Node >=20 필요");
  });

  test("하위 의존성은 묶음을 바꾸지 않고 안내만 붙인다", () => {
    const plan = buildFixPlan(
      [
        r("ms", "2.0.0", { recommended: "2.0.1", fitsParents: true, via: place({ parents: ["debug"], ranges: ["^2.0.0"] }), nodeNeed: need(">=18", "18.0.0") }),
        r("qs", "6.7.0", { recommended: "6.7.3", fitsParents: false, via: place({ parents: ["x"], ranges: ["6.7.0"] }), nodeNeed: need(">=22", "22.0.0") }),
      ],
      { kevOnly: false },
    );
    expect(plan.groups.map((g) => [g.id, g.node])).toEqual([
      ["update", { names: ["ms"], min: "18.0.0" }],
      ["override", { names: ["qs"], min: "22.0.0" }],
    ]);
  });
});
