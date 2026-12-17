import { describe, expect, test } from "bun:test";
import { runCollection, isDue } from "../src/collect";
import type { SourceConfig } from "../src/collectors";
import { MemoryRepo } from "../src/db/memoryRepo";
import { fixtureJson, fixtureText, json, mockFetch, text } from "./helpers";

const SOURCES: SourceConfig[] = [
  { id: "geeknews", name: "GeekNews", type: "news", official: true, kind: "feed", url: "https://feeds.example/geeknews", intervalMinutes: 30 },
  { id: "openai_news", name: "OpenAI News", type: "news", official: true, kind: "feed", url: "https://feeds.example/openai", intervalMinutes: 180 },
  { id: "kev", name: "KEV", type: "advisory", official: true, kind: "cisa_kev", url: "https://feeds.example/kev", intervalMinutes: 180 },
  { id: "broken", name: "Broken", type: "news", official: true, kind: "feed", url: "https://feeds.example/broken", intervalMinutes: 30 },
  { id: "anthropic_news", name: "Anthropic", type: "news", official: false, kind: "feed", urlEnv: "RSSHUB_BASE_URL", path: "/anthropic/news", intervalMinutes: 360 },
];

const routes = () =>
  mockFetch((url) => {
    if (url === "https://feeds.example/geeknews") return text(fixtureText("geeknews.atom.xml"));
    if (url === "https://feeds.example/openai") return text(fixtureText("openai-news.rss.xml"));
    if (url === "https://feeds.example/kev") return json(fixtureJson("kev.json"));
    if (url === "https://feeds.example/broken") return text("<html>Just a moment...</html>", 403);
    return undefined;
  });

describe("수집 (T-17~T-19)", () => {
  test("출처 하나가 실패해도 나머지는 저장, 실패 이유와 성공 시각 기록", async () => {
    const repo = new MemoryRepo();
    const s = await runCollection({ repo, fetch: routes(), env: {}, sources: SOURCES, kevMinEntries: 1 });
    const by = Object.fromEntries(s.sources.map((r) => [r.sourceId, r]));
    expect(by.geeknews!.status).toBe("ok");
    expect(by.geeknews!.inserted).toBe(3);
    expect(by.openai_news!.inserted).toBe(3);
    expect(by.kev!.inserted).toBe(3);
    expect(by.broken!.status).toBe("failed");
    expect(by.anthropic_news!.status).toBe("failed"); // RSSHUB_BASE_URL 없음
    expect(by.anthropic_news!.error).toContain("RSSHUB_BASE_URL");
    expect(repo.feed.length).toBe(9);
    expect(repo.kev.size).toBe(3);
    expect(repo.sources.get("broken")!.lastSuccessAt).toBeNull();
    expect(repo.sources.get("broken")!.lastError).toContain("403");
    expect(repo.sources.get("geeknews")!.lastSuccessAt).not.toBeNull();
  });

  test("같은 링크는 한 번만 저장 (utm 차이 포함)", async () => {
    const repo = new MemoryRepo();
    await runCollection({ repo, fetch: routes(), env: {}, sources: SOURCES, only: ["geeknews"] });
    const s2 = await runCollection({ repo, fetch: routes(), env: {}, sources: SOURCES, only: ["geeknews"] });
    expect(s2.sources[0]!.inserted).toBe(0);
    await repo.insertFeedItems([
      { title: "dup", link: "https://news.hada.io/topic?id=39011&utm_source=other", source: "geeknews", publishedAt: null, type: "news" },
    ]);
    expect(repo.feed.length).toBe(3);
    expect(repo.feed.every((f) => !f.link.includes("utm_"))).toBe(true);
  });

  test("주기가 지나지 않은 출처는 건너뛰고, 실패한 출처는 다음 호출에 다시 시도", async () => {
    const repo = new MemoryRepo();
    const t0 = new Date("2026-12-15T00:07:00Z");
    await runCollection({ repo, fetch: routes(), env: {}, sources: SOURCES }, t0);
    // 성공 시각은 실제 시각으로 기록되므로, 판단 함수로 직접 확인한다
    const st = await repo.getSourceStatuses();
    const now = new Date(Date.parse(st.get("geeknews")!.lastSuccessAt!) + 26 * 60000);
    expect(isDue(SOURCES[0]!, st.get("geeknews"), now, 5)).toBe(true); // 30-5 = 25분 지남
    expect(isDue(SOURCES[1]!, st.get("openai_news"), now, 5)).toBe(false);
    expect(isDue(SOURCES[3]!, st.get("broken"), now, 5)).toBe(true); // 성공한 적 없음
    const s2 = await runCollection({ repo, fetch: routes(), env: {}, sources: SOURCES });
    const by = Object.fromEntries(s2.sources.map((r) => [r.sourceId, r.status]));
    expect(by.openai_news).toBe("skipped_not_due");
    expect(by.broken).toBe("failed");
  });
});

describe("수집 중복 실행 방지", () => {
  test("수집 중에 다시 호출하면 새로 시작하지 않고 같은 결과를 받는다", async () => {
    const { createApp } = await import("../src/app");
    const repo = new MemoryRepo();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = mockFetch(async (url) => {
      if (!url.includes("feedburner")) return undefined;
      calls++;
      await gate;
      return text(fixtureText("geeknews.atom.xml"));
    });
    const app = createApp({ repo, fetch, env: { COLLECT_TOKEN: "t" }, authenticate: null });
    const req = () => app.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "t" } }));
    const a = req();
    // 첫 요청이 실제로 출처 조회까지 들어간 것을 확인한 뒤 두 번째 요청을 보낸다 (시간에 기대지 않음)
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    const b = req();
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe(200);
    expect(await rb.json()).toEqual(await ra.json());
    expect(calls).toBe(1);
  });
});

describe("GitHub Advisory 인증", () => {
  test("수집 호출의 x-github-token 을 이번 조회에만 Authorization 으로 쓴다", async () => {
    const { createApp } = await import("../src/app");
    const seen: (string | undefined)[] = [];
    const fetch = mockFetch((url, init) => {
      if (!url.startsWith("https://api.github.com/advisories")) return undefined;
      seen.push((init?.headers as Record<string, string>)?.authorization);
      return json([]);
    });
    const env = { COLLECT_TOKEN: "t" };
    const app = createApp({ repo: new MemoryRepo(), fetch, env, authenticate: null });
    const call = (h: Record<string, string>) => app.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "t", ...h } }));
    expect((await call({ "x-github-token": "run-token" })).status).toBe(200);
    expect(seen).toEqual(["Bearer run-token"]);
    expect((env as any).GITHUB_API_TOKEN).toBeUndefined(); // 저장하지 않는다
  });
});
