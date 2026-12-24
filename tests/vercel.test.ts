import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createApp, type AppDeps } from "../src/app";
import { runCollection, runWithWakeRetry } from "../src/collect";
import type { SourceConfig } from "../src/collectors";
import { MemoryRepo } from "../src/db/memoryRepo";
import { gunzipLimited } from "../src/gunzip";
import { HttpError } from "../src/http";
import { clientKey } from "../src/rateLimit";
import { syncLinkedRepos } from "../src/repoSync";
import { fixtureText, mockFetch, npmDoc, npmRoute, osvRoute, text } from "./helpers";

const lock = JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "p" }, "node_modules/a": { version: "1.0.0" } } });
const make = (over: Partial<AppDeps> = {}) =>
  createApp({ repo: new MemoryRepo(), fetch: mockFetch(osvRoute({}, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") })), env: {}, authenticate: null, ...over });
const post = (app: ReturnType<typeof make>, body: Uint8Array | string, headers: Record<string, string> = {}) =>
  app.fetch(new Request("http://x/api/scan/lockfile", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body as BodyInit }));

describe("압축한 요청 본문", () => {
  test("gzip 으로 보내도 그냥 보낸 것과 결과가 같다", async () => {
    const body = JSON.stringify({ content: lock });
    const plain = await post(make(), body);
    const packed = await post(make(), gzipSync(body), { "content-encoding": "gzip" });
    expect(packed.status).toBe(200);
    expect(await packed.json()).toEqual(await plain.json());
  });

  test("푼 크기가 15MB 를 넘으면 413, 깨진 압축은 400, 다른 방식은 415", async () => {
    const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024, 97));
    expect(bomb.length).toBeLessThan(100_000);
    expect((await post(make(), bomb, { "content-encoding": "gzip" })).status).toBe(413);
    expect((await post(make(), "not gzip", { "content-encoding": "gzip" })).status).toBe(400);
    expect((await post(make(), "x", { "content-encoding": "br" })).status).toBe(415);
  });

  test("한도와 같은 크기는 풀고 1바이트라도 넘으면 멈춘다", async () => {
    const data = gzipSync(Buffer.alloc(1000, 1));
    expect(((await gunzipLimited(data, 1000)) as Uint8Array).length).toBe(1000);
    expect(await gunzipLimited(data, 999)).toBe("too_big");
    expect(await gunzipLimited(data.subarray(0, data.length - 6), 1000)).toBe("invalid"); // 중간에 잘림
  });

  test("브라우저가 content-encoding 헤더를 보낼 수 있게 허용한다", async () => {
    const r = await make({ env: { WEB_ORIGIN: "https://web.example" } }).fetch(
      new Request("http://x/api/scan/lockfile", {
        method: "OPTIONS",
        headers: { origin: "https://web.example", "access-control-request-method": "POST", "access-control-request-headers": "content-encoding,content-type" },
      }),
    );
    expect(r.headers.get("access-control-allow-origin")).toBe("https://web.example");
    expect(r.headers.get("access-control-allow-headers")).toContain("content-encoding");
  });

  test("응답은 브라우저가 받을 수 있으면 압축한다", async () => {
    const r = await make().fetch(new Request("http://x/api/feed", { headers: { "accept-encoding": "gzip" } }));
    expect(r.headers.get("content-encoding")).toBe("gzip");
    const out = await gunzipLimited(new Uint8Array(await r.arrayBuffer()), 1_000_000);
    expect(JSON.parse(new TextDecoder().decode(out as Uint8Array)).items).toEqual([]);
  });
});

describe("Vercel 에서 실행", () => {
  test("WEB_ORIGIN 이 없으면 다른 출처의 브라우저 요청을 막는다", async () => {
    const r = await make({ env: { VERCEL: "1" } }).fetch(new Request("http://x/api/feed", { headers: { origin: "https://evil.example" } }));
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("클라이언트가 꾸며 보낼 수 있는 주소 헤더를 믿지 않는다", async () => {
    const h = new Headers({ "true-client-ip": "9.9.9.9", "cf-connecting-ip": "8.8.8.8", "x-real-ip": "1.2.3.4", "x-forwarded-for": "1.2.3.4" });
    expect(clientKey(h, { vercel: true })).toBe("1.2.3.4");
    expect(clientKey(h)).toBe("9.9.9.9");
    const app = make({ env: { VERCEL: "1", SCAN_RATE_PER_MIN: "1" } });
    const call = (fake: string) => post(app, JSON.stringify({ content: lock }), { "true-client-ip": fake, "x-real-ip": "1.2.3.4" });
    expect((await call("5.5.5.1")).status).toBe(200);
    expect((await call("5.5.5.2")).status).toBe(429);
  });

  test("접속 주소별 전체 요청 수를 넘으면 토큰을 검증하지 않고 429", async () => {
    let authCalls = 0;
    const app = make({ env: { VERCEL: "1", API_RATE_PER_MIN: "2" }, authenticate: async () => (authCalls++, null) });
    const call = (ip: string, n: number) => app.fetch(new Request("http://x/api/feed", { headers: { "x-real-ip": ip, authorization: `Bearer t${n}` } }));
    expect((await call("7.7.7.1", 1)).status).toBe(200);
    expect((await call("7.7.7.1", 2)).status).toBe(200);
    const third = await call("7.7.7.1", 3);
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect(authCalls).toBe(2);
    expect((await call("7.7.7.2", 4)).status).toBe(200);
    // 수집은 토큰으로 따로 지키므로 세지 않는다
    expect((await app.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-real-ip": "7.7.7.1" } }))).status).toBe(401);
  });

  test("진입점 server.ts 가 앱의 모든 경로를 그대로 넘긴다", async () => {
    const server = (await import("../server")).default;
    expect(await (await server.fetch(new Request("http://x/api/health"))).json()).toEqual({ ok: true });
    const none = await server.fetch(new Request("http://x/none"));
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: "없는 경로입니다" });
    expect((await server.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "wrong" } }))).status).toBe(401);
  });
});

describe("수집 시간 제한", () => {
  const feed = (id: string, over: Partial<SourceConfig> = {}): SourceConfig => ({
    id, name: id, type: "news", official: true, kind: "feed", url: `https://feeds.example/${id}`, intervalMinutes: 30, ...over,
  });

  test("응답 없는 출처는 끊고, 남은 출처는 상태를 바꾸지 않고 다음 수집에 맡긴다", async () => {
    const repo = new MemoryRepo();
    const f = mockFetch((url) => (url.endsWith("/stuck") ? new Promise<Response>(() => {}) : text(fixtureText("geeknews.atom.xml"))));
    const began = Date.now();
    const s = await runCollection({ repo, fetch: f, env: {}, sources: [feed("ok"), feed("stuck"), feed("later")], budgetMs: 200 });
    expect(Date.now() - began).toBeLessThan(1500);
    expect(s.sources.map((r) => r.status)).toEqual(["ok", "failed", "skipped_no_time"]);
    expect(s.sources[1]!.error).toContain("시간 초과");
    expect(repo.sources.get("later")).toBeUndefined();
    expect(s.reports).toEqual({ configured: false, sent: 0, failed: 0 }); // 뒤 단계는 그대로 돈다
  });

  test("깨우고 기다릴 시간이 없으면 바로 실패로 둔다", async () => {
    let n = 0;
    const fn = async () => {
      n++;
      throw new HttpError(502, "u");
    };
    await expect(runWithWakeRetry(fn, 45_000, () => 10_000)).rejects.toThrow();
    expect(n).toBe(1);
  });

  test("늦게 깨는 출처는 다시 할 때 더 오래 기다린다", async () => {
    const run = (retryTimeoutMs: number) => {
      let n = 0;
      const f = mockFetch(async () => {
        if (n++ === 0) return new Response("", { status: 502 });
        await new Promise((r) => setTimeout(r, 150)); // 깨는 중이라 첫 요청의 제한 시간보다 늦게 답한다
        return text(fixtureText("geeknews.atom.xml"));
      });
      return runCollection({ repo: new MemoryRepo(), fetch: f, env: {}, sources: [feed("sleepy")], retryDelayMs: 1, timeoutMs: 50, retryTimeoutMs });
    };
    expect((await run(50)).sources[0]!.status).toBe("failed");
    expect((await run(2000)).sources[0]!.status).toBe("ok");
  });

  test("시간이 없으면 레포 확인을 새로 시작하지 않는다", async () => {
    const repo = new MemoryRepo();
    const p = await repo.createProject({ userId: "u", name: "p", notifyEmail: null });
    await repo.setProjectRepo(p.id, { installationId: 1, repoId: 2, fullName: "a/b", branch: "main", paths: ["package-lock.json"] });
    const deps = { repo, fetch: mockFetch(), github: {} as never };
    expect(await syncLinkedRepos(deps, 30, () => 0)).toEqual({ checked: 0, updated: 0, failed: 0 });
  });

  test("수집 임대는 함수가 강제로 꺼지는 시간보다 조금 길게만 잡는다", async () => {
    const ttl: number[] = [];
    for (const maxRunMs of [undefined, 300_000]) {
      const repo = new MemoryRepo();
      repo.acquireLease = async (_n, sec) => {
        ttl.push(sec);
        return false; // 수집은 돌리지 않는다
      };
      await make({ repo, env: { COLLECT_TOKEN: "t" }, maxRunMs }).fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "t" } }));
    }
    expect(ttl).toEqual([900, 330]);
  });
});
