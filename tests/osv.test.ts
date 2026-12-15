import { describe, expect, test } from "bun:test";
import { fixedVersionsFor, osvGetVulns, osvQueryBatch, type OsvConfig } from "../src/osv";
import { parseNpmDoc } from "../src/npmRegistry";
import { summarizeVuln } from "../src/scan";
import { fixtureJson, json, mockFetch } from "./helpers";

const cfg: OsvConfig = { baseUrl: "https://api.osv.dev", batchSize: 1000, maxPages: 20, concurrency: 4, timeoutMs: 5000 };

describe("OSV 응답 파싱 (실제 응답 fixture)", () => {
  test("querybatch: 패키지별 취약점 ID, 빈 결과 {} 처리", async () => {
    const f = mockFetch(() => json(fixtureJson("osv-querybatch-npm.json")));
    const out = await osvQueryBatch(
      [
        { name: "lodash", version: "4.17.15" },
        { name: "minimist", version: "1.2.0" },
        { name: "react", version: "19.0.0" },
      ],
      f,
      cfg,
    );
    expect(out[0]).toEqual({
      ok: true,
      vulnIds: ["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm", "GHSA-p6mc-m468-83gw", "GHSA-r5fr-rjxr-66jc", "GHSA-xxjr-mmjv-4gpg"],
    });
    expect(out[1]).toEqual({ ok: true, vulnIds: ["GHSA-vh95-rmgr-6w4m", "GHSA-xvch-5gv4-984h"] });
    expect(out[2]).toEqual({ ok: true, vulnIds: [] });
  });

  test("vulns/{id}: 수정 버전, 별칭, CVSS v3 점수", () => {
    const rec = fixtureJson("osv-vuln-GHSA-35jh-r3h4-6jhm.json");
    expect(fixedVersionsFor(rec, "lodash")).toEqual(["4.17.21"]);
    expect(fixedVersionsFor(rec, "lodash.template")).toEqual([]); // last_affected 만 있음 → 수정 버전 없음
    const s = summarizeVuln(rec, "lodash", new Set());
    expect(s.aliases).toEqual(["CVE-2021-23337"]);
    expect(s.score).toBe(7.2); // CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H
    expect(s.scoreSource).toBe("cvss_v3");
    expect(s.summary).toBe("Command Injection in lodash"); // 영어 원문 그대로
    expect(s.activelyExploited).toBe(false);
    expect(summarizeVuln(rec, "lodash", new Set(["CVE-2021-23337"])).activelyExploited).toBe(true);
  });

  test("npm 축약 문서: latest, 버전 목록, deprecated", () => {
    const lodash = parseNpmDoc(fixtureJson("npm-lodash.json"));
    expect(lodash.latest).toBe("4.18.1");
    expect(lodash.versions).toContain("4.17.21");
    const req = parseNpmDoc(fixtureJson("npm-request.json"));
    expect(req.deprecated["2.88.2"]).toContain("request has been deprecated");
  });
});

describe("페이지 토큰 처리", () => {
  test("next_page_token 이 있으면 page_token 을 붙여 같은 쿼리만 다시 묻는다", async () => {
    const page1 = fixtureJson("osv-querybatch-page1.json"); // 1000개 + 토큰 (실제 응답)
    const page2 = fixtureJson("osv-querybatch-page2.json"); // 1000개 + 토큰 (실제 응답)
    const page3 = { results: [{ vulns: [{ id: "LAST-1", modified: "x" }] }] }; // 토큰 없음
    const token1 = page1.results[0].next_page_token;
    const token2 = page2.results[0].next_page_token;
    const f = mockFetch((url, init) => {
      if (!url.endsWith("/v1/querybatch")) return undefined;
      const qs = JSON.parse(String(init!.body)).queries;
      // 두 번째 패키지는 첫 페이지에서 끝난다
      if (!qs[0].page_token) return json({ results: [page1.results[0], { vulns: [{ id: "OTHER-1" }] }] });
      expect(qs.length).toBe(1);
      if (qs[0].page_token === token1) return json(page2);
      if (qs[0].page_token === token2) return json(page3);
      return json({}, 400);
    });
    const out = await osvQueryBatch(
      [
        { name: "big", version: "1.0.0" },
        { name: "small", version: "1.0.0" },
      ],
      f,
      cfg,
    );
    expect(f.calls.length).toBe(3);
    expect(out[0]!.ok).toBe(true);
    const ids = (out[0] as any).vulnIds as string[];
    expect(ids).toContain("LAST-1");
    expect(ids).toContain(page1.results[0].vulns[0].id);
    expect(ids).toContain(page2.results[0].vulns[0].id);
    expect(out[1]).toEqual({ ok: true, vulnIds: ["OTHER-1"] });
  });

  test("배치 크기를 넘으면 나눠 보낸다", async () => {
    const sizes: number[] = [];
    const f = mockFetch((url, init) => {
      const qs = JSON.parse(String(init!.body)).queries;
      sizes.push(qs.length);
      return json({ results: qs.map(() => ({})) });
    });
    const pkgs = Array.from({ length: 2500 }, (_, i) => ({ name: `p${i}`, version: "1.0.0" }));
    const out = await osvQueryBatch(pkgs, f, cfg);
    expect(sizes).toEqual([1000, 1000, 500]);
    expect(out.every((o) => o.ok)).toBe(true);
  });
});

describe("실패 처리", () => {
  test("querybatch 가 400(too many queries)이면 그 배치의 패키지는 확인 실패", async () => {
    const f = mockFetch(() => json(fixtureJson("osv-querybatch-too-many.json"), 400));
    const out = await osvQueryBatch([{ name: "a", version: "1.0.0" }], f, cfg);
    expect(out[0]!.ok).toBe(false);
  });

  test("네트워크 오류도 확인 실패", async () => {
    const f = mockFetch(() => {
      throw new Error("ECONNRESET");
    });
    const out = await osvQueryBatch([{ name: "a", version: "1.0.0" }], f, cfg);
    expect(out[0]).toEqual({ ok: false, error: expect.stringContaining("ECONNRESET") });
  });

  test("응답 개수가 쿼리 수와 다르면 확인 실패", async () => {
    const f = mockFetch(() => json({ results: [] }));
    const out = await osvQueryBatch([{ name: "a", version: "1.0.0" }], f, cfg);
    expect(out[0]!.ok).toBe(false);
  });

  test("vulns/{id} 404 는 그 ID 의 오류로 돌려준다", async () => {
    const f = mockFetch(() => json(fixtureJson("osv-vuln-notfound.json"), 404));
    const m = await osvGetVulns(["NOPE-0000"], f, cfg);
    expect("error" in (m.get("NOPE-0000") as any)).toBe(true);
  });
});
