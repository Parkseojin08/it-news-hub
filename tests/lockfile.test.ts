import { describe, expect, test } from "bun:test";
import { parseLockfile, validatePackageList } from "../src/lockfile";

describe("lock 파일 형식 검증 (T-14, T-15)", () => {
  test("lockfileVersion 3", () => {
    const r = parseLockfile(
      JSON.stringify({
        name: "app",
        lockfileVersion: 3,
        packages: {
          "": { name: "app", version: "1.0.0", dependencies: { lodash: "^4" } },
          "node_modules/lodash": { version: "4.17.15" },
          "node_modules/@types/node": { version: "20.1.0" },
          "node_modules/a/node_modules/lodash": { version: "3.10.1" },
          "node_modules/alias": { name: "real-pkg", version: "2.0.0" },
          "node_modules/gitdep": { version: "git+https://github.com/x/y.git#abc" },
          "node_modules/ws-link": { resolved: "packages/x", link: true },
          "packages/x": { version: "0.0.1" },
        },
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.packages.map((p: any) => ({ name: p.name, version: p.version }))).toEqual([
      { name: "@types/node", version: "20.1.0" },
      { name: "lodash", version: "3.10.1" },
      { name: "lodash", version: "4.17.15" },
      { name: "real-pkg", version: "2.0.0" },
    ]);
    expect(r.skipped).toEqual([{ name: "gitdep", version: "git+https://github.com/x/y.git#abc" }]);
  });

  test("lockfileVersion 1 (중첩 dependencies)", () => {
    const r = parseLockfile(
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: { a: { version: "1.0.0", dependencies: { b: { version: "2.0.0" } } }, c: { version: "3.0.0" } },
      }),
    );
    expect(r.ok && r.packages).toEqual([
      { name: "a", version: "1.0.0" },
      { name: "b", version: "2.0.0" },
      { name: "c", version: "3.0.0" },
    ]);
  });

  test("package.json 은 거부하고 lock 파일을 요청", () => {
    const r = parseLockfile(JSON.stringify({ name: "app", version: "1.0.0", dependencies: { react: "^18.2.0" } }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("package_json");
    expect(r.message).toContain("package-lock.json");
  });

  test("JSON 이 아니면 거부", () => {
    const r = parseLockfile("lockfileVersion: 3\nfoo");
    expect(!r.ok && r.code).toBe("not_json");
  });

  test("다른 JSON 은 거부", () => {
    expect(!parseLockfile("[1,2]").ok).toBe(true);
    const r = parseLockfile(JSON.stringify({ foo: 1 }));
    expect(!r.ok && r.code).toBe("not_lockfile");
    const r2 = parseLockfile(JSON.stringify({ lockfileVersion: 3 }));
    expect(!r2.ok && r2.code).toBe("not_lockfile");
  });

  test("재점검 목록 검증: 정확한 semver 만", () => {
    expect(validatePackageList([{ name: "a", version: "1.0.0" }])).toEqual([{ name: "a", version: "1.0.0" }]);
    expect(validatePackageList([{ name: "a", version: "^1.0.0" }])).toBeNull();
    expect(validatePackageList("x")).toBeNull();
  });
});
