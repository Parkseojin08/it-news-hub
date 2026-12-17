// 리뷰 MEDIUM 수정 검증
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { runWithWakeRetry } from "../src/collect";
import { runCollector, type SourceConfig } from "../src/collectors";
import { MemoryRepo } from "../src/db/memoryRepo";
import { isHttpUrl } from "../src/feedParser";
import { fetchWithTimeout, HttpError } from "../src/http";
import { parseLockfile } from "../src/lockfile";
import { applyResults } from "../src/status";
import type { PackageResult } from "../src/types";
import { fakeVuln, json, mockFetch, npmDoc, npmRoute, osvRoute, text } from "./helpers";

const lock = (deps: Record<string, string>) =>
  JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v }])) } });

describe("외부 호출 시간 제한은 본문까지", () => {
  test("헤더는 빨리 오고 본문이 늦으면 시간 초과", async () => {
    const slow = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("{"));
            // 본문을 끝내지 않는다
          },
        }),
      )) as any;
    await expect(fetchWithTimeout(slow, "https://slow.example", { timeoutMs: 50 })).rejects.toThrow("시간 초과");
  });
  test("정상 응답은 상태·헤더·본문 그대로, 204 도 처리", async () => {
    const r = await fetchWithTimeout((async () => json({ a: 1 }, 201)) as any, "https://x");
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ a: 1 });
    const n = await fetchWithTimeout((async () => new Response(null, { status: 204 })) as any, "https://x");
    expect(n.status).toBe(204);
  });
});

describe("lock 파일: 워크스페이스·비레지스트리 제외", () => {
  test("node_modules 밖 경로와 git/file resolved 는 점검하지 않는다", () => {
    const r = parseLockfile(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "packages/app": { name: "my-app", version: "1.0.0" },
          "node_modules/my-app": { resolved: "packages/app", link: true },
          "node_modules/gitdep": { version: "2.0.0", resolved: "git+ssh://git@github.com/x/y.git#abc" },
          "node_modules/local": { version: "1.0.0", resolved: "file:../local" },
          "node_modules/ok": { version: "3.0.0", resolved: "https://registry.npmjs.org/ok/-/ok-3.0.0.tgz" },
        },
      }),
    );
    expect(r.ok && r.packages.map((p: any) => ({ name: p.name, version: p.version }))).toEqual([{ name: "ok", version: "3.0.0" }]);
    expect(r.ok && r.skipped.map((s) => s.name).sort()).toEqual(["gitdep", "local"]);
  });
});

describe("상태 이어받기", () => {
  const res = (name: string, version: string, vulns = 0): PackageResult => ({
    name, version, state: vulns ? "vulnerable" : "ok", failureReasons: [],
    vulns: Array.from({ length: vulns }, (_, i) => ({ id: `V${i}`, aliases: [], summary: "", details: "", score: 7, scoreSource: "cvss_v3" as const, severityLabel: null, vector: null, fixedVersions: ["9.9.9"], activelyExploited: false, url: "" })),
    activelyExploited: false, maxScore: null, deprecated: null, latest: null, recommended: vulns ? "9.9.9" : null, recommendedKind: null, majorChange: false, noFixVulnIds: [],
  });
  const NOW = "2026-12-17T00:00:00.000Z";
  test("이전 버전이 남아 있으면 새 버전은 이어받지 않는다 (해결됨·변경 필요 동시 표시 방지)", () => {
    const prev = applyResults("p", [], [res("foo", "1.0.0", 1)], { reupload: false, now: NOW }).rows;
    const { rows } = applyResults("p", prev, [res("foo", "1.0.0", 1), res("foo", "2.0.0")], { reupload: true, now: NOW });
    expect(rows.map((r) => [r.installedVersion, r.status])).toEqual([["1.0.0", "change_required"], ["2.0.0", "none"]]);
  });
  test("이전 버전이 사라졌으면(버전 올림) 이어받아 해결됨", () => {
    const prev = applyResults("p", [], [res("foo", "1.0.0", 1)], { reupload: false, now: NOW }).rows;
    const { rows } = applyResults("p", prev, [res("foo", "2.0.0")], { reupload: true, now: NOW });
    expect(rows.map((r) => [r.installedVersion, r.status])).toEqual([["2.0.0", "resolved"]]);
  });
});

describe("오류 응답 통일, id 검증, 남의 프로젝트", () => {
  const users: Record<string, { id: string; email: string | null }> = {
    u1: { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com" },
    u2: { id: "22222222-2222-4222-8222-222222222222", email: null },
  };
  function setup(repo = new MemoryRepo()) {
    const f = mockFetch(osvRoute({}, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const app = createApp({ repo, fetch: f, env: {}, authenticate: async (t) => users[t] ?? null });
    const req = (method: string, path: string, token: string, body?: unknown) =>
      app.fetch(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
    return { app, repo, req };
  }

  test("다른 회원은 GET·PUT·recheck·DELETE 모두 404", async () => {
    const { req } = setup();
    const c = await req("POST", "/api/projects", "u1", { name: "p", content: lock({ a: "1.0.0" }) });
    const { project } = (await c.json()) as any;
    expect((await req("GET", `/api/projects/${project.id}`, "u2")).status).toBe(404);
    expect((await req("PUT", `/api/projects/${project.id}/lockfile`, "u2", { content: lock({ a: "1.0.0" }) })).status).toBe(404);
    expect((await req("POST", `/api/projects/${project.id}/recheck`, "u2")).status).toBe(404);
    expect((await req("DELETE", `/api/projects/${project.id}`, "u2")).status).toBe(404);
    expect((await req("GET", `/api/projects/${project.id}`, "u1")).status).toBe(200);
  });

  test("uuid 가 아닌 id 는 400 {error}", async () => {
    const { req } = setup();
    const r = await req("GET", "/api/projects/abc", "u1");
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toContain("요청 형식");
  });

  test("처리하지 못한 오류는 {error} 500, 원문은 응답에 없음. 없는 경로는 {error} 404", async () => {
    const repo = new MemoryRepo();
    repo.listProjects = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 secret-host");
    };
    const { req, app } = setup(repo);
    const r = await req("GET", "/api/projects", "u1");
    expect(r.status).toBe(500);
    const body = (await r.json()) as any;
    expect(body.error).toContain("서버 오류");
    expect(JSON.stringify(body)).not.toContain("secret-host");
    const nf = await app.fetch(new Request("http://x/api/nope"));
    expect(nf.status).toBe(404);
    expect(((await nf.json()) as any).error).toBe("없는 경로입니다");
  });

  test("프로젝트 저장 중 실패하면 빈 프로젝트를 남기지 않는다", async () => {
    const repo = new MemoryRepo();
    repo.saveProjectState = async () => {
      throw new Error("db down");
    };
    const { req } = setup(repo);
    const r = await req("POST", "/api/projects", "u1", { name: "p", content: lock({ a: "1.0.0" }) });
    expect(r.status).toBe(500);
    expect(repo.projects.size).toBe(0);
  });
});

describe("잠든 출처 깨우기 재시도", () => {
  test("502 뒤 깨어나면 성공, 403 은 재시도하지 않음", async () => {
    let n = 0;
    const r = await runWithWakeRetry(async () => {
      if (n++ === 0) throw new HttpError(502, "u");
      return "ok";
    }, 0);
    expect(r).toBe("ok");
    expect(n).toBe(2);
    let m = 0;
    await expect(
      runWithWakeRetry(async () => {
        m++;
        throw new HttpError(403, "u");
      }, 0),
    ).rejects.toThrow();
    expect(m).toBe(1);
  });
});

describe("링크 형식 검사", () => {
  test("http·https 만 허용하고, 수집기는 나머지를 버린다", async () => {
    expect(isHttpUrl("https://a.example/x")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("data:text/html,x")).toBe(false);
    const src: SourceConfig = { id: "hn", name: "HN", type: "news", official: true, kind: "hacker_news", url: "https://hn.example/v0", intervalMinutes: 30 };
    const f = mockFetch((url) => {
      if (url.endsWith("/topstories.json")) return json([1, 2]);
      if (url.endsWith("/item/1.json")) return json({ id: 1, type: "story", title: "bad", url: "javascript:alert(1)", time: 1 });
      if (url.endsWith("/item/2.json")) return json({ id: 2, type: "story", title: "good", url: "https://ok.example", time: 1 });
      return undefined;
    });
    const out = await runCollector(src, { fetch: f, env: {}, hackerNewsTopN: 5 });
    expect(out.items.map((i) => i.title)).toEqual(["good"]);
  });
});

void fakeVuln;
void text;
