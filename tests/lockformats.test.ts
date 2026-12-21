import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLockfile } from "../src/lockfile";

// 같은 package.json (lodash 4.17.15, express 4.17.1, 별칭 str → strip-ansi 6.0.0, @types/node 20.1.0) 으로
// npm·yarn v1·yarn berry·pnpm 9·pnpm 6·bun 이 실제로 만든 lock 파일 (2026-12-21)
const read = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "locks", f), "utf8");
const FILES = {
  npm: "npm-package-lock.json",
  yarn: "yarn1.lock",
  yarnBerry: "yarn-berry.lock",
  pnpm9: "pnpm9-lock.yaml",
  pnpm6: "pnpm6-lock.yaml",
  bun: "bun.lock",
} as const;

const keys = (f: string) => {
  const r = parseLockfile(read(f));
  if (!r.ok) throw new Error(r.message);
  return r;
};

describe("lock 파일 형식", () => {
  test("형식을 내용으로 알아본다", () => {
    expect(keys(FILES.npm).format).toBe("npm");
    expect(keys(FILES.yarn).format).toBe("yarn");
    expect(keys(FILES.yarnBerry).format).toBe("yarn");
    expect(keys(FILES.pnpm9).format).toBe("pnpm");
    expect(keys(FILES.pnpm6).format).toBe("pnpm");
    expect(keys(FILES.bun).format).toBe("bun");
  });

  test("여섯 형식 모두 npm 과 같은 패키지·버전 목록을 낸다 (별칭은 실제 이름, 중첩 설치는 따로)", () => {
    const expected = keys(FILES.npm).packages.map((p) => `${p.name}@${p.version}`);
    expect(expected).toContain("strip-ansi@6.0.0");
    expect(expected).toContain("ms@2.0.0");
    expect(expected).toContain("ms@2.1.1");
    expect(expected).not.toContain("str@6.0.0");
    // yarn·pnpm 은 같은 범위(~1.7.2)를 npm 과 달리 최신 1.7.3 으로 따로 설치했다 (실제 해석 결과의 차이)
    const yarnPnpmExtra = ["http-errors@1.7.3", "inherits@2.0.4"];
    for (const [k, f] of Object.entries(FILES)) {
      const want = /yarn|pnpm/.test(k) ? [...expected, ...yarnPnpmExtra].sort((a, b) => (a < b ? -1 : 1)) : expected;
      const got = keys(f).packages.map((p) => `${p.name}@${p.version}`).sort((a, b) => (a < b ? -1 : 1));
      expect({ f, got }).toEqual({ f, got: [...want].sort((a, b) => (a < b ? -1 : 1)) });
    }
  });

  test("워크스페이스 자신은 목록에도 제외 목록에도 넣지 않는다", () => {
    expect(keys(FILES.yarnBerry).skipped).toEqual([]);
    expect(keys(FILES.bun).skipped).toEqual([]);
  });

  test("git·파일 의존성은 제외 목록으로", () => {
    const y1 = parseLockfile(`# yarn lockfile v1\n\n"a@github:o/a":\n  version "1.0.0"\n  resolved "https://codeload.github.com/o/a/tar.gz/abc"\n\nb@^1.0.0:\n  version "1.2.0"\n  resolved "https://registry.yarnpkg.com/b/-/b-1.2.0.tgz"\n`);
    expect(y1.ok && y1.packages.map((p) => p.name)).toEqual(["b"]);
    expect(y1.ok && y1.skipped.map((p) => p.name)).toEqual(["a"]);
    const berry = parseLockfile(`__metadata:\n  version: 8\n\n"r@patch:r@npm%3A1.22.8#~builtin<compat/r>":\n  version: 1.22.8\n  resolution: "r@patch:r@npm%3A1.22.8#~builtin<compat/r>::version=1.22.8"\n\n"g@https://github.com/o/g.git":\n  version: 0.0.0\n  resolution: "g@https://github.com/o/g.git#commit=abc"\n`);
    expect(berry.ok && berry.packages.map((p) => `${p.name}@${p.version}`)).toEqual(["r@1.22.8"]);
    expect(berry.ok && berry.skipped.map((p) => p.name)).toEqual(["g"]);
    const pnpm = parseLockfile(`lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: x}\n\n  b@https://codeload.github.com/o/b/tar.gz/abc:\n    resolution: {tarball: x}\n\n  '@s/c@2.0.0(react@18.0.0)':\n    resolution: {integrity: y}\n`);
    expect(pnpm.ok && pnpm.packages.map((p) => `${p.name}@${p.version}`)).toEqual(["@s/c@2.0.0", "a@1.0.0"]);
    expect(pnpm.ok && pnpm.skipped.map((p) => p.name)).toEqual(["b"]);
    const v5 = parseLockfile(`lockfileVersion: 5.4\n\npackages:\n\n  /lodash/4.17.21:\n    resolution: {integrity: x}\n\n  /@s/d/1.0.0_react@18.0.0:\n    resolution: {integrity: y}\n`);
    expect(v5.ok && v5.packages.map((p) => `${p.name}@${p.version}`)).toEqual(["@s/d@1.0.0", "lodash@4.17.21"]);
  });

  test("bun.lockb(바이너리)와 package.json 은 무엇을 올려야 하는지 알려 준다", () => {
    const bin = parseLockfile("bun-lockfile-format-v0\u0000\u0001binary");
    expect(!bin.ok && bin.message).toContain("bun.lock");
    const pj = parseLockfile(JSON.stringify({ name: "x", dependencies: { a: "^1" } }));
    expect(!pj.ok && pj.code).toBe("package_json");
    expect(!pj.ok && pj.message).toContain("yarn.lock");
  });
});

describe("bun.lock 의 의존성 위치 (고치는 명령어용)", () => {
  const byKey = () => new Map(keys(FILES.bun).packages.map((p) => [`${p.name}@${p.version}`, p.via!]));
  test("직접 의존성은 루트 운영·개발 구분, bun 표시", () => {
    const m = byKey();
    expect(m.get("express@4.17.1")).toMatchObject({ direct: [{ workspace: "", kind: "prod" }], pm: "bun", roots: ["express"] });
    expect(m.get("@types/node@20.1.0")!.direct).toEqual([{ workspace: "", kind: "dev" }]);
  });
  test("간접 의존성: 상위 패키지·범위·닿는 직접 의존성, 중첩 설치(send/ms)", () => {
    const m = byKey();
    expect(m.get("qs@6.7.0")).toMatchObject({ direct: [], parents: ["body-parser", "express"], roots: ["express"] });
    expect(m.get("ms@2.1.1")!.parents).toEqual(["send"]);
    expect(m.get("ms@2.0.0")!.parents).toEqual(["debug"]);
  });
  test("별칭(str → strip-ansi)은 별칭으로 표시", () => {
    expect(byKey().get("strip-ansi@6.0.0")!.alias).toBe("str");
  });
});

describe("yarn·pnpm lock 의 의존성 위치 (고치는 명령어용)", () => {
  const via = (f: string, k: string) => new Map(keys(f).packages.map((p) => [`${p.name}@${p.version}`, p.via!])).get(k)!;
  for (const [f, pm] of [
    [FILES.yarn, "yarn"],
    [FILES.yarnBerry, "yarn-berry"],
    [FILES.pnpm9, "pnpm"],
    [FILES.pnpm6, "pnpm"],
  ] as const) {
    test(`${f}: 직접(express)·간접(qs, ms)·별칭(str), 관리자 ${pm}`, () => {
      expect(via(f, "express@4.17.1")).toMatchObject({ direct: [{ workspace: "", kind: "prod" }], pm, roots: ["express"] });
      expect(via(f, "qs@6.7.0")).toMatchObject({ direct: [], parents: ["body-parser", "express"], roots: ["express"] });
      expect(via(f, "ms@2.1.1").parents).toEqual(["send"]);
      expect(via(f, "strip-ansi@6.0.0").alias).toBe("str");
    });
  }
  test("yarn 은 상위가 선언한 범위를 남기고(범위 안이면 yarn up -R), pnpm 은 범위가 없다", () => {
    expect(via(FILES.yarnBerry, "qs@6.7.0").ranges).toEqual(["6.7.0"]);
    expect(via(FILES.pnpm9, "qs@6.7.0").ranges).toEqual([]);
  });
  test("pnpm 은 devDependencies 를 개발용으로 안다", () => {
    expect(via(FILES.pnpm9, "@types/node@20.1.0").direct).toEqual([{ workspace: "", kind: "dev" }]);
  });
});
