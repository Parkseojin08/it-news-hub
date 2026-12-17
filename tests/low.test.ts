// 리뷰 LOW 수정 검증
import { describe, expect, test } from "bun:test";
import { createApp, publicError } from "../src/app";
import { Classifier } from "../src/classify";
import { runCollector, nextLink, type SourceConfig } from "../src/collectors";
import { cvss3BaseScore } from "../src/cvss";
import { MemoryRepo } from "../src/db/memoryRepo";
import { normalizeLink } from "../src/feedParser";
import { parseLockfile } from "../src/lockfile";
import { parseNpmDoc } from "../src/npmRegistry";
import { recommend } from "../src/recommend";
import { scanPackages } from "../src/scan";
import { sortResults } from "../src/sort";
import type { PackageResult } from "../src/types";
import { fixtureJson, json, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const post = (path: string, headers: Record<string, string> = {}) => new Request(`http://x${path}`, { method: "POST", headers });

describe("공개 응답에 내부 정보를 내보내지 않는다", () => {
  test("KEV 조회 실패 원문은 점검 응답에 없다", async () => {
    const f = mockFetch(osvRoute({}, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const [r] = await scanPackages([{ name: "a", version: "1.0.0" }], {
      fetch: f,
      kevLookup: async () => {
        throw new Error("connect ECONNREFUSED db.internal:5432");
      },
    });
    expect(r!.state).toBe("failed");
    expect(r!.failureReasons.join()).not.toContain("db.internal");
  });
  test("출처 오류 요약", () => {
    expect(publicError("HTTP 502 https://it-news-hub-rsshub.onrender.com/anthropic/news")).toBe("HTTP 502");
    expect(publicError("시간 초과 (30000ms) https://x")).toBe("시간 초과");
    expect(publicError("RSSHUB_BASE_URL 환경 변수가 없습니다")).toBe("설정 없음");
    expect(publicError("something else at 10.0.0.5")).toBe("수집 실패");
    expect(publicError(null)).toBeNull();
  });
  test("/api/sources 는 요약만 보낸다", async () => {
    const repo = new MemoryRepo();
    await repo.recordSourceAttempt("geeknews", "2026-12-17T00:00:00.000Z", "HTTP 502 https://internal.example/x");
    const app = createApp({ repo, fetch: mockFetch(), env: {}, authenticate: null });
    const body = (await (await app.fetch(new Request("http://x/api/sources"))).json()) as any;
    const g = body.sources.find((s: any) => s.id === "geeknews");
    expect(g.lastError).toBe("HTTP 502");
  });
});

describe("수집 임대(인스턴스가 둘이어도 하나만)", () => {
  test("다른 인스턴스가 임대를 잡고 있으면 건너뛰고, 끝나면 풀린다", async () => {
    const repo = new MemoryRepo();
    const app = createApp({ repo, fetch: mockFetch(), env: { COLLECT_TOKEN: "t" }, authenticate: null });
    await repo.acquireLease("collect", 60); // 다른 인스턴스
    const skipped = (await (await app.fetch(post("/api/collect", { "x-collect-token": "t" }))).json()) as any;
    expect(skipped.skipped).toContain("다른 인스턴스");
    await repo.releaseLease("collect");
    const ok = (await (await app.fetch(post("/api/collect", { "x-collect-token": "t" }))).json()) as any;
    expect(ok.skipped).toBeUndefined();
    expect(await repo.acquireLease("collect", 60)).toBe(true); // 끝나면 풀려 있다
  });
});

describe("인증", () => {
  test("Bearer 가 아닌 헤더는 무시하고, 검증 결과는 짧게 캐시한다", async () => {
    let calls = 0;
    const app = createApp({
      repo: new MemoryRepo(),
      fetch: mockFetch(),
      env: {},
      authenticate: async (t) => {
        calls++;
        return t === "good" ? { id: "11111111-1111-4111-8111-111111111111", email: null } : null;
      },
    });
    expect((await app.fetch(new Request("http://x/api/projects", { headers: { authorization: "good" } }))).status).toBe(401);
    expect(calls).toBe(0);
    for (let i = 0; i < 3; i++) expect((await app.fetch(new Request("http://x/api/projects", { headers: { authorization: "Bearer good" } }))).status).toBe(200);
    expect(calls).toBe(1);
  });

  test("GITHUB_API_TOKEN 환경 변수가 x-github-token 보다 우선", async () => {
    const seen: (string | undefined)[] = [];
    const f = mockFetch((url, init) => {
      if (!url.startsWith("https://api.github.com/advisories")) return undefined;
      seen.push((init?.headers as Record<string, string>)?.authorization);
      return json([]);
    });
    const app = createApp({ repo: new MemoryRepo(), fetch: f, env: { COLLECT_TOKEN: "t", GITHUB_API_TOKEN: "pat" }, authenticate: null });
    await app.fetch(post("/api/collect", { "x-collect-token": "t", "x-github-token": "run" }));
    expect(seen).toEqual(["Bearer pat"]);
  });
});

describe("CORS", () => {
  test("운영에서 WEB_ORIGIN 이 없으면 교차 출처를 허용하지 않는다, 로컬은 허용", async () => {
    const prod = createApp({ repo: new MemoryRepo(), fetch: mockFetch(), env: { RENDER: "true" }, authenticate: null });
    const r1 = await prod.fetch(new Request("http://x/api/health", { headers: { origin: "https://evil.example" } }));
    expect(r1.headers.get("access-control-allow-origin")).toBeNull();
    const dev = createApp({ repo: new MemoryRepo(), fetch: mockFetch(), env: {}, authenticate: null });
    const r2 = await dev.fetch(new Request("http://x/api/health", { headers: { origin: "http://localhost:5173" } }));
    expect(r2.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("수집기 견고성", () => {
  const ctx = (f: ReturnType<typeof mockFetch>) => ({ fetch: f, env: {}, hackerNewsTopN: 3 });
  test("Hacker News 항목이 전부 실패하면 출처 실패", async () => {
    const src: SourceConfig = { id: "hn", name: "HN", type: "news", official: true, kind: "hacker_news", url: "https://hn.example/v0", intervalMinutes: 30 };
    const f = mockFetch((url) => (url.endsWith("/topstories.json") ? json([1, 2]) : json({}, 500)));
    await expect(runCollector(src, ctx(f))).rejects.toThrow("모두 실패");
  });
  test("KEV 가 비정상적으로 적으면 사본을 바꾸지 않는다", async () => {
    const src: SourceConfig = { id: "kev", name: "KEV", type: "advisory", official: true, kind: "cisa_kev", url: "https://kev.example", intervalMinutes: 180 };
    const f = mockFetch(() => json({ vulnerabilities: [] }));
    await expect(runCollector(src, ctx(f))).rejects.toThrow("비정상적으로 적습니다");
    const ok = mockFetch(() => json(fixtureJson("kev.json")));
    expect((await runCollector(src, { ...ctx(ok), kevMinEntries: 1 })).kev!.length).toBe(3);
  });
  test("GitHub Advisory 는 Link 헤더 다음 페이지를 최대 3페이지까지", async () => {
    expect(nextLink('<https://api.github.com/advisories?after=abc>; rel="next", <https://x>; rel="prev"')).toBe("https://api.github.com/advisories?after=abc");
    expect(nextLink(null)).toBeNull();
    const src: SourceConfig = { id: "gh", name: "GH", type: "advisory", official: true, kind: "github_advisory", url: "https://api.github.com/advisories?ecosystem=npm", intervalMinutes: 30 };
    let pages = 0;
    const adv = (n: number) => ({ ghsa_id: `G${n}`, html_url: `https://github.com/advisories/G${n}`, summary: `s${n}`, published_at: null, vulnerabilities: [] });
    const f = mockFetch((url) => {
      if (!url.startsWith("https://api.github.com/advisories")) return undefined;
      pages++;
      return new Response(JSON.stringify([adv(pages)]), { headers: { link: `<https://api.github.com/advisories?after=p${pages}>; rel="next"` } });
    });
    const out = await runCollector(src, ctx(f));
    expect(pages).toBe(3);
    expect(out.items.map((i) => i.title)).toEqual(["s1", "s2", "s3"]);
  });
});

describe("계산·정렬 세부", () => {
  test("CVSS 3.0 은 단순 올림, 3.1 은 Roundup (같은 벡터)", () => {
    const v = "AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H";
    expect(cvss3BaseScore(`CVSS:3.0/${v}`)).toBe(9.8);
    expect(cvss3BaseScore(`CVSS:3.1/${v}`)).toBe(9.8);
  });
  test("같은 이름 버전은 semver 순서", () => {
    const r = (version: string): PackageResult => ({ name: "a", version, state: "ok", failureReasons: [], vulns: [], activelyExploited: false, maxScore: null, deprecated: null, latest: null, recommended: null, recommendedKind: null, majorChange: false, noFixVulnIds: [] });
    expect(sortResults([r("10.0.0"), r("9.0.0"), r("9.10.0")]).map((x) => x.version)).toEqual(["9.0.0", "9.10.0", "10.0.0"]);
  });
  test("취약점 없을 때: 현재보다 낮거나 deprecated 인 버전은 권하지 않는다", () => {
    const info = parseNpmDoc(npmDoc(["3.0.0", "3.1.0-beta.1", "3.1.0", "3.2.0"], "3.2.0", { "3.2.0": "broken" }));
    expect(recommend("3.1.0-beta.1", [], info).recommended).toBe("3.1.0");
    expect(recommend("3.1.0", [], info).recommended).toBe("3.1.0");
  });
  test("수정 버전이 같은 메이저에 공개되지 않았으면 다음 공개 버전(메이저 변경)", () => {
    const info = parseNpmDoc(npmDoc(["1.0.0", "2.0.0"], "2.0.0"));
    const r = recommend("1.0.0", [{ id: "A", fixedVersions: ["1.0.5"] }], info);
    expect(r.recommended).toBe("2.0.0");
    expect(r.majorChange).toBe(true);
  });
});

describe("입력 해석 세부", () => {
  test("lock v1 별칭(npm:실제@버전)은 실제 패키지로 점검", () => {
    const r = parseLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: { alias: { version: "npm:real-pkg@2.1.0" }, "@s/a": { version: "npm:@s/real@1.0.0" } } }));
    expect(r.ok && r.packages).toEqual([{ name: "@s/real", version: "1.0.0" }, { name: "real-pkg", version: "2.1.0" }]);
  });
  test("링크 정규화: 끝 슬래시는 같게, 앵커는 구분", () => {
    expect(normalizeLink("https://a.example/post/")).toBe(normalizeLink("https://a.example/post"));
    expect(normalizeLink("https://code.claude.com/docs/en/changelog#2-1-1")).not.toBe(normalizeLink("https://code.claude.com/docs/en/changelog#2-1-2"));
  });
  test("분류: 흔한 단어로 오분류하지 않는다", () => {
    const c = new Classifier();
    expect(c.classify({ title: "The rest of the story" })).toEqual(["other"]);
    expect(c.classify({ title: "Designing a REST API for payments" })).toEqual(["backend"]);
    expect(c.classify({ title: "The DOM of my garden" })).toEqual(["other"]);
  });
});

describe("토큰 없는 수집 호출", () => {
  test("GitHub Advisory 는 건너뛰고 실패로 남기지 않는다. 토큰이 있으면 조회한다", async () => {
    const { runCollection } = await import("../src/collect");
    const src: SourceConfig = { id: "gh", name: "GH", type: "advisory", official: true, kind: "github_advisory", url: "https://api.github.com/advisories?ecosystem=npm", intervalMinutes: 30 };
    let calls = 0;
    const f = mockFetch((url) => {
      if (!url.startsWith("https://api.github.com/")) return undefined;
      calls++;
      return json([]);
    });
    const repo = new MemoryRepo();
    const s1 = await runCollection({ repo, fetch: f, env: {}, sources: [src] });
    expect(s1.sources[0]!.status).toBe("skipped_no_token");
    expect(calls).toBe(0);
    expect(repo.sources.get("gh")).toBeUndefined();
    const s2 = await runCollection({ repo, fetch: f, env: { GITHUB_API_TOKEN: "t" }, sources: [src] });
    expect(s2.sources[0]!.status).toBe("ok");
    expect(calls).toBe(1);
  });
});
