// 리뷰 H-6: 운영 저장소(PgRepo)를 실제 PostgreSQL 에서 검증한다.
// PGlite(프로세스 안 PostgreSQL)를 소켓 서버로 열고, 저장소 마이그레이션 SQL 을 그대로 적용한 뒤
// postgres.js 로 접속한다. 외부 DB·네트워크를 쓰지 않는다.
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { MemoryRepo } from "../src/db/memoryRepo";
import { PgRepo } from "../src/db/pgRepo";
import type { Repo } from "../src/db/repo";
import { flagNewlyExploited } from "../src/projects";
import type { FeedItem } from "../src/types";

const PORT = 40000 + Math.floor(Math.random() * 20000);
let db: PGlite;
let server: PGLiteSocketServer;
let repo: PgRepo;

beforeAll(async () => {
  db = await PGlite.create();
  // 0003 은 Supabase 전용 확장(pg_cron·pg_net·vault)이라 제외한다
  for (const f of ["0001_init.sql", "0002_advisory_match_queue.sql"]) {
    await db.exec(readFileSync(join(import.meta.dir, "..", "migrations", f), "utf8"));
  }
  // 0005 는 auth.users 를 참조한다. Supabase 의 auth 스키마 대신 최소 테이블을 만든다
  await db.exec("create schema auth; create table auth.users (id uuid primary key);");
  await db.exec(readFileSync(join(import.meta.dir, "..", "migrations", "0005_github_repos.sql"), "utf8"));
  await db.exec(readFileSync(join(import.meta.dir, "..", "migrations", "0006_repo_lock_files.sql"), "utf8"));
  await db.exec(readFileSync(join(import.meta.dir, "..", "migrations", "0007_advisory_cwes.sql"), "utf8"));
  await db.exec(readFileSync(join(import.meta.dir, "..", "migrations", "0008_projects_user_repo_unique.sql"), "utf8"));
  server = new PGLiteSocketServer({ db, port: PORT, host: "127.0.0.1" });
  await server.start();
  repo = new PgRepo(`postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`, { max: 1 });
});

afterAll(async () => {
  await repo?.close();
  await server?.stop();
  await db?.close();
});

const adv = (n: number, at: string, extra: Partial<NonNullable<FeedItem["advisory"]>> = {}): FeedItem => ({
  title: `adv ${n}`,
  link: `https://a.example/${n}`,
  source: "gh",
  publishedAt: at,
  type: "advisory",
  advisory: { advisoryId: `GHSA-${n}`, cveIds: [`CVE-${n}`], packages: [], ...extra },
});
const news = (n: number, at: string | null): FeedItem => ({ title: `news ${n}`, link: `https://n.example/${n}?utm_source=x`, source: "hn", publishedAt: at, type: "news" });

describe("PgRepo (실제 PostgreSQL)", () => {
  test("피드 일괄 저장: 링크 정규화·중복 제거, 배열·범위 컬럼, 새 항목만 반환", async () => {
    const T = "2026-12-11T00:00:00.000Z";
    const first = await repo.insertFeedItems([
      adv(1, T, { packages: ["a", "b"], ranges: [{ packageName: "a", vulnerableRange: "< 1.0.1" }] }),
      adv(2, T),
      news(1, T),
      news(1, T), // 같은 입력 안의 중복
    ]);
    expect(first.map((f) => f.link).sort()).toEqual(["https://a.example/1", "https://a.example/2", "https://n.example/1"]);
    expect(first.find((f) => f.title === "adv 1")!.advisory!.packages).toEqual(["a", "b"]);
    const again = await repo.insertFeedItems([adv(1, T), news(1, T)]);
    expect(again).toEqual([]);
    const pending = await repo.listPendingAdvisoryMatches(10);
    expect(pending.map((p) => [p.advisoryId, p.packages, p.ranges])).toEqual([["GHSA-1", ["a", "b"], [{ packageName: "a", vulnerableRange: "< 1.0.1" }]]]);
    await repo.finishAdvisoryMatch(pending[0]!.id, false);
    expect((await repo.listPendingAdvisoryMatches(10))[0]!.attempts).toBe(1);
    await repo.finishAdvisoryMatch(pending[0]!.id, true);
    expect(await repo.listPendingAdvisoryMatches(10)).toEqual([]);
  });

  test("이미 있는 권고: cwes·product 만 채우고 새 항목으로 돌려주지 않는다. 빈 값으로 지우지 않는다", async () => {
    const T = "2025-06-01T00:00:00.000Z";
    const read = async () => (await repo.listFeedItems({ type: "advisory", limit: 200 })).find((f) => f.title === "adv 50")!.advisory!;
    expect((await repo.insertFeedItems([adv(50, T)])).length).toBe(1);
    expect(await read()).toMatchObject({ cwes: [], product: null });
    const mixed = await repo.insertFeedItems([adv(50, T, { cwes: ["CWE-78", "CWE-20"], product: "Mitel MiCollab" }), adv(51, T, { cwes: ["CWE-79"] })]);
    expect(mixed.map((f) => f.title)).toEqual(["adv 51"]);
    expect(await read()).toMatchObject({ cwes: ["CWE-78", "CWE-20"], product: "Mitel MiCollab" });
    await repo.insertFeedItems([adv(50, T)]);
    expect(await read()).toMatchObject({ cwes: ["CWE-78", "CWE-20"], product: "Mitel MiCollab" });
    // 다른 출처가 같은 링크를 가리켜도 바꾸지 않는다
    await repo.insertFeedItems([{ ...adv(50, T, { cwes: ["CWE-1"] }), source: "other" }]);
    expect((await read()).cwes).toEqual(["CWE-78", "CWE-20"]);
  });

  test("500건 넘는 일괄 저장 (청크 경계)", async () => {
    const many = Array.from({ length: 1203 }, (_, i) => news(1000 + i, "2026-01-01T00:00:00.000Z"));
    const out = await repo.insertFeedItems(many);
    expect(out.length).toBe(1203);
  });

  test("커서 페이지: 같은 시각 항목이 많고 유형이 섞여도 빠짐·중복 없이, 보안 권고 먼저", async () => {
    const T = "2026-12-20T00:00:00.000Z";
    await repo.insertFeedItems([...Array.from({ length: 5 }, (_, i) => adv(100 + i, T)), ...Array.from({ length: 4 }, (_, i) => news(100 + i, T))]);
    const seen: string[] = [];
    let cursor: Parameters<PgRepo["listFeedItems"]>[0]["cursor"];
    for (let i = 0; i < 10; i++) {
      const page = await repo.listFeedItems({ limit: 3, cursor });
      const top = page.filter((p) => (p.publishedAt ?? "") === T);
      seen.push(...top.map((p) => p.link));
      if (top.length < page.length || page.length < 3) break;
      const last = page[page.length - 1]!;
      cursor = { at: new Date(last.publishedAt ?? last.collectedAt).toISOString(), rank: last.type === "advisory" ? 1 : 0, id: last.id };
    }
    expect(new Set(seen).size).toBe(9);
    expect(seen.slice(0, 5).every((l) => l.startsWith("https://a.example/"))).toBe(true);
    // 유형 필터
    const onlyNews = await repo.listFeedItems({ type: "news", limit: 3 });
    expect(onlyNews.every((n) => n.type === "news")).toBe(true);
  });

  test("KEV 사본 교체와 조회", async () => {
    await repo.replaceKev([{ cveId: "CVE-1", vendorProject: "v", product: "p", vulnerabilityName: "n", dateAdded: "2026-01-01" }]);
    await repo.replaceKev([{ cveId: "CVE-2", vendorProject: "v", product: "p", vulnerabilityName: "n", dateAdded: "2026-01-02" }]);
    expect([...(await repo.kevLookup(["CVE-1", "CVE-2", "CVE-3"]))]).toEqual(["CVE-2"]);
    expect([...(await repo.kevLookup([]))]).toEqual([]);
  });

  test("출처 상태: 실패해도 마지막 성공 시각 유지", async () => {
    await repo.recordSourceAttempt("s1", "2026-12-01T00:00:00.000Z", null);
    await repo.recordSourceAttempt("s1", "2026-12-01T01:00:00.000Z", "HTTP 500");
    const st = (await repo.getSourceStatuses()).get("s1")!;
    expect(st.lastSuccessAt).toBe("2026-12-01T00:00:00.000Z");
    expect(st.lastError).toBe("HTTP 500");
  });

  test("프로젝트·의존성·점검 결과·보고·삭제 (cascade)", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const p = await repo.createProject({ userId, name: "proj", notifyEmail: "a@example.com" });
    expect((await repo.listProjects(userId)).map((x) => x.id)).toEqual([p.id]);
    await repo.replaceDependencies(p.id, [{ name: "a", version: "1.0.0" }, { name: "a", version: "2.0.0" }]);
    expect(await repo.getDependencies(p.id)).toEqual([{ name: "a", version: "1.0.0" }, { name: "a", version: "2.0.0" }]);
    expect((await repo.findProjectsUsingPackages(["a"])).length).toBe(2);

    const base = { projectId: p.id, packageName: "a", status: "none" as const, requiredVersion: null, checkedAt: "2026-12-01T00:00:00.000Z" };
    const result = { name: "a", version: "1.0.0" } as any;
    await repo.upsertCheckResult({ ...base, installedVersion: "1.0.0", result });
    await repo.upsertCheckResult({ ...base, installedVersion: "1.0.0", status: "change_required", requiredVersion: "1.0.1", result });
    await repo.upsertCheckResult({ ...base, installedVersion: "2.0.0", result });
    let rows = await repo.getCheckResults(p.id);
    expect(rows.find((r) => r.installedVersion === "1.0.0")!.status).toBe("change_required");
    await repo.deleteCheckResultsExcept(p.id, ["a@2.0.0"]);
    rows = await repo.getCheckResults(p.id);
    expect(rows.map((r) => r.installedVersion)).toEqual(["2.0.0"]);
    await repo.deleteCheckResultsExcept(p.id, []); // 빈 목록 = 전부 지움
    expect(await repo.getCheckResults(p.id)).toEqual([]);

    // saveProjectState: 의존성 교체 + 일괄 upsert + 나머지 삭제를 한 트랜잭션으로
    await repo.saveProjectState(p.id, {
      deps: [{ name: "a", version: "3.0.0" }],
      rows: [{ ...base, installedVersion: "3.0.0", status: "change_required", requiredVersion: "3.0.1", result }],
      keepKeys: ["a@3.0.0"],
    });
    expect(await repo.getDependencies(p.id)).toEqual([{ name: "a", version: "3.0.0" }]);
    expect((await repo.getCheckResults(p.id)).map((r) => [r.installedVersion, r.status])).toEqual([["3.0.0", "change_required"]]);
    // 중간에 실패하면 아무것도 바뀌지 않는다 (잘못된 status 로 check 제약 위반)
    await expect(
      repo.saveProjectState(p.id, { deps: [], rows: [{ ...base, installedVersion: "4.0.0", status: "bogus" as any, result }], keepKeys: [] }),
    ).rejects.toThrow();
    expect(await repo.getDependencies(p.id)).toEqual([{ name: "a", version: "3.0.0" }]);
    expect((await repo.getCheckResults(p.id)).length).toBe(1);

    const r1 = await repo.createReport({ projectId: p.id, packageName: "a", dedupKey: "k1", toEmail: "a@example.com", payload: { projectName: "proj", packageName: "a", version: "1.0.0", vulnIds: ["X"], recommended: "1.0.1" } });
    expect(r1).not.toBeNull();
    expect(await repo.createReport({ ...r1!, dedupKey: "k1" })).toBeNull();
    await repo.markReport(r1!.id, "failed", "boom", "2026-12-01T00:00:00.000Z");
    expect((await repo.listUnsentReports(2))[0]!.attempts).toBe(1);
    await repo.markReport(r1!.id, "sent", null, "2026-12-01T00:00:00.000Z");
    expect(await repo.listUnsentReports(2)).toEqual([]);
    await repo.createReport({ projectId: p.id, packageName: "a", dedupKey: "k2", toEmail: null, payload: { projectName: "proj", packageName: "a", version: "3.0.0", vulnIds: ["Y"], recommended: null } });
    expect((await repo.listReports(p.id, 10)).map((r) => [r.dedupKey, r.state, r.sentAt !== null])).toEqual([
      ["k2", "pending", false],
      ["k1", "sent", true],
    ]);

    // 이름·알림 메일 바꾸기: 주지 않은 값은 그대로
    expect(await repo.updateProject(p.id, { notifyEmail: null })).toMatchObject({ name: "proj", notifyEmail: null });
    expect(await repo.updateProject(p.id, { name: "renamed" })).toMatchObject({ name: "renamed", notifyEmail: null });
    expect(await repo.updateProject(p.id, { notifyEmail: "b@example.com" })).toMatchObject({ name: "renamed", notifyEmail: "b@example.com" });
    expect(await repo.updateProject("00000000-0000-4000-8000-000000000000", { name: "x" })).toBeNull();

    const [advRow] = await repo.insertFeedItems([adv(999, "2026-12-01T00:00:00.000Z")]);
    await repo.markAdvisoryMatch(advRow!.id, p.id);
    await repo.markAdvisoryMatch(advRow!.id, p.id); // 중복 표시는 무시
    expect([...(await repo.listAdvisoryMatches(userId))]).toEqual([advRow!.id]);

    await repo.deleteProject(p.id);
    expect(await repo.getProject(p.id)).toBeNull();
    expect(await repo.getDependencies(p.id)).toEqual([]);
    expect(await repo.listUnsentReports(5)).toEqual([]);
    expect([...(await repo.listAdvisoryMatches(userId))]).toEqual([]);
  });

  test("GitHub 설치 확인 기록과 레포 연결·동기화 기록", async () => {
    const uid = "22222222-2222-2222-2222-222222222222";
    await db.exec(`insert into auth.users (id) values ('${uid}')`);
    await repo.replaceGithubInstallations(uid, [{ installationId: 7, accountLogin: "me", accountType: "User" }, { installationId: 9, accountLogin: "org", accountType: "Organization" }]);
    await repo.replaceGithubInstallations(uid, [{ installationId: 7, accountLogin: "me", accountType: "User" }]);
    expect(await repo.listGithubInstallations(uid)).toEqual([{ installationId: 7, accountLogin: "me", accountType: "User" }]);

    const p = await repo.createProject({ userId: uid, name: "gh", notifyEmail: null });
    expect(p.repo).toBeNull();
    await repo.setProjectRepo(p.id, { installationId: 7, repoId: 100, fullName: "me/app", branch: "main", paths: ["bun.lock", "web/bun.lock"] });
    const files = [
      { path: "bun.lock", format: "bun", sha: "s1", packages: 3, error: null },
      { path: "web/bun.lock", format: "bun", sha: null, packages: null, error: "없음" },
    ];
    await repo.recordRepoSync(p.id, { at: "2026-12-21T00:00:00.000Z", error: null, files });
    await repo.recordRepoSync(p.id, { at: "2026-12-21T01:00:00.000Z", error: "boom" });
    const got = (await repo.getProject(p.id))!;
    expect(got.repo).toEqual({ installationId: 7, repoId: 100, fullName: "me/app", branch: "main", files, syncedAt: "2026-12-21T01:00:00.000Z", error: "boom" });
    // 기본 브랜치·레포 이름은 줄 때만 바뀐다
    await repo.recordRepoSync(p.id, { at: "2026-12-21T02:00:00.000Z", error: null, branch: "develop" });
    expect((await repo.getProject(p.id))!.repo).toMatchObject({ branch: "develop", fullName: "me/app", files, error: null });
    await repo.recordRepoSync(p.id, { at: "2026-12-21T03:00:00.000Z", error: null, fullName: "me/renamed" });
    expect((await repo.getProject(p.id))!.repo).toMatchObject({ branch: "develop", fullName: "me/renamed" });
    expect((await repo.listLinkedProjects({ limit: 5, installationId: 7, repoId: 100 })).map((x) => x.id)).toEqual([p.id]);
    expect(await repo.listLinkedProjects({ limit: 5, repoId: 101 })).toEqual([]);

    await repo.removeGithubInstallation(7, "해제됨");
    expect(await repo.listGithubInstallations(uid)).toEqual([]);
    expect((await repo.getProject(p.id))!.repo).toMatchObject({ installationId: null, error: "해제됨", repoId: 100 });
    expect(await repo.listLinkedProjects({ limit: 5 })).toEqual([]);
    await repo.setProjectRepo(p.id, null);
    expect((await repo.getProject(p.id))!.repo).toBeNull();
  });

  // 서버가 막 켜졌을 때의 첫 조회. 드라이버가 배열 형식을 아직 모를 때도 되어야 한다 (운영에서 첫 점검이 "KEV 조회 실패"로 끝났다)
  for (const [name, call] of [
    ["kevLookup", (r: PgRepo) => r.kevLookup(["CVE-0000-1", 'a,"b\\'])],
    ["findProjectsUsingPackages", (r: PgRepo) => r.findProjectsUsingPackages(["no-such", "@a/b"])],
    ["deleteCheckResultsExcept", (r: PgRepo) => r.deleteCheckResultsExcept("66666666-6666-6666-6666-666666666666", ["a@1.0.0"]).then(() => [])],
  ] as const) {
    test(`새 연결의 첫 조회가 배열이어도 된다: ${name}`, async () => {
      await repo.close();
      const fresh = new PgRepo(`postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`, { max: 1 });
      try {
        expect([...((await call(fresh)) as Iterable<unknown>)]).toEqual([]);
      } finally {
        await fresh.close();
        repo = new PgRepo(`postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`, { max: 1 });
      }
    });
  }

  test("0009: 연결된 프로젝트의 파일 sha 만 비우고, 멈춘 연결과 나머지 값은 그대로 둔다", async () => {
    const files = [
      { path: "bun.lock", format: "bun" as const, sha: "s1", packages: 50, error: null, manifest: true },
      { path: "web/bun.lock", format: "bun" as const, sha: "s2", packages: 223, error: null, manifest: null },
    ];
    const userId = "55555555-5555-5555-5555-555555555555";
    const [live, paused] = [await repo.createProject({ userId, name: "live", notifyEmail: null }), await repo.createProject({ userId, name: "paused", notifyEmail: null })];
    for (const [p, installationId, repoId] of [[live, 71, 601], [paused, 72, 602]] as const) {
      await repo.setProjectRepo(p.id, { installationId, repoId, fullName: "me/x", branch: "main", paths: files.map((f) => f.path) });
      await repo.recordRepoSync(p.id, { at: "2026-12-22T00:00:00.000Z", error: null, files });
    }
    await repo.removeGithubInstallation(72, "해제됨");
    const sql = (repo as unknown as { sql: { unsafe(q: string): Promise<unknown> } }).sql;
    await sql.unsafe(readFileSync(join(import.meta.dir, "..", "migrations", "0009_resync_placements.sql"), "utf8"));
    expect((await repo.getProject(live.id))!.repo!.files).toEqual(files.map((f) => ({ ...f, sha: null })));
    expect((await repo.getProject(paused.id))!.repo!.files).toEqual(files);
    for (const p of [live, paused]) await repo.deleteProject(p.id);
  });

  test("나중에 KEV 에 오른 취약점을 찾아 표시한다. 그 사이 바뀐 결과는 덮지 않는다", async () => {
    const p = await repo.createProject({ userId: "77777777-7777-7777-7777-777777777777", name: "kev", notifyEmail: "a@example.com" });
    const vuln = (id: string, aliases: string[], activelyExploited = false) => ({ id, aliases, activelyExploited, fixedVersions: [] });
    const row = (packageName: string, vulns: unknown[], status = "change_required") => ({
      projectId: p.id, packageName, installedVersion: "1.0.0", status: status as any, requiredVersion: null, checkedAt: "2026-12-22T00:00:00.123Z",
      result: { name: packageName, version: "1.0.0", state: "vulnerable", vulns, recommended: "1.0.1" } as any,
    });
    await repo.saveProjectState(p.id, {
      rows: [
        row("by-alias", [vuln("GHSA-1", ["CVE-2099-1"]), vuln("GHSA-2", ["CVE-2099-9"])]),
        row("by-id", [vuln("CVE-2099-1", [])]),
        row("already", [vuln("GHSA-1", ["CVE-2099-1"], true)]),
        row("not-kev", [vuln("GHSA-3", [])]),
        row("resolved", [], "resolved"),
      ],
    });
    const kev = (cveId: string) => ({ cveId, vendorProject: "v", product: "p", vulnerabilityName: "n", dateAdded: "2026-12-22" });
    await repo.replaceKev([kev("CVE-2099-1"), kev("CVE-2099-2")] as any);
    expect((await repo.listNewlyExploited()).filter((r) => r.projectId === p.id).map((r) => r.packageName)).toEqual(["by-alias", "by-id"]);

    expect(await flagNewlyExploited(repo)).toEqual({ flagged: 2, reportsCreated: 2 });
    expect(await flagNewlyExploited(repo)).toEqual({ flagged: 0, reportsCreated: 0 });
    const a = (await repo.getCheckResults(p.id)).find((r) => r.packageName === "by-alias")!;
    expect([a.result.activelyExploited, a.result.vulns.map((v) => v.activelyExploited)]).toEqual([true, [true, false]]);
    expect((await repo.listReports(p.id, 10)).map((r) => [r.packageName, r.payload.reason, r.payload.vulnIds, r.payload.exploited])).toEqual([
      ["by-id", "kev", ["CVE-2099-1"], true],
      ["by-alias", "kev", ["GHSA-1"], true],
    ]);
    expect(await repo.replaceResultIfSame({ ...a, checkedAt: "2026-12-21T00:00:00.000Z" })).toBe(false);
    await repo.deleteProject(p.id);
  });

  // 메모리 저장소도 같은 규칙이어야 앱 테스트가 운영과 같다
  for (const kind of ["PgRepo", "MemoryRepo"] as const) {
    test(`한 회원이 같은 레포를 두 프로젝트에 연결할 수 없다 (${kind})`, async () => {
      const r: Repo = kind === "PgRepo" ? repo : new MemoryRepo();
      const [u1, u2] = ["33333333-3333-3333-3333-333333333333", "44444444-4444-4444-4444-444444444444"];
      const link = (repoId: number, paths = ["bun.lock"]) => ({ installationId: 7, repoId, fullName: "me/app", branch: "main", paths });
      const make = (userId: string) => r.createProject({ userId, name: "p", notifyEmail: null });
      const [a, b, other] = [await make(u1), await make(u1), await make(u2)];
      await r.setProjectRepo(a.id, link(500));
      const err = await r.setProjectRepo(b.id, link(500)).then(() => null, (e) => e);
      expect(err?.code).toBe("23505");
      expect((await r.getProject(b.id))!.repo).toBeNull();
      await r.setProjectRepo(a.id, link(500, ["web/bun.lock"])); // 자기 자신은 다시 연결할 수 있다
      await r.setProjectRepo(b.id, link(501)); // 다른 레포
      await r.setProjectRepo(other.id, link(500)); // 다른 회원
      // 연결을 끊으면 다른 프로젝트가 쓸 수 있고, 연결 없는 프로젝트는 몇 개든 된다
      await r.setProjectRepo(a.id, null);
      await r.setProjectRepo(b.id, link(500));
      expect((await r.getProject(b.id))!.repo!.repoId).toBe(500);
      for (const p of [a, b, other]) await r.deleteProject(p.id);
    });
  }
});
