// 리뷰 HIGH 수정 검증 (H-2 요청 제한, H-3 패키지 수 상한, H-4 권장 버전 재검증, H-5 대조 재시도)
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import { MAX_PACKAGES, parseLockfile } from "../src/lockfile";
import { parseNpmDoc } from "../src/npmRegistry";
import { isAffectedBy } from "../src/osv";
import { MAX_MATCH_ATTEMPTS, matchPendingAdvisories } from "../src/projects";
import { RateLimiter, Semaphore } from "../src/rateLimit";
import { recommend } from "../src/recommend";
import { scanPackages } from "../src/scan";
import { json, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const rangeVuln = (id: string, pkg: string, ranges: [string, string][]) => ({
  id,
  summary: id,
  details: "",
  aliases: [],
  affected: [
    {
      package: { name: pkg, ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: ranges.flatMap(([i, f]) => [{ introduced: i }, ...(f ? [{ fixed: f }] : [])]) }],
    },
  ],
  database_specific: { severity: "HIGH" },
});

describe("H-4 권장 버전이 다른 취약점에 다시 걸리지 않게", () => {
  test("OSV 범위 평가: introduced/fixed 여러 구간, last_affected, versions", () => {
    const v = rangeVuln("A", "p", [["0", "1.5.0"], ["2.0.0", "2.3.0"]]);
    expect(isAffectedBy(v as any, "p", "1.4.9")).toBe(true);
    expect(isAffectedBy(v as any, "p", "1.5.0")).toBe(false);
    expect(isAffectedBy(v as any, "p", "2.0.1")).toBe(true);
    expect(isAffectedBy(v as any, "p", "2.3.0")).toBe(false);
    expect(isAffectedBy(v as any, "other", "1.0.0")).toBe(false);
    const la = { affected: [{ package: { name: "p", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "1.0.0" }, { last_affected: "1.2.0" }] }] }] };
    expect(isAffectedBy(la as any, "p", "1.2.0")).toBe(true);
    expect(isAffectedBy(la as any, "p", "1.2.1")).toBe(false);
    const listed = { affected: [{ package: { name: "p", ecosystem: "npm" }, versions: ["3.0.0"] }] };
    expect(isAffectedBy(listed as any, "p", "3.0.0")).toBe(true);
  });

  test("다음 메이저로 올린 후보가 다른 취약점의 재발 구간에 들면 그 취약점의 수정 버전까지 올린다", () => {
    const A = rangeVuln("A", "p", [["0", "1.5.0"], ["2.0.0", "2.3.0"]]);
    const B = rangeVuln("B", "p", [["0", "2.0.1"]]);
    const info = parseNpmDoc(npmDoc(["1.0.0", "1.5.0", "2.0.1", "2.3.0", "2.4.0"], "2.4.0"));
    const vulns = [A, B].map((v) => ({
      id: v.id,
      fixedVersions: v.affected[0]!.ranges[0]!.events.flatMap((e: any) => (e.fixed ? [e.fixed] : [])),
      affects: (ver: string) => isAffectedBy(v as any, "p", ver),
    }));
    const r = recommend("1.0.0", vulns, info);
    expect(r.recommended).toBe("2.3.0"); // 2.0.1 은 A 의 2.0.0~2.3.0 구간에 든다
    expect(r.majorChange).toBe(true);
    // 재검증이 없던 예전 방식이라면 2.0.1 이었다
    expect(recommend("1.0.0", vulns.map(({ affects, ...v }) => v), info).recommended).toBe("2.0.1");
  });

  test("후보 이후로 벗어날 수정 버전이 없으면 수정 버전 없음으로 표시", () => {
    const A = rangeVuln("A", "p", [["0", "1.5.0"], ["2.0.0", ""]]); // 2.x 전체 영향, 수정 없음
    const B = rangeVuln("B", "p", [["0", "2.0.1"]]);
    const info = parseNpmDoc(npmDoc(["1.0.0", "1.5.0", "2.0.1"], "2.0.1"));
    const vulns = [A, B].map((v) => ({
      id: v.id,
      fixedVersions: v.affected[0]!.ranges[0]!.events.flatMap((e: any) => (e.fixed ? [e.fixed] : [])),
      affects: (ver: string) => isAffectedBy(v as any, "p", ver),
    }));
    const r = recommend("1.0.0", vulns, info);
    expect(r.recommended).toBe("2.0.1");
    expect(r.noFixVulnIds).toEqual(["A"]);
  });

  test("scanPackages 가 OSV 기록으로 재검증을 연결한다", async () => {
    const A = rangeVuln("A", "p", [["0", "1.5.0"], ["2.0.0", "2.3.0"]]);
    const B = rangeVuln("B", "p", [["0", "2.0.1"]]);
    const f = mockFetch(osvRoute({ "p@1.0.0": ["A", "B"] }, { A, B }), npmRoute({ p: npmDoc(["1.0.0", "1.5.0", "2.0.1", "2.3.0"], "2.3.0") }));
    const [r] = await scanPackages([{ name: "p", version: "1.0.0" }], { fetch: f, kevLookup: async () => new Set() });
    expect(r!.recommended).toBe("2.3.0");
  });
});

describe("H-2 점검 요청 제한", () => {
  test("RateLimiter: 창 안에서 한도를 넘으면 남은 초를 돌려주고, 창이 지나면 다시 허용", () => {
    const rl = new RateLimiter({ limit: 2, windowMs: 1000 });
    expect(rl.check("a", 0)).toBeNull();
    expect(rl.check("a", 10)).toBeNull();
    expect(rl.check("a", 20)).toBe(1);
    expect(rl.check("b", 20)).toBeNull();
    expect(rl.check("a", 1001)).toBeNull();
  });

  test("Semaphore: 동시 실행 상한과 대기열 상한", async () => {
    const s = new Semaphore(1, 1);
    const r1 = await s.acquire();
    const p2 = s.acquire(); // 대기
    expect(await s.acquire()).toBeNull(); // 대기열 가득 참
    r1!();
    const r2 = await p2;
    expect(r2).not.toBeNull();
    r2!();
  });

  test("같은 클라이언트가 분당 한도를 넘으면 429 와 Retry-After, 다른 클라이언트는 영향 없음", async () => {
    const f = mockFetch(osvRoute({}, {}), npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const app = createApp({ repo: new MemoryRepo(), fetch: f, env: { SCAN_RATE_PER_MIN: "2" }, authenticate: null });
    const call = (ip: string) =>
      app.fetch(
        new Request("http://x/api/scan", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` },
          body: JSON.stringify({ packages: [{ name: "a", version: "1.0.0" }] }),
        }),
      );
    expect((await call("1.1.1.1")).status).toBe(200);
    expect((await call("1.1.1.1")).status).toBe(200);
    const third = await call("1.1.1.1");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect(((await third.json()) as any).error).toContain("요청이 너무 많습니다");
    expect((await call("2.2.2.2")).status).toBe(200);
    // 점검이 아닌 경로(피드)는 제한하지 않는다
    for (let i = 0; i < 5; i++) expect((await app.fetch(new Request("http://x/api/feed"))).status).toBe(200);
  });

  test("동시 점검 수와 대기열이 가득 차면 429", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = mockFetch(async (url) => {
      if (url.endsWith("/v1/querybatch")) {
        await gate;
        return json({ results: [{}] });
      }
      return undefined;
    }, npmRoute({ a: npmDoc(["1.0.0"], "1.0.0") }));
    const app = createApp({ repo: new MemoryRepo(), fetch: f, env: { SCAN_MAX_CONCURRENT: "1", SCAN_MAX_QUEUE: "1" }, authenticate: null });
    const call = (ip: string) =>
      app.fetch(new Request("http://x/api/scan", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ packages: [{ name: "a", version: "1.0.0" }] }) }));
    const a = call("1.1.1.1"); // 실행
    await new Promise((r) => setTimeout(r, 10));
    const b = call("2.2.2.2"); // 대기
    await new Promise((r) => setTimeout(r, 10));
    const c = await call("3.3.3.3"); // 거절
    expect(c.status).toBe(429);
    release();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
  });
});

describe("H-3 패키지 수 상한", () => {
  test("lock 파일 패키지가 상한을 넘으면 too_many 로 거부", () => {
    const packages: Record<string, unknown> = { "": {} };
    for (let i = 0; i <= MAX_PACKAGES; i++) packages[`node_modules/p${i}`] = { version: "1.0.0" };
    const r = parseLockfile(JSON.stringify({ lockfileVersion: 3, packages }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.code).toBe("too_many");
  });

  test("API 는 422 code=too_many", async () => {
    const packages: Record<string, unknown> = { "": {} };
    for (let i = 0; i <= MAX_PACKAGES; i++) packages[`node_modules/p${i}`] = { version: "1.0.0" };
    const app = createApp({ repo: new MemoryRepo(), fetch: mockFetch(), env: {}, authenticate: null });
    const r = await app.fetch(
      new Request("http://x/api/scan/lockfile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: JSON.stringify({ lockfileVersion: 3, packages }) }) }),
    );
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).code).toBe("too_many");
  });
});

describe("H-5 권고 대조 재시도", () => {
  async function setup() {
    const repo = new MemoryRepo();
    const p = await repo.createProject({ userId: "u1", name: "proj", notifyEmail: "dev@example.com" });
    await repo.replaceDependencies(p.id, [{ name: "a", version: "1.0.0" }]);
    const [adv] = await repo.insertFeedItems([
      {
        title: "a issue",
        link: "https://github.com/advisories/GHSA-new",
        source: "gh",
        publishedAt: null,
        type: "advisory",
        advisory: { advisoryId: "GHSA-new", cveIds: [], packages: ["a"], ranges: [{ packageName: "a", vulnerableRange: "< 1.0.1" }] },
      },
    ]);
    return { repo, p, adv: adv! };
  }
  const vuln = rangeVuln("GHSA-new", "a", [["0", "1.0.1"]]);
  const npm = npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1") });

  test("OSV 가 아직 권고를 모르면 대기에 남고, 다음 수집에서 반영되면 상태 전이와 보고를 만든다", async () => {
    const { repo, p, adv } = await setup();
    const before = await matchPendingAdvisories(repo, { fetch: mockFetch(osvRoute({}, {}), npm) });
    expect(before).toMatchObject({ matched: 1, reportsCreated: 0, pending: 1 });
    expect((await repo.listPendingAdvisoryMatches(10)).map((a) => a.id)).toEqual([adv.id]);
    expect(await repo.listAdvisoryMatches("u1")).toContain(adv.id); // 해당 표시는 바로

    const after = await matchPendingAdvisories(repo, { fetch: mockFetch(osvRoute({ "a@1.0.0": ["GHSA-new"] }, { "GHSA-new": vuln }), npm) });
    expect(after).toMatchObject({ reportsCreated: 1, pending: 0 });
    expect(await repo.listPendingAdvisoryMatches(10)).toEqual([]);
    expect((await repo.getCheckResults(p.id))[0]!.status).toBe("change_required");
  });

  test("재점검이 실패하면 대기에 남는다", async () => {
    const { repo } = await setup();
    const r = await matchPendingAdvisories(repo, { fetch: mockFetch(osvRoute({}, {}, { failBatch: true }), npm) });
    expect(r.pending).toBe(1);
  });

  test("해당 프로젝트가 없으면 바로 끝내고, 재시도 상한을 넘으면 포기한다", async () => {
    const repo = new MemoryRepo();
    const [none] = await repo.insertFeedItems([
      { title: "x", link: "https://x/1", source: "gh", publishedAt: null, type: "advisory", advisory: { advisoryId: "G1", cveIds: [], packages: ["zzz"], ranges: [] } },
    ]);
    expect((await matchPendingAdvisories(repo, { fetch: mockFetch() })).pending).toBe(0);
    expect(await repo.listPendingAdvisoryMatches(10)).toEqual([]);
    expect(none).toBeDefined();

    const { repo: r2, adv } = await setup();
    r2.pendingMatch.set(adv.id, { pending: true, attempts: MAX_MATCH_ATTEMPTS - 1 });
    const res = await matchPendingAdvisories(r2, { fetch: mockFetch(osvRoute({}, {}), npm) });
    expect(res.givenUp).toBe(1);
    expect(await r2.listPendingAdvisoryMatches(10)).toEqual([]);
  });
});
