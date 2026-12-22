import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import type { ReportRecord } from "../src/db/repo";
import { ImmediateDigestPolicy } from "../src/report/policy";
import { mailAdapterFromEnv } from "../src/report/mail";
import { ResendAdapter } from "../src/report/resend";
import { sendPendingReports } from "../src/report/reporter";
import type { FeedItem } from "../src/types";
import { json, mockFetch } from "./helpers";

const app = (repo: MemoryRepo) =>
  createApp({
    repo,
    fetch: mockFetch(),
    env: {},
    authenticate: async (t) => (t === "u1" ? { id: "u1", email: "a@example.com" } : t === "u2" ? { id: "u2", email: null } : null),
  });
const get = async (a: ReturnType<typeof app>, path: string, headers: Record<string, string> = {}) => {
  const r = await a.fetch(new Request(`http://local${path}`, { headers }));
  return { status: r.status, body: r.status === 204 ? null : ((await r.json()) as any) };
};

describe("피드 필터 바와 페이지 (유형·영역)", () => {
  test("같은 시각 항목이 많아도 빠짐·중복 없이 끝까지 넘긴다", async () => {
    const repo = new MemoryRepo();
    const items: FeedItem[] = [];
    for (let i = 0; i < 7; i++) items.push({ title: `CVE-${i}: x`, link: `https://n/${i}`, source: "cisa_kev", publishedAt: "2026-12-11T00:00:00.000Z", type: "advisory", advisory: { advisoryId: null, cveIds: [], packages: [] } });
    for (let i = 0; i < 4; i++) items.push({ title: `news ${i}`, link: `https://m/${i}`, source: "hn", publishedAt: "2026-12-11T00:00:00.000Z", type: "news" });
    await repo.insertFeedItems(items);
    const a = app(repo);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r = await get(a, `/api/feed?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((i: any) => i.link));
      cursor = r.body.nextCursor;
    } while (cursor);
    expect(seen.length).toBe(11);
    expect(new Set(seen).size).toBe(11);
    expect(seen.slice(0, 7).every((l) => l.startsWith("https://n/"))).toBe(true); // 같은 시각이면 보안 권고 먼저
  });

  test("버전 번호뿐인 Claude Code 제목에 이름을 붙인다. 다른 출처와 이미 이름이 있는 제목은 그대로", async () => {
    const repo = new MemoryRepo();
    const n = (title: string, source: string, i: number): FeedItem => ({ title, link: `https://v/${i}`, source, publishedAt: `2026-12-1${i}T00:00:00Z`, type: "news" });
    await repo.insertFeedItems([n("2.1.354", "claude_code_changelog", 3), n("Claude Code 2.2.0", "claude_code_changelog", 2), n("2.1.354", "hacker_news", 1)]);
    const { items } = (await get(app(repo), "/api/feed")).body;
    expect(items.map((i: any) => i.title)).toEqual(["Claude Code 2.1.354", "Claude Code 2.2.0", "2.1.354"]);
    expect(items[0].areas).toEqual(items[1].areas); // 이름이 붙으면 분류도 같아진다
    expect(items[2].areas).toEqual(["other"]);
  });

  test("영역 필터: 여러 영역 중 하나라도 맞으면, 기타 포함", async () => {
    const repo = new MemoryRepo();
    await repo.insertFeedItems([
      { title: "React 20 released", link: "https://a/1", source: "hn", publishedAt: "2026-12-14T00:00:00Z", type: "news" },
      { title: "PostgreSQL 19 beta", link: "https://a/2", source: "hn", publishedAt: "2026-12-13T00:00:00Z", type: "news" },
      { title: "A story about gardening", link: "https://a/3", source: "hn", publishedAt: "2026-12-12T00:00:00Z", type: "news" },
      { title: "express issue", link: "https://a/4", source: "gh", publishedAt: "2026-12-11T00:00:00Z", type: "advisory", advisory: { advisoryId: "G", cveIds: [], packages: ["express"] } },
    ]);
    const a = app(repo);
    expect((await get(a, "/api/feed?areas=frontend,database")).body.items.map((i: any) => i.link)).toEqual(["https://a/1", "https://a/2"]);
    expect((await get(a, "/api/feed?areas=other")).body.items.map((i: any) => i.link)).toEqual(["https://a/3"]);
    expect((await get(a, "/api/feed?type=advisory&areas=backend")).body.items.map((i: any) => i.link)).toEqual(["https://a/4"]);
    expect((await get(a, "/api/feed?type=news&areas=backend")).body.items).toEqual([]);
    expect((await get(a, "/api/feed?areas=nope")).status).toBe(400);
    expect((await get(a, "/api/feed?cursor=garbage")).status).toBe(400);
  });

  test("영역 필터 + 페이지: 많이 건너뛰어도 이어진다", async () => {
    const repo = new MemoryRepo();
    const items: FeedItem[] = [];
    for (let i = 0; i < 450; i++) {
      const t = new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
      items.push({ title: i % 150 === 0 ? `React ${i}` : `misc ${i}`, link: `https://b/${i}`, source: "hn", publishedAt: t, type: "news" });
    }
    await repo.insertFeedItems(items);
    const a = app(repo);
    const r1 = await get(a, "/api/feed?areas=frontend&limit=2");
    expect(r1.body.items.map((i: any) => i.title)).toEqual(["React 300", "React 150"]);
    const r2 = await get(a, `/api/feed?areas=frontend&limit=2&cursor=${r1.body.nextCursor}`);
    expect(r2.body.items.map((i: any) => i.title)).toEqual(["React 0"]);
    expect(r2.body.nextCursor).toBeNull();
  });
});

describe("프로젝트 삭제 (Q-02)", () => {
  test("본인 프로젝트만 지우고, 의존성·결과·보고 기록도 지운다", async () => {
    const repo = new MemoryRepo();
    const p = await repo.createProject({ userId: "u1", name: "p", notifyEmail: "a@example.com" });
    await repo.replaceDependencies(p.id, [{ name: "a", version: "1.0.0" }]);
    await repo.createReport({ projectId: p.id, packageName: "a", dedupKey: "k", toEmail: "a@example.com", payload: { projectName: "p", packageName: "a", version: "1.0.0", vulnIds: [], recommended: null } });
    await repo.markAdvisoryMatch(1, p.id);
    const a = app(repo);
    const del = (t: string) => a.fetch(new Request(`http://local/api/projects/${p.id}`, { method: "DELETE", headers: { authorization: `Bearer ${t}` } }));
    expect((await del("u2")).status).toBe(404);
    expect((await a.fetch(new Request(`http://local/api/projects/${p.id}`, { method: "DELETE" }))).status).toBe(401);
    expect((await del("u1")).status).toBe(204);
    expect(repo.projects.size).toBe(0);
    expect(repo.deps.size).toBe(0);
    expect(repo.reports.length).toBe(0);
    expect(repo.matches.size).toBe(0);
  });
});

const rec = (id: number, to: string | null, project: string, pkg: string, createdAt = "2026-12-15T00:00:00.000Z"): ReportRecord => ({
  id, projectId: project, packageName: pkg, dedupKey: `k${id}`, toEmail: to, state: "pending", attempts: 0, lastError: null, createdAt, sentAt: null,
  payload: { projectName: project, packageName: pkg, version: "1.0.0", vulnIds: ["GHSA-x"], recommended: pkg === "nofix" ? null : "1.0.1" },
});

describe("보고 방식 기본값과 메일 어댑터", () => {
  const now = new Date("2026-12-15T01:00:00Z");
  test("받는 사람별로 한 통, 정렬 고정, 오래된 기록과 메일 없는 기록 제외", () => {
    const batches = new ImmediateDigestPolicy("https://web.example/").plan(
      [rec(3, "b@x.io", "zeta", "lodash"), rec(1, "a@x.io", "beta", "nofix"), rec(2, "a@x.io", "alpha", "react"), rec(4, null, "p", "q"), rec(5, "a@x.io", "old", "x", "2026-12-01T00:00:00Z")],
      now,
    );
    expect(batches.map((b) => [b.message.to, b.recordIds])).toEqual([["a@x.io", [2, 1]], ["b@x.io", [3]]]);
    expect(batches[0]!.message.subject).toBe("[IT News Hub] 변경이 필요한 패키지 2개");
    expect(batches[0]!.message.text).toContain("- react 1.0.0 → 권장 1.0.1 (GHSA-x)");
    expect(batches[0]!.message.text).toContain("권장 수정 버전 없음");
    expect(batches[0]!.message.text).toContain("자세히 보기: https://web.example");
  });

  test("키나 발신 주소가 없으면 어댑터 없음 → 보내지 않고 기록 유지", async () => {
    expect(mailAdapterFromEnv({})).toBeNull();
    expect(mailAdapterFromEnv({ RESEND_API_KEY: "k" })).toBeNull();
    expect(mailAdapterFromEnv({ MAIL_FROM: "a@b.c" })).toBeNull();
    const repo = new MemoryRepo();
    await repo.createReport({ projectId: "p", packageName: "a", dedupKey: "k", toEmail: "a@x.io", payload: rec(1, "a@x.io", "p", "a").payload });
    const s = await sendPendingReports(repo, mailAdapterFromEnv({}), new ImmediateDigestPolicy());
    expect(s.configured).toBe(false);
    expect(repo.reports[0]!.state).toBe("pending");
  });

  test("Resend 요청 형식과 실패 처리", async () => {
    const f = mockFetch((url, init) => {
      if (url !== "https://api.resend.com/emails") return undefined;
      const h = init!.headers as Record<string, string>;
      if (h.authorization !== "Bearer test-key") return json({ message: "bad key" }, 401);
      const body = JSON.parse(String(init!.body));
      expect(body).toEqual({ from: "IT News Hub <alerts@example.com>", to: ["a@x.io"], subject: "s", text: "t" });
      return json({ id: "49a3999c-0000" });
    });
    await new ResendAdapter("test-key", "IT News Hub <alerts@example.com>", f).send({ to: "a@x.io", subject: "s", text: "t" });
    await expect(new ResendAdapter("wrong", "x@example.com", f).send({ to: "a@x.io", subject: "s", text: "t" })).rejects.toThrow("401");
  });

  test("어댑터 + 기본 방식으로 수집 때 발송: 성공은 sent, 실패는 다음에 한 번 더", async () => {
    const repo = new MemoryRepo();
    for (const [i, to] of [[1, "a@x.io"], [2, "b@x.io"]] as const) {
      const p = await repo.createProject({ userId: `u${i}`, name: "p", notifyEmail: to });
      await repo.createReport({ projectId: p.id, packageName: `pkg${i}`, dedupKey: `k${i}`, toEmail: to, payload: rec(i, to, "p", `pkg${i}`).payload });
    }
    const sent: string[] = [];
    const adapter = { send: async (m: { to: string }) => { if (m.to === "b@x.io") throw new Error("422"); sent.push(m.to); } };
    const policy = new ImmediateDigestPolicy();
    const nowDate = new Date(Date.now() + 1000);
    expect(await sendPendingReports(repo, adapter, policy, nowDate)).toEqual({ configured: true, sent: 1, failed: 1 });
    expect(await sendPendingReports(repo, adapter, policy, nowDate)).toEqual({ configured: true, sent: 0, failed: 1 });
    expect(await sendPendingReports(repo, adapter, policy, nowDate)).toEqual({ configured: true, sent: 0, failed: 0 });
    expect(sent).toEqual(["a@x.io"]);
  });
});

describe("API 문서 (RSSHub 와 같은 구성: /openapi.json + /reference)", () => {
  test("OpenAPI 3.1 문서에 모든 경로가 있고, Scalar 레퍼런스가 뜬다", async () => {
    const a = app(new MemoryRepo());
    const r = await get(a, "/api/openapi.json");
    expect(r.status).toBe(200);
    expect(r.body.openapi).toBe("3.1.0");
    expect(Object.keys(r.body.paths).sort()).toEqual([
      "/api/collect", "/api/feed", "/api/github", "/api/github/link", "/api/github/lockfiles", "/api/github/repos", "/api/health",
      "/api/projects", "/api/projects/from-repo", "/api/projects/{id}", "/api/projects/{id}/lockfile", "/api/projects/{id}/recheck",
      "/api/projects/{id}/repo", "/api/projects/{id}/reports", "/api/projects/{id}/sync", "/api/projects/{id}/test-mail", "/api/scan", "/api/scan/lockfile", "/api/sources",
    ]);
    expect(Object.keys(r.body.paths["/api/projects/{id}"]).sort()).toEqual(["delete", "get", "patch"]);
    expect(Object.keys(r.body.paths["/api/projects/{id}/repo"]).sort()).toEqual(["delete", "put"]);
    expect(r.body.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
    expect(r.body.components.schemas.PackageResult).toBeDefined();
    const ref = await a.fetch(new Request("http://local/api/reference"));
    expect(ref.status).toBe(200);
    expect(await ref.text()).toContain("/api/openapi.json");
  });

  test("스키마 검증 실패는 {error} 400", async () => {
    const a = app(new MemoryRepo());
    const r = await a.fetch(new Request("http://local/api/scan/lockfile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nope: 1 }) }));
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toContain("content");
    const f = await get(a, "/api/feed?type=bogus");
    expect(f.status).toBe(400);
  });
});
