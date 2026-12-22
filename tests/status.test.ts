import { describe, expect, test } from "bun:test";
import { runCollection } from "../src/collect";
import type { SourceConfig } from "../src/collectors";
import { MemoryRepo } from "../src/db/memoryRepo";
import { rangeMatches } from "../src/projects";
import type { ReportPolicy } from "../src/report/interfaces";
import { sendPendingReports } from "../src/report/reporter";
import { applyResults } from "../src/status";
import type { PackageResult } from "../src/types";
import { fakeVuln, json, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const res = (name: string, version: string, over: Partial<PackageResult> = {}): PackageResult => ({
  name, version, state: "ok", failureReasons: [], vulns: [], activelyExploited: false, maxScore: null, deprecated: null,
  latest: null, recommended: null, recommendedKind: null, majorChange: false, noFixVulnIds: [], ...over,
});
const vuln = { id: "V1", aliases: [], summary: "", details: "", score: 7, scoreSource: "cvss_v3" as const, severityLabel: null, vector: null, fixedVersions: ["1.0.1"], activelyExploited: false, url: "" };
const NOW = "2026-12-15T00:00:00.000Z";

describe("상태 전이 (T-22)", () => {
  test("(없음) → 변경 필요", () => {
    const { rows, transitions } = applyResults("p", [], [res("a", "1.0.0", { state: "vulnerable", vulns: [vuln], recommended: "1.0.1" })], { reupload: false, now: NOW });
    expect(rows[0]!.status).toBe("change_required");
    expect(rows[0]!.requiredVersion).toBe("1.0.1");
    expect(transitions).toHaveLength(1);
  });

  test("변경 필요 → 권장 이상으로 재업로드 → 해결됨. 재업로드 없이 취약점이 사라져도 해결됨 (Q-04)", () => {
    const prev = applyResults("p", [], [res("a", "1.0.0", { state: "vulnerable", vulns: [vuln], recommended: "1.0.1" })], { reupload: false, now: NOW }).rows;
    expect(applyResults("p", prev, [res("a", "1.0.1")], { reupload: true, now: NOW }).rows[0]!.status).toBe("resolved");
    expect(applyResults("p", prev, [res("a", "1.0.0")], { reupload: false, now: NOW }).rows[0]!.status).toBe("resolved");
    // 권장보다 낮은 버전으로 올렸고 취약점이 남아 있으면 변경 필요 유지, 새 전이 아님
    const still = applyResults("p", prev, [res("a", "1.0.0-x", { state: "vulnerable", vulns: [vuln], recommended: "1.0.1" })], { reupload: true, now: NOW });
    expect(still.rows[0]!.status).toBe("change_required");
    expect(still.transitions).toHaveLength(0);
  });

  test("해결됨 → 새 권고 해당 → 변경 필요", () => {
    const prev = [{ projectId: "p", packageName: "a", installedVersion: "1.0.1", status: "resolved" as const, requiredVersion: null, result: res("a", "1.0.1"), checkedAt: NOW }];
    const out = applyResults("p", prev, [res("a", "1.0.1", { state: "vulnerable", vulns: [vuln], recommended: "1.0.2" })], { reupload: false, now: NOW });
    expect(out.rows[0]!.status).toBe("change_required");
    expect(out.transitions[0]!.from).toBe("resolved");
  });

  test("확인 실패는 상태를 바꾸지 않는다", () => {
    const out = applyResults("p", [], [res("a", "1.0.0", { state: "failed", failureReasons: ["x"] })], { reupload: false, now: NOW });
    expect(out.rows[0]!.status).toBe("none");
    expect(out.transitions).toHaveLength(0);
  });

  test("GitHub 범위 형식", () => {
    expect(rangeMatches(">= 1.0.0, < 1.2.3", "1.1.0")).toBe(true);
    expect(rangeMatches(">= 1.0.0, < 1.2.3", "1.2.3")).toBe(false);
    expect(rangeMatches("<= 20.4.0", "20.4.0")).toBe(true);
    expect(rangeMatches("= 2.0.0", "2.0.0")).toBe(true);
  });
});

describe("새 권고 대조와 보고 (T-23, T-24)", () => {
  const SRC: SourceConfig[] = [
    { id: "gh", name: "GH", type: "advisory", official: true, kind: "github_advisory", url: "https://gh.example/advisories", intervalMinutes: 30 },
  ];
  const advisory = (id: string, pkg: string, range: string) => ({
    ghsa_id: id, cve_id: null, html_url: `https://github.com/advisories/${id}`, summary: `${pkg} issue`, published_at: "2026-12-14T00:00:00Z",
    withdrawn_at: null, identifiers: [], vulnerabilities: [{ package: { ecosystem: "npm", name: pkg }, vulnerable_version_range: range }],
  });

  async function setup() {
    const repo = new MemoryRepo();
    const p = await repo.createProject({ userId: "u1", name: "proj", notifyEmail: "dev@example.com" });
    await repo.replaceDependencies(p.id, [{ name: "a", version: "1.0.0" }, { name: "b", version: "1.0.0" }]);
    const fetch = mockFetch(
      (url) => (url.startsWith("https://gh.example") ? json([advisory("GHSA-new", "a", "< 1.0.1"), advisory("GHSA-other", "b", "< 0.5.0")]) : undefined),
      osvRoute({ "a@1.0.0": ["GHSA-new"] }, { "GHSA-new": fakeVuln("GHSA-new", "a", ["1.0.1"], { label: "HIGH" }) }),
      npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1"), b: npmDoc(["1.0.0"], "1.0.0") }),
    );
    return { repo, p, fetch };
  }

  test("해당 표시, 점검 재계산, 보고 기록 1건 (같은 내용은 다시 안 만듦)", async () => {
    const { repo, p, fetch } = await setup();
    const s = await runCollection({ repo, fetch, env: { GITHUB_API_TOKEN: "t" }, sources: SRC });
    expect(s.matching).toEqual({ matched: 1, reportsCreated: 1, recomputed: 1, pending: 0, givenUp: 0 });
    const mine = await repo.listAdvisoryMatches("u1");
    const advA = repo.feed.find((f) => f.advisory?.advisoryId === "GHSA-new")!;
    const advB = repo.feed.find((f) => f.advisory?.advisoryId === "GHSA-other")!;
    expect(mine.has(advA.id)).toBe(true);
    expect(mine.has(advB.id)).toBe(false); // b 1.0.0 은 범위 밖
    expect((await repo.getCheckResults(p.id)).find((r) => r.packageName === "a")!.status).toBe("change_required");
    expect(repo.reports).toHaveLength(1);
    expect(repo.reports[0]!.payload.vulnIds).toEqual(["GHSA-new"]);
    expect(s.reports).toEqual({ configured: false, sent: 0, failed: 0 }); // 보고 방식·메일 미정 → 보내지 않음
    expect(repo.reports[0]!.state).toBe("pending");
  });

  test("발송 실패 → 다음 수집 때 한 번 더 → 그 뒤로는 시도하지 않음. 성공한 것은 다시 보내지 않음", async () => {
    const { repo, p, fetch } = await setup();
    await runCollection({ repo, fetch, env: { GITHUB_API_TOKEN: "t" }, sources: SRC });
    const policy: ReportPolicy = {
      plan: (records) => records.map((r) => ({ recordIds: [r.id], message: { to: r.toEmail!, subject: "s", text: "t" } })),
    };
    let calls = 0;
    const failing = { send: async () => { calls++; throw new Error("smtp down"); } };
    await sendPendingReports(repo, failing, policy);
    expect(repo.reports[0]!.state).toBe("failed");
    await sendPendingReports(repo, failing, policy);
    await sendPendingReports(repo, failing, policy);
    expect(calls).toBe(2);
    expect(repo.reports[0]!.attempts).toBe(2);

    // 새 기록은 한 번 성공하면 다시 보내지 않는다
    const rec = await repo.createReport({ projectId: p.id, packageName: "z", dedupKey: "k2", toEmail: "a@b.c", payload: { projectName: "x", packageName: "z", version: "1", vulnIds: [], recommended: null } });
    expect(await repo.createReport({ ...rec!, dedupKey: "k2" })).toBeNull(); // 같은 내용은 기록되지 않음
    let ok = 0;
    const good = { send: async () => { ok++; } };
    await sendPendingReports(repo, good, policy);
    await sendPendingReports(repo, good, policy);
    expect(ok).toBe(1);
    expect(repo.reports.find((r) => r.dedupKey === "k2")!.state).toBe("sent");
  });
});
