import { describe, expect, test } from "bun:test";
import { parseLockfile, validatePackageList } from "../src/lockfile";
import { fitsRanges } from "../src/placement";
import { applyResults } from "../src/status";
import type { PackageResult, PackageRef } from "../src/types";

const lock = {
  name: "app",
  lockfileVersion: 3,
  packages: {
    "": {
      name: "app",
      workspaces: ["packages/web"],
      dependencies: { express: "^4.17.0", "str-alias": "npm:strip-ansi@6.0.0" },
      devDependencies: { chalk: "^2.4.0" },
    },
    "node_modules/express": { version: "4.17.1", dependencies: { qs: "6.7.0", debug: "2.6.9" } },
    "node_modules/qs": { version: "6.7.0" },
    "node_modules/debug": { version: "2.6.9", dependencies: { ms: "2.0.0" } },
    "node_modules/ms": { version: "2.0.0" },
    "node_modules/chalk": { version: "2.4.2", dev: true, dependencies: { "supports-color": "^5.3.0" } },
    "node_modules/supports-color": { version: "5.3.0", dev: true },
    // 다른 버전이 중첩 설치된 경우
    "node_modules/other": { version: "1.0.0", dependencies: { ms: "^2.1.1" } },
    "node_modules/other/node_modules/ms": { version: "2.1.1" },
    "node_modules/str-alias": { name: "strip-ansi", version: "6.0.0" },
    // 워크스페이스
    "packages/web": { name: "web", dependencies: { axios: "^1.6.0" } },
    "node_modules/web": { resolved: "packages/web", link: true },
    "node_modules/axios": { version: "1.6.0" },
  },
};

function parsed() {
  const r = parseLockfile(JSON.stringify(lock));
  if (!r.ok) throw new Error("parse failed");
  return new Map(r.packages.map((p) => [`${p.name}@${p.version}`, p]));
}

describe("lock 위치 (고치는 명령어 근거)", () => {
  test("루트 직접 의존성: 운영·개발 구분", () => {
    const m = parsed();
    expect(m.get("express@4.17.1")!.via!.direct).toEqual([{ workspace: "", kind: "prod" }]);
    expect(m.get("chalk@2.4.2")!.via!.direct).toEqual([{ workspace: "", kind: "dev" }]);
  });

  test("간접 의존성: 상위 패키지와 범위, 개발 전용 표시", () => {
    const m = parsed();
    const sc = m.get("supports-color@5.3.0")!.via!;
    expect(sc.direct).toEqual([]);
    expect(sc.parents).toEqual(["chalk"]);
    expect(sc.ranges).toEqual(["^5.3.0"]);
    expect(sc.devOnly).toBe(true);
    expect(sc.roots).toEqual(["chalk"]);
  });

  test("깊이 있는 간접 의존성도 어느 직접 의존성에서 왔는지 안다", () => {
    const m = parsed();
    expect(m.get("ms@2.0.0")!.via!.roots).toEqual(["express"]);
    expect(m.get("express@4.17.1")!.via!.roots).toEqual(["express"]);
    expect(m.get("ms@2.1.1")!.via!.roots).toEqual([]);
  });

  test("중첩 설치본은 자기를 해석하는 상위 패키지 범위만 가진다", () => {
    const m = parsed();
    expect(m.get("ms@2.0.0")!.via!.ranges).toEqual(["2.0.0"]);
    expect(m.get("ms@2.1.1")!.via!.ranges).toEqual(["^2.1.1"]);
    expect(m.get("ms@2.1.1")!.via!.parents).toEqual(["other"]);
  });

  test("워크스페이스 직접 의존성과 별칭", () => {
    const m = parsed();
    expect(m.get("axios@1.6.0")!.via!.direct).toEqual([{ workspace: "packages/web", kind: "prod" }]);
    expect(m.get("strip-ansi@6.0.0")!.via!.alias).toBe("str-alias");
  });

  test("lockfileVersion 1 은 위치를 만들지 않는다", () => {
    const r = parseLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0" } } }));
    expect(r.ok && r.packages[0]!.via).toBeUndefined();
  });

  test("fitsRanges: 모든 범위에 들어야 true, 범위가 없으면 판단 안 함", () => {
    expect(fitsRanges("5.5.0", ["^5.3.0"])).toBe(true);
    expect(fitsRanges("6.0.0", ["^5.3.0"])).toBe(false);
    expect(fitsRanges("2.1.3", ["2.0.0"])).toBe(false);
    expect(fitsRanges("1.0.0", [])).toBeNull();
    expect(fitsRanges("1.0.0", ["npm:x@1"])).toBe(false);
    expect(fitsRanges(null, ["^1"])).toBeNull();
  });

  test("재점검 목록에 via 를 돌려보내면 그대로 유지한다", () => {
    const m = parsed();
    const list = validatePackageList([m.get("ms@2.0.0"), { name: "a", version: "1.0.0" }])!;
    expect(list[0]!.via!.parents).toEqual(["debug"]);
    expect(list[1]!.via).toBeUndefined();
  });
});

function result(p: PackageRef, extra: Partial<PackageResult> = {}): PackageResult {
  return {
    name: p.name, version: p.version, state: "vulnerable", failureReasons: [], vulns: [{ id: "GHSA-x", aliases: [], summary: "", details: "", score: 7, scoreSource: "cvss_v3", severityLabel: null, vector: null, fixedVersions: ["2.0.1"], activelyExploited: false, url: "" }],
    activelyExploited: false, maxScore: 7, deprecated: null, latest: null, recommended: "2.0.1", recommendedKind: "fix_same_major",
    majorChange: false, noFixVulnIds: [], via: p.via ?? null, fitsParents: null, ...extra,
  };
}

test("위치 없이 다시 점검한 결과는 이전 결과의 위치를 이어받고 범위를 다시 계산한다", () => {
  const ms = parsed().get("ms@2.0.0")!;
  const first = applyResults("p1", [], [result(ms)], { reupload: false, now: "t" }).rows;
  const again = applyResults("p1", first, [result({ name: "ms", version: "2.0.0" }, { recommended: "2.0.0" })], { reupload: false, now: "t2" }).rows;
  expect(again[0]!.result.via!.parents).toEqual(["debug"]);
  expect(again[0]!.result.fitsParents).toBe(true);
});
