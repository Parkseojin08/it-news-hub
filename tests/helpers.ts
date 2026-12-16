import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../src/http";

export const FIX = join(import.meta.dir, "fixtures");
export const fixtureText = (name: string) => readFileSync(join(FIX, name), "utf8");
export const fixtureJson = <T = any>(name: string): T => JSON.parse(fixtureText(name));

export type Route = (url: string, init?: RequestInit) => Response | Promise<Response | undefined> | undefined;

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const text = (body: string, status = 200) => new Response(body, { status });

/** 라우트 함수를 차례로 시도하는 가짜 fetch. 호출 기록을 남긴다. 외부 네트워크를 쓰지 않는다. */
export function mockFetch(...routes: Route[]): FetchLike & { calls: { url: string; body?: string }[] } {
  const calls: { url: string; body?: string }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    for (const r of routes) {
      const res = await r(url, init);
      if (res) return res;
    }
    throw new Error(`mockFetch: 처리하지 않은 요청 ${url}`);
  }) as FetchLike & { calls: { url: string; body?: string }[] };
  f.calls = calls;
  return f;
}

/** querybatch 요청 본문의 쿼리별로 결과를 만들어 주는 OSV 라우트 */
export function osvRoute(
  vulnsByPkg: Record<string, string[]>,
  details: Record<string, any>,
  opts: { failBatch?: boolean } = {},
): Route {
  return (url, init) => {
    if (url.endsWith("/v1/querybatch")) {
      if (opts.failBatch) return json({ code: 13, message: "internal" }, 500);
      const body = JSON.parse(String(init?.body));
      return json({
        results: body.queries.map((q: any) => {
          const ids = vulnsByPkg[`${q.package.name}@${q.version}`] ?? [];
          return ids.length ? { vulns: ids.map((id) => ({ id, modified: "2026-01-01T00:00:00Z" })) } : {};
        }),
      });
    }
    const m = /\/v1\/vulns\/(.+)$/.exec(url);
    if (m) {
      const d = details[decodeURIComponent(m[1]!)];
      return d ? json(d) : json({ code: 5, message: "Vulnerability not found" }, 404);
    }
    return undefined;
  };
}

/** npm 레지스트리 라우트. docs 의 키는 패키지 이름 */
export function npmRoute(docs: Record<string, any>, failing: string[] = []): Route {
  return (url) => {
    const m = /registry\.npmjs\.org\/(.+)$/.exec(url);
    if (!m) return undefined;
    const name = decodeURIComponent(m[1]!);
    if (failing.includes(name)) return json({ error: "boom" }, 503);
    return docs[name] ? json(docs[name]) : json({ error: "Not found" }, 404);
  };
}

/** 테스트용 가짜 OSV 취약점 기록 */
export function fakeVuln(id: string, pkg: string, fixed: string[], opts: { vector?: string; label?: string; aliases?: string[]; v4?: string } = {}) {
  return {
    id,
    summary: `summary of ${id}`,
    details: `English details of ${id}`,
    aliases: opts.aliases ?? [],
    severity: [
      ...(opts.vector ? [{ type: "CVSS_V3", score: opts.vector }] : []),
      ...(opts.v4 ? [{ type: "CVSS_V4", score: opts.v4 }] : []),
    ],
    affected: [
      {
        package: { name: pkg, ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, ...fixed.map((f) => ({ fixed: f }))] }],
      },
    ],
    database_specific: opts.label ? { severity: opts.label } : {},
  };
}

export function npmDoc(versions: string[], latest: string, deprecated: Record<string, string> = {}) {
  return {
    name: "x",
    "dist-tags": { latest },
    versions: Object.fromEntries(versions.map((v) => [v, deprecated[v] ? { version: v, deprecated: deprecated[v] } : { version: v }])),
  };
}
