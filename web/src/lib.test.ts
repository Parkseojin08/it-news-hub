import { describe, expect, test } from "bun:test";
import { friendlyError, parsePkgList, safeHref, sortLikeServer, stateOf, tabFromHash } from "./lib";
import type { PackageResult } from "./types";

const r = (name: string, version: string, over: Partial<PackageResult> = {}): PackageResult => ({
  name, version, state: "ok", failureReasons: [], vulns: [], activelyExploited: false, maxScore: null, deprecated: null,
  latest: null, recommended: null, recommendedKind: null, majorChange: false, noFixVulnIds: [], ...over,
});
const v = { id: "V", aliases: [], summary: "", details: "", score: 5, scoreSource: "cvss_v3" as const, severityLabel: null, fixedVersions: [], activelyExploited: false, url: "" };

describe("safeHref", () => {
  test("http·https 만 링크로 건다", () => {
    expect(safeHref("https://a.example/x")).toBe("https://a.example/x");
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,x")).toBeUndefined();
    expect(safeHref("not a url")).toBeUndefined();
  });
});

describe("sortLikeServer", () => {
  test("서버와 같은 순서, 버전은 숫자로 비교", () => {
    const out = sortLikeServer([
      r("ok", "1.0.0"),
      r("dep", "1.0.0", { deprecated: "old" }),
      r("fail", "1.0.0", { state: "failed" }),
      r("vuln", "1.0.0", { state: "vulnerable", vulns: [v], maxScore: 5 }),
      r("kev", "1.0.0", { activelyExploited: true, vulns: [v], maxScore: 1 }),
      r("a", "10.0.0"),
      r("a", "9.0.0"),
    ]);
    expect(out.map((x) => `${x.name}@${x.version}`)).toEqual(["kev@1.0.0", "vuln@1.0.0", "dep@1.0.0", "fail@1.0.0", "a@9.0.0", "a@10.0.0", "ok@1.0.0"]);
  });
});

describe("parsePkgList", () => {
  test("형태가 맞으면 목록, 깨졌으면 null", () => {
    expect(parsePkgList([{ name: "a", version: "1.0.0", extra: 1 }])).toEqual([{ name: "a", version: "1.0.0" }]);
    expect(parsePkgList([{ name: "a" }])).toBeNull();
    expect(parsePkgList("x")).toBeNull();
    expect(parsePkgList(null)).toBeNull();
  });
});

describe("stateOf", () => {
  test("실제 공격 중 → 취약 → 확인 실패 → deprecated → 문제 없음 순으로 하나만 고른다", () => {
    expect(stateOf(r("a", "1", { activelyExploited: true, vulns: [v] }))).toBe("kev");
    expect(stateOf(r("a", "1", { vulns: [v], deprecated: "x" }))).toBe("vuln");
    expect(stateOf(r("a", "1", { state: "failed", deprecated: "x" }))).toBe("fail");
    expect(stateOf(r("a", "1", { deprecated: "x" }))).toBe("dep");
    expect(stateOf(r("a", "1"))).toBe("ok");
  });
});

describe("tabFromHash", () => {
  test("알려진 탭만, 나머지는 점검", () => {
    expect(tabFromHash("#feed")).toBe("feed");
    expect(tabFromHash("projects")).toBe("projects");
    expect(tabFromHash("")).toBe("scan");
    expect(tabFromHash("#access_token=abc&type=bearer")).toBe("scan");
  });
});

describe("friendlyError", () => {
  test("연결 실패·시간 초과·서버 깨어나는 중은 한국어 안내, 서버 문장은 그대로", () => {
    expect(friendlyError("network")).toContain("연결하지 못했습니다");
    expect(friendlyError("timeout")).toContain("너무 늦습니다");
    expect(friendlyError("http", 503)).toContain("깨어나는 중");
    expect(friendlyError("http", 502, "Gmail 연결이 끊겼습니다")).toBe("Gmail 연결이 끊겼습니다");
    expect(friendlyError("http", 401, "x")).toContain("다시 로그인");
    expect(friendlyError("http", 429, "요청이 너무 많습니다. 30초 뒤에 다시 시도해 주세요")).toBe("요청이 너무 많습니다. 30초 뒤에 다시 시도해 주세요");
    expect(friendlyError("http", 500)).toBe("요청을 처리하지 못했습니다 (500).");
  });
});
