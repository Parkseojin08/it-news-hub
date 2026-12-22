// 메일로 알리는 범위 (B-11): 새로 변경 필요, 이미 변경 필요인 패키지의 새 취약점, 나중에 KEV 에 오른 취약점
import { describe, expect, test } from "bun:test";
import { runCollection } from "../src/collect";
import type { SourceConfig } from "../src/collectors";
import type { ReportRecord } from "../src/db/repo";
import { MemoryRepo } from "../src/db/memoryRepo";
import { saveProjectLock } from "../src/projects";
import { ImmediateDigestPolicy } from "../src/report/policy";
import { applyResults } from "../src/status";
import type { PackageResult, VulnSummary } from "../src/types";
import { fakeVuln, json, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const v = (id: string, opts: { aliases?: string[]; kev?: boolean } = {}) => ({ id, aliases: opts.aliases ?? [], activelyExploited: !!opts.kev }) as unknown as VulnSummary;
const res = (version: string, vulns: VulnSummary[], state?: PackageResult["state"]) =>
  ({ name: "a", version, state: state ?? (vulns.length ? "vulnerable" : "ok"), failureReasons: [], vulns, activelyExploited: vulns.some((x) => x.activelyExploited), recommended: "9.0.0" }) as unknown as PackageResult;
const apply = (prev: ReturnType<typeof applyResults>["rows"], r: PackageResult, now = "t2") => applyResults("p", prev, [r], { reupload: true, now });
const short = (o: ReturnType<typeof applyResults>) => o.findings.map((f) => [f.reason, f.vulnIds]);

describe("직전 결과와 비교해 새로 생긴 것만", () => {
  const before = apply([], res("1.0.0", [v("GHSA-1", { aliases: ["CVE-1"] })]), "t1").rows;

  test("그대로면 없고, 새 취약점과 실제 공격 확인만 따로 나온다", () => {
    expect(short(apply(before, res("1.0.0", [v("GHSA-1", { aliases: ["CVE-1"] })])))).toEqual([]);
    expect(short(apply(before, res("1.0.0", [v("GHSA-1"), v("GHSA-2")])))).toEqual([["advisory", ["GHSA-2"]]]);
    expect(short(apply(before, res("1.0.0", [v("GHSA-1", { kev: true }), v("GHSA-2", { kev: true })])))).toEqual([["advisory", ["GHSA-2"]], ["kev", ["GHSA-1"]]]);
  });

  test("같은 취약점이 다른 번호로 바뀌어 와도 새것으로 보지 않는다", () => {
    expect(short(apply(before, res("1.0.0", [v("CVE-1")])))).toEqual([]);
    expect(short(apply(before, res("1.0.0", [v("GHSA-9", { aliases: ["CVE-1"] })])))).toEqual([]);
  });

  test("버전을 바꿨는데 여전히 취약하면 새로 생긴 취약점만", () => {
    expect(short(apply(before, res("1.1.0", [v("GHSA-1")])))).toEqual([]);
    expect(short(apply(before, res("1.1.0", [v("GHSA-1"), v("GHSA-3")])))).toEqual([["advisory", ["GHSA-3"]]]);
  });

  test("해결됐다가 다시 취약해지면 새로 변경 필요", () => {
    const fixed = apply(before, res("2.0.0", [])).rows;
    expect(fixed[0]!.status).toBe("resolved");
    expect(short(apply(fixed, res("2.0.0", [v("GHSA-1")])))).toEqual([["new", ["GHSA-1"]]]);
  });

  test("확인에 실패했다가 돌아와도 알던 것은 다시 알리지 않고, 새것은 놓치지 않는다", () => {
    const failed = apply(before, res("1.0.0", [], "failed"));
    expect(short(failed)).toEqual([]);
    const again = apply(failed.rows, res("1.0.0", [], "failed")).rows; // 두 번 이어 실패
    expect(short(apply(again, res("1.0.0", [v("GHSA-1", { aliases: ["CVE-1"] })])))).toEqual([]);
    const back = apply(again, res("1.0.0", [v("GHSA-1", { kev: true }), v("GHSA-2")]));
    expect(short(back)).toEqual([["advisory", ["GHSA-2"]], ["kev", ["GHSA-1"]]]);
    expect(back.rows[0]!.result.known).toBeUndefined();
    // 무엇을 알던 것인지 모르는 예전 기록은 가릴 수 없어 알리지 않는다
    const old = [{ ...before[0]!, result: res("1.0.0", [], "failed") }];
    expect(short(apply(old, res("1.0.0", [v("GHSA-1")])))).toEqual([]);
  });
});

describe("수집에서 보고 기록까지", () => {
  const SRC: SourceConfig[] = [
    { id: "gh", name: "GH", type: "advisory", official: true, kind: "github_advisory", url: "https://gh.example/advisories", intervalMinutes: 30 },
    { id: "kev", name: "KEV", type: "advisory", official: true, kind: "cisa_kev", url: "https://kev.example/kev.json", intervalMinutes: 30 },
  ];
  const kevEntry = (cveID: string) => ({ cveID, vendorProject: "v", product: "p", vulnerabilityName: "n", dateAdded: "2026-12-22", shortDescription: "d", requiredAction: "r", dueDate: "2027-01-01", knownRansomwareCampaignUse: "Unknown", notes: "" });

  test("이미 변경 필요인 패키지의 새 권고와, 나중에 KEV 에 오른 취약점을 알리고 되풀이하지 않는다", async () => {
    const repo = new MemoryRepo();
    const world = { advisories: [] as unknown[], osv: ["GHSA-1"], kev: ["CVE-0-0"] };
    const details = {
      "GHSA-1": fakeVuln("GHSA-1", "a", ["1.0.1"], { label: "HIGH", aliases: ["CVE-2026-1"] }),
      "GHSA-2": fakeVuln("GHSA-2", "a", ["1.0.2"], { label: "LOW", aliases: ["CVE-2026-2"] }),
    };
    const fetch = mockFetch(
      (url) => (url.startsWith("https://gh.example") ? json(world.advisories) : undefined),
      (url) => (url.startsWith("https://kev.example") ? json({ title: "KEV", catalogVersion: "1", dateReleased: "2026-12-22T00:00:00Z", count: world.kev.length, vulnerabilities: world.kev.map(kevEntry) }) : undefined),
      (url, init) => osvRoute({ "a@1.0.0": world.osv }, details)(url, init),
      npmRoute({ a: npmDoc(["1.0.0", "1.0.1", "1.0.2"], "1.0.2") }),
    );
    const p = await repo.createProject({ userId: "u1", name: "proj", notifyEmail: "dev@example.com" });
    await saveProjectLock(repo, p, [{ name: "a", version: "1.0.0" }], { fetch }, { reupload: false });
    const run = () => runCollection({ repo, fetch, env: { GITHUB_API_TOKEN: "t" }, sources: SRC, only: ["gh", "kev"], kevMinEntries: 1 });
    const seen = () => repo.reports.map((r) => [r.payload.reason, r.payload.vulnIds, !!r.payload.exploited]);

    await run();
    expect(seen()).toEqual([]); // 직접 올린 결과는 알리지 않고, 바뀐 것도 없다

    world.osv = ["GHSA-1", "GHSA-2"];
    world.advisories = [{
      ghsa_id: "GHSA-2", cve_id: "CVE-2026-2", html_url: "https://github.com/advisories/GHSA-2", summary: "a issue", published_at: "2026-12-22T00:00:00Z",
      withdrawn_at: null, identifiers: [], vulnerabilities: [{ package: { ecosystem: "npm", name: "a" }, vulnerable_version_range: "< 1.0.2" }],
    }];
    expect((await run()).matching).toMatchObject({ matched: 1, reportsCreated: 1, pending: 0 });
    expect(seen()).toEqual([["advisory", ["GHSA-2"], false]]);

    world.kev = ["CVE-0-0", "CVE-2026-1"];
    expect((await run()).exploited).toEqual({ flagged: 1, reportsCreated: 1 });
    await run();
    expect(seen()).toEqual([["advisory", ["GHSA-2"], false], ["kev", ["GHSA-1"], true]]);
    expect((await repo.getCheckResults(p.id))[0]!.result.activelyExploited).toBe(true);
  });
});

describe("메일 문구", () => {
  const rec = (id: number, project: string, pkg: string, extra: Partial<ReportRecord["payload"]> = {}): ReportRecord => ({
    id, projectId: project, packageName: pkg, dedupKey: `k${id}`, toEmail: "a@x.io", state: "pending", attempts: 0, lastError: null, createdAt: "2026-12-22T00:00:00.000Z", sentAt: null,
    payload: { projectName: project, packageName: pkg, version: "1.0.0", vulnIds: ["GHSA-x"], recommended: "1.0.1", ...extra },
  });

  test("급한 것부터 이유별로 묶고, 제목에 긴급 수를 넣는다", () => {
    const [b] = new ImmediateDigestPolicy("https://web.example").plan(
      [
        rec(1, "app", "lodash", { reason: "advisory", vulnIds: ["GHSA-2"] }),
        rec(2, "app", "chalk", { reason: "new", malicious: true }),
        rec(3, "app", "axios", { reason: "new", exploited: true }),
        rec(4, "app", "lodash", { reason: "kev", exploited: true }),
        rec(5, "web", "qs"), // 이유가 없는 예전 기록
      ],
      new Date("2026-12-22T01:00:00Z"),
    );
    expect(b!.message.subject).toBe("[IT News Hub] 긴급 3개 포함, 변경이 필요한 패키지 4개");
    expect(b!.message.text.split("\n").slice(0, 13)).toEqual([
      "저장한 프로젝트에서 아래 패키지를 확인해 주세요.",
      "",
      "■ app",
      "[실제 공격이 확인됐습니다]",
      "- lodash 1.0.0 → 권장 1.0.1 (GHSA-x)",
      "[새로 변경이 필요합니다]",
      "- axios 1.0.0 → 권장 1.0.1 (GHSA-x) [실제 공격 중]",
      "- chalk 1.0.0 → 권장 1.0.1 (GHSA-x) [악성 패키지]",
      "[이미 변경이 필요한 패키지에 새 취약점이 나왔습니다]",
      "- lodash 1.0.0 → 권장 1.0.1 (GHSA-2)",
      "",
      "■ web",
      "[새로 변경이 필요합니다]",
    ]);
  });
});
