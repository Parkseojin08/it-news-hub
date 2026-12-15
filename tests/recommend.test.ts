import { describe, expect, test } from "bun:test";
import { cvss3BaseScore, labelScore } from "../src/cvss";
import { parseNpmDoc } from "../src/npmRegistry";
import { recommend } from "../src/recommend";
import { scanPackages } from "../src/scan";
import { sortResults } from "../src/sort";
import type { PackageResult } from "../src/types";
import { fakeVuln, fixtureJson, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const info = (versions: string[], latest: string, dep: Record<string, string> = {}) =>
  parseNpmDoc(npmDoc(versions, latest, dep));

describe("권장 버전 계산 (T-07~T-11)", () => {
  test("같은 메이저 수정 버전: 가장 가까운 것", () => {
    const lodash = parseNpmDoc(fixtureJson("npm-lodash.json"));
    const r = recommend("4.17.15", [{ id: "GHSA-35jh-r3h4-6jhm", fixedVersions: ["4.17.21"] }], lodash);
    expect(r).toEqual({ recommended: "4.17.21", recommendedKind: "fix_same_major", majorChange: false, noFixVulnIds: [] });
  });

  test("같은 메이저에 여러 수정 버전이 있으면 현재보다 높은 것 중 가장 가까운 것", () => {
    const i = info(["1.0.0", "1.2.0", "1.3.0", "2.0.0"], "2.0.0");
    const r = recommend("1.1.0", [{ id: "A", fixedVersions: ["1.3.0", "1.2.0", "0.9.0", "2.0.0"] }], i);
    expect(r.recommended).toBe("1.2.0");
    expect(r.majorChange).toBe(false);
  });

  test("같은 메이저에 없으면 다음 메이저, 메이저 변경 표시", () => {
    const i = info(["1.0.0", "2.0.0", "2.1.0", "3.0.0"], "3.0.0");
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: ["3.0.0", "2.1.0"] }], i);
    expect(r).toEqual({ recommended: "2.1.0", recommendedKind: "fix_major_change", majorChange: true, noFixVulnIds: [] });
  });

  test("수정 버전 없음", () => {
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: [] }], info(["1.0.0", "1.1.0"], "1.1.0"));
    expect(r).toEqual({ recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: ["A"] });
  });

  test("일부만 수정 버전 없음이면 나머지로 권장하고 없는 것은 따로 표시", () => {
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: [] }, { id: "B", fixedVersions: ["1.0.5"] }], info(["1.0.0", "1.0.5"], "1.0.5"));
    expect(r.recommended).toBe("1.0.5");
    expect(r.noFixVulnIds).toEqual(["A"]);
  });

  test("취약점 여러 개면 모두 덮는 가장 높은 버전", () => {
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: ["1.0.3"] }, { id: "B", fixedVersions: ["1.2.0"] }], info(["1.0.3", "1.2.0"], "1.2.0"));
    expect(r.recommended).toBe("1.2.0");
  });

  test("수정 버전이 레지스트리에 없으면 그 이상 가장 가까운 공개 버전", () => {
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: ["1.0.4"] }], info(["1.0.0", "1.0.6", "1.1.0"], "1.1.0"));
    expect(r.recommended).toBe("1.0.6");
  });

  test("취약점 없음: 같은 메이저 최신 안정 버전 (prerelease 제외)", () => {
    const r = recommend("4.17.15", [], parseNpmDoc(fixtureJson("npm-lodash.json")));
    expect(r.recommendedKind).toBe("same_major_latest");
    expect(r.recommended).toBe("4.18.1");
    const r2 = recommend("1.0.0", [], info(["1.0.0", "1.5.0", "1.6.0-beta.1", "2.0.0"], "2.0.0"));
    expect(r2.recommended).toBe("1.5.0");
  });

  test("deprecated: request 2.88.2 (실제 fixture)", async () => {
    const f = mockFetch(osvRoute({}, {}), npmRoute({ request: fixtureJson("npm-request.json") }));
    const [r] = await scanPackages([{ name: "request", version: "2.88.2" }], { fetch: f, kevLookup: async () => new Set() });
    expect(r!.state).toBe("ok");
    expect(r!.deprecated).toContain("request has been deprecated");
    expect(r!.latest).toBe("2.88.2");
  });
});

describe("CVSS 점수 (T-13)", () => {
  test("FIRST 공식 값과 같다", () => {
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H")).toBe(7.2);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:L/A:L")).toBe(5.6);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1);
    expect(cvss3BaseScore("CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:N")).toBe(0);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H")).toBe(10);
  });
  test("v4 와 잘못된 벡터는 null, 등급 대체값", () => {
    expect(cvss3BaseScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBeNull();
    expect(cvss3BaseScore("garbage")).toBeNull();
    expect(labelScore("CRITICAL")).toBe(9.0);
    expect(labelScore("MODERATE")).toBe(4.0);
    expect(labelScore(undefined)).toBeNull();
  });
});

describe("정렬 (T-12)", () => {
  const base = (over: Partial<PackageResult>): PackageResult => ({
    name: "x", version: "1.0.0", state: "ok", failureReasons: [], vulns: [], activelyExploited: false, maxScore: null,
    deprecated: null, latest: null, recommended: null, recommendedKind: null, majorChange: false, noFixVulnIds: [], ...over,
  });
  const v = (score: number) => ({ id: `V${score}`, aliases: [], summary: "", details: "", score, scoreSource: "cvss_v3" as const, severityLabel: null, vector: null, fixedVersions: [], activelyExploited: false, url: "" });

  test("실제 공격 중 → 심각도 → deprecated → 확인 실패 → 나머지", () => {
    const list = [
      base({ name: "ok" }),
      base({ name: "dep", deprecated: "old" }),
      base({ name: "low", state: "vulnerable", vulns: [v(3.1)], maxScore: 3.1 }),
      base({ name: "fail", state: "failed", failureReasons: ["x"] }),
      base({ name: "kev-low", state: "vulnerable", vulns: [v(2)], maxScore: 2, activelyExploited: true }),
      base({ name: "high", state: "vulnerable", vulns: [v(9.8)], maxScore: 9.8 }),
    ];
    expect(sortResults(list).map((r) => r.name)).toEqual(["kev-low", "high", "low", "dep", "fail", "ok"]);
  });

  test("scanPackages 전체 흐름: KEV 대조와 정렬", async () => {
    const vulns = {
      "a@1.0.0": ["GHSA-a"],
      "b@1.0.0": ["GHSA-b"],
    };
    const details = {
      "GHSA-a": fakeVuln("GHSA-a", "a", ["1.0.1"], { vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }),
      "GHSA-b": fakeVuln("GHSA-b", "b", ["1.0.1"], { vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:L/A:L", aliases: ["CVE-2099-0001"] }),
    };
    const f = mockFetch(osvRoute(vulns, details), npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1"), b: npmDoc(["1.0.0", "1.0.1"], "1.0.1"), c: npmDoc(["1.0.0"], "1.0.0") }));
    const res = await scanPackages(
      [{ name: "c", version: "1.0.0" }, { name: "a", version: "1.0.0" }, { name: "b", version: "1.0.0" }],
      { fetch: f, kevLookup: async (ids) => new Set(ids.filter((i) => i === "CVE-2099-0001")) },
    );
    expect(res.map((r) => r.name)).toEqual(["b", "a", "c"]);
    expect(res[0]!.activelyExploited).toBe(true);
    expect(res[1]!.maxScore).toBe(9.8);
    expect(res[1]!.recommended).toBe("1.0.1");
    expect(res[0]!.vulns[0]!.details).toBe("English details of GHSA-b");
  });

  test("v4 만 있는 취약점은 등급 기반 점수", async () => {
    const f = mockFetch(
      osvRoute({ "a@1.0.0": ["V4"] }, { V4: fakeVuln("V4", "a", ["1.0.1"], { v4: "CVSS:4.0/AV:N", label: "HIGH" }) }),
      npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1") }),
    );
    const [r] = await scanPackages([{ name: "a", version: "1.0.0" }], { fetch: f, kevLookup: async () => new Set() });
    expect(r!.vulns[0]!.scoreSource).toBe("severity_label");
    expect(r!.maxScore).toBe(7.0);
  });
});

describe("확인 실패 (T-05, T-06)", () => {
  test("npm 실패 패키지만 확인 실패, 문제 없음으로 표시하지 않음, 재시도하면 회복", async () => {
    const docs = { a: npmDoc(["1.0.0"], "1.0.0"), b: npmDoc(["1.0.0"], "1.0.0") };
    const f1 = mockFetch(osvRoute({}, {}), npmRoute(docs, ["b"]));
    const res = await scanPackages([{ name: "a", version: "1.0.0" }, { name: "b", version: "1.0.0" }], { fetch: f1, kevLookup: async () => new Set() });
    const b = res.find((r) => r.name === "b")!;
    expect(b.state).toBe("failed");
    expect(b.recommended).toBeNull();
    expect(res.find((r) => r.name === "a")!.state).toBe("ok");
    const f2 = mockFetch(osvRoute({}, {}), npmRoute(docs));
    const [b2] = await scanPackages([{ name: "b", version: "1.0.0" }], { fetch: f2, kevLookup: async () => new Set() });
    expect(b2!.state).toBe("ok");
  });

  test("OSV 일괄 조회 실패면 모든 패키지 확인 실패", async () => {
    const f = mockFetch(osvRoute({}, {}, { failBatch: true }), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const [r] = await scanPackages([{ name: "a", version: "1.0.0" }], { fetch: f, kevLookup: async () => new Set() });
    expect(r!.state).toBe("failed");
  });

  test("OSV 상세 404 면 그 패키지 확인 실패", async () => {
    const f = mockFetch(osvRoute({ "a@1.0.0": ["GONE"] }, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const [r] = await scanPackages([{ name: "a", version: "1.0.0" }], { fetch: f, kevLookup: async () => new Set() });
    expect(r!.state).toBe("failed");
  });

  test("KEV 사본 조회 실패면 확인 실패", async () => {
    const f = mockFetch(osvRoute({}, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const [r] = await scanPackages([{ name: "a", version: "1.0.0" }], {
      fetch: f,
      kevLookup: async () => {
        throw new Error("db down");
      },
    });
    expect(r!.state).toBe("failed");
  });
});
