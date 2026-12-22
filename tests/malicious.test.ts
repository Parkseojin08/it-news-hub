import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import { parseNpmDoc } from "../src/npmRegistry";
import { isMaliciousVuln } from "../src/osv";
import { hasAllParents, parentList } from "../src/placement";
import { recommend } from "../src/recommend";
import { scanPackages } from "../src/scan";
import { shutdown, type CollectLock } from "../src/shutdown";
import { sortResults } from "../src/sort";
import { fakeVuln, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const info = (versions: string[], dep: Record<string, string> = {}) => parseNpmDoc(npmDoc(versions, versions[versions.length - 1]!, dep));
/** OSV 의 악성 패키지 기록: 범위와 점수 없이 버전 목록만 있다 */
const mal = (id: string, pkg: string, versions: string[]) => ({ id, summary: `Malicious code in ${pkg}`, affected: [{ package: { name: pkg, ecosystem: "npm" }, versions }] });

describe("악성 패키지 (B-12)", () => {
  test("MAL- 기록, 별칭, CWE-506 을 악성으로 본다. 다른 취약점은 아니다", () => {
    expect(isMaliciousVuln(mal("MAL-2025-1", "a", ["1.0.0"]) as any)).toBe(true);
    expect(isMaliciousVuln({ ...fakeVuln("GHSA-x", "a", []), aliases: ["MAL-2025-1"] } as any)).toBe(true);
    expect(isMaliciousVuln({ ...fakeVuln("GHSA-x", "a", []), database_specific: { cwe_ids: ["CWE-506"] } } as any)).toBe(true);
    expect(isMaliciousVuln(fakeVuln("GHSA-x", "a", ["1.0.1"], { label: "CRITICAL" }) as any)).toBe(false);
  });

  const bad = (...versions: string[]) => ({ id: "MAL-1", fixedVersions: [], malicious: true, affects: (v: string) => versions.includes(v) });

  test("같은 메이저의 위 → 아래 → 다음 메이저 순으로 가장 가까운 안전한 버전", () => {
    expect(recommend("5.6.1", [bad("5.6.1")], info(["5.6.0", "5.6.1", "5.6.2", "6.0.0"])).recommended).toBe("5.6.2");
    expect(recommend("5.6.1", [bad("5.6.1")], info(["5.5.0", "5.6.0", "5.6.1", "6.0.0"])).recommended).toBe("5.6.0");
    const up = recommend("1.0.0", [bad("1.0.0")], info(["1.0.0", "2.0.0"]));
    expect([up.recommended, up.majorChange]).toEqual(["2.0.0", true]);
  });

  test("안전한 버전이 없으면 수정 버전 없음. 지원 중단 버전은 다른 것이 없을 때만", () => {
    expect(recommend("1.0.0", [bad("1.0.0", "1.0.1")], info(["1.0.0", "1.0.1"]))).toEqual({ recommended: null, recommendedKind: "no_fix", majorChange: false, noFixVulnIds: ["MAL-1"] });
    expect(recommend("1.0.0", [bad("1.0.0")], info(["0.9.0", "1.0.0", "1.0.1"], { "1.0.1": "do not use" })).recommended).toBe("0.9.0");
  });

  test("다른 취약점의 수정 버전이 악성이면 피하고, 악성이 아니면 그대로 쓴다", () => {
    const other = { id: "GHSA-1", fixedVersions: ["1.0.2"], affects: (v: string) => ["1.0.0", "1.0.1"].includes(v) };
    expect(recommend("1.0.0", [other, bad("1.0.0", "1.0.2")], info(["1.0.0", "1.0.2", "1.0.3"])).recommended).toBe("1.0.3");
    expect(recommend("1.0.0", [other, bad("1.0.0")], info(["1.0.0", "1.0.2", "1.0.3"])).recommended).toBe("1.0.2");
  });

  test("점검 결과: 점수가 없어도 맨 앞에 오고 권장 버전이 나온다", async () => {
    const f = mockFetch(
      osvRoute({ "chalk@5.6.1": ["MAL-2025-1"], "z@1.0.0": ["GHSA-z"] }, { "MAL-2025-1": mal("MAL-2025-1", "chalk", ["5.6.1"]), "GHSA-z": fakeVuln("GHSA-z", "z", ["1.0.1"], { label: "CRITICAL", aliases: ["CVE-2025-1"] }) }),
      npmRoute({ chalk: npmDoc(["5.6.0", "5.6.1", "5.6.2"], "5.6.2"), z: npmDoc(["1.0.0", "1.0.1"], "1.0.1") }),
    );
    const out = sortResults(await scanPackages([{ name: "z", version: "1.0.0" }, { name: "chalk", version: "5.6.1" }], { fetch: f, kevLookup: async () => new Set(["CVE-2025-1"]) }));
    expect(out.map((r) => [r.name, !!r.malicious, r.recommended])).toEqual([["chalk", true, "5.6.2"], ["z", false, "1.0.1"]]);
  });
});

describe("상위 패키지 목록 (B-02)", () => {
  test("5개를 넘어도 자르지 않고, 예전에 5개에서 잘린 기록과 구분한다", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    expect(parentList(names, true)).toEqual({ parents: names, parentsAll: true });
    expect(hasAllParents({ parents: names, parentsAll: true } as any)).toBe(true);
    expect(hasAllParents({ parents: names.slice(0, 5) } as any)).toBe(false);
    expect(hasAllParents({ parents: ["a"] } as any)).toBe(true);
  });
});

describe("종료 신호와 수집 임대 (B-07)", () => {
  const setup = async (held: boolean) => {
    const repo = new MemoryRepo();
    await repo.acquireLease("collect", 900);
    return { repo, lock: { held, closing: false } as CollectLock };
  };

  test("수집이 제때 끝나지 않으면 임대를 풀어 다음 수집이 바로 시작된다", async () => {
    const { repo, lock } = await setup(true);
    await shutdown(lock, repo, 30, 5);
    expect(await repo.acquireLease("collect", 60)).toBe(true);
  });

  test("다른 인스턴스가 잡은 임대는 풀지 않는다", async () => {
    const { repo, lock } = await setup(false);
    await shutdown(lock, repo, 30, 5);
    expect(await repo.acquireLease("collect", 60)).toBe(false);
  });

  test("임대를 얻는 중에 종료 신호가 와도 임대를 남기지 않는다", async () => {
    const repo = new MemoryRepo();
    const lock: CollectLock = { held: false, closing: false };
    const acquire = repo.acquireLease.bind(repo);
    repo.acquireLease = async (n, s) => {
      await new Promise((r) => setTimeout(r, 20));
      return acquire(n, s);
    };
    const app = createApp({ repo, fetch: mockFetch(), env: { COLLECT_TOKEN: "t" }, authenticate: null, collecting: lock });
    const running = app.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "t" } }));
    await new Promise((r) => setTimeout(r, 5));
    await shutdown(lock, repo, 5000, 5);
    await running;
    expect(lock.held).toBe(false);
    expect(await acquire("collect", 60)).toBe(true);
  });

  test("기다리는 동안 수집이 끝나면 바로 끝내고, 종료 중에는 새 수집을 받지 않는다", async () => {
    const { repo, lock } = await setup(true);
    setTimeout(() => (lock.held = false), 20);
    const t = Date.now();
    await shutdown(lock, repo, 5000, 5);
    expect(Date.now() - t).toBeLessThan(2000);
    await repo.releaseLease("collect");
    const app = createApp({ repo, fetch: mockFetch(), env: { COLLECT_TOKEN: "t" }, authenticate: null, collecting: lock });
    const res = (await (await app.fetch(new Request("http://x/api/collect", { method: "POST", headers: { "x-collect-token": "t" } }))).json()) as any;
    expect(res.skipped).toBeTruthy();
    expect(lock.held).toBe(false);
  });
});
