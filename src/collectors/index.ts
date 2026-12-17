import { isHttpUrl, parseFeed } from "../feedParser";
import { fetchWithTimeout, HttpError, mapLimit, type FetchLike } from "../http";
import type { FeedItem, KevEntry } from "../types";

export interface SourceConfig {
  id: string;
  name: string;
  type: "advisory" | "news";
  official: boolean;
  kind: "github_advisory" | "hacker_news" | "feed" | "cisa_kev";
  url?: string;
  urlEnv?: string;
  path?: string;
  intervalMinutes: number;
}

export interface CollectorContext {
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  hackerNewsTopN: number;
  timeoutMs?: number;
}


export interface CollectorOutput {
  items: FeedItem[];
  kev?: KevEntry[];
}

const UA = "it-news-hub-collector";

export function resolveSourceUrl(src: SourceConfig, env: Record<string, string | undefined>): string {
  if (src.urlEnv) {
    const base = env[src.urlEnv];
    if (!base) throw new Error(`${src.urlEnv} 환경 변수가 없습니다`);
    return base.replace(/\/+$/, "") + (src.path ?? "");
  }
  if (!src.url) throw new Error("출처 주소가 없습니다");
  return src.url;
}

async function getJson(ctx: CollectorContext, url: string, headers: Record<string, string> = {}) {
  const r = await fetchWithTimeout(ctx.fetch, url, { headers: { "user-agent": UA, ...headers }, timeoutMs: ctx.timeoutMs ?? 30000 });
  if (!r.ok) throw new HttpError(r.status, url);
  return r.json();
}
async function getText(ctx: CollectorContext, url: string) {
  const r = await fetchWithTimeout(ctx.fetch, url, { headers: { "user-agent": UA }, redirect: "follow", timeoutMs: ctx.timeoutMs ?? 30000 });
  if (!r.ok) throw new HttpError(r.status, url);
  return r.text();
}

export function mapGithubAdvisories(list: any[], sourceId: string): CollectorOutput["items"] {
  if (!Array.isArray(list)) throw new Error("GitHub Advisory 응답이 배열이 아닙니다");
  return list
    .filter((a) => a && !a.withdrawn_at && typeof a.html_url === "string" && typeof a.summary === "string")
    .map((a) => {
      const cves = new Set<string>();
      if (typeof a.cve_id === "string") cves.add(a.cve_id);
      for (const id of a.identifiers ?? []) if (id?.type === "CVE" && typeof id.value === "string") cves.add(id.value);
      const vulns = (a.vulnerabilities ?? []).filter((v: any) => v?.package?.ecosystem === "npm" && v.package.name);
      return {
        title: a.summary,
        link: a.html_url,
        source: sourceId,
        publishedAt: a.published_at ?? null,
        type: "advisory" as const,
        advisory: {
          advisoryId: a.ghsa_id ?? null,
          cveIds: [...cves].sort(),
          packages: [...new Set<string>(vulns.map((v: any) => v.package.name))].sort(),
          ranges: vulns
            .filter((v: any) => typeof v.vulnerable_version_range === "string")
            .map((v: any) => ({ packageName: v.package.name, vulnerableRange: v.vulnerable_version_range })),
        },
      };
    });
}

export function mapKev(json: any, sourceId: string): CollectorOutput {
  if (!json || !Array.isArray(json.vulnerabilities)) throw new Error("KEV 응답 형식이 예상과 다릅니다");
  const kev: KevEntry[] = json.vulnerabilities
    .filter((v: any) => typeof v?.cveID === "string")
    .map((v: any) => ({
      cveId: v.cveID,
      vendorProject: String(v.vendorProject ?? ""),
      product: String(v.product ?? ""),
      vulnerabilityName: String(v.vulnerabilityName ?? ""),
      dateAdded: String(v.dateAdded ?? ""),
    }));
  const items = kev.map((k) => ({
    title: `${k.cveId}: ${k.vulnerabilityName}`,
    // KEV 항목에는 개별 링크가 없다. CVE 상세는 NVD 를 가리킨다 (docs/issues.md)
    link: `https://nvd.nist.gov/vuln/detail/${k.cveId}`,
    source: sourceId,
    publishedAt: k.dateAdded ? new Date(`${k.dateAdded}T00:00:00Z`).toISOString() : null,
    type: "advisory" as const,
    advisory: { advisoryId: k.cveId, cveIds: [k.cveId], packages: [] },
  }));
  return { items, kev };
}

export function mapHnItem(it: any, sourceId: string): FeedItem | null {
  if (!it || it.deleted || it.dead || it.type !== "story" || typeof it.title !== "string") return null;
  return {
    title: it.title,
    link: typeof it.url === "string" && it.url ? it.url : `https://news.ycombinator.com/item?id=${it.id}`,
    source: sourceId,
    publishedAt: typeof it.time === "number" ? new Date(it.time * 1000).toISOString() : null,
    type: "news",
  };
}

export async function runCollector(src: SourceConfig, ctx: CollectorContext): Promise<CollectorOutput> {
  const out = await collect(src, ctx);
  return { ...out, items: out.items.filter((it) => isHttpUrl(it.link)) };
}

async function collect(src: SourceConfig, ctx: CollectorContext): Promise<CollectorOutput> {
  const url = resolveSourceUrl(src, ctx.env);
  switch (src.kind) {
    case "github_advisory": {
      const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
      if (ctx.env.GITHUB_API_TOKEN) headers.authorization = `Bearer ${ctx.env.GITHUB_API_TOKEN}`;
      return { items: mapGithubAdvisories(await getJson(ctx, url, headers), src.id) };
    }
    case "cisa_kev":
      return mapKev(await getJson(ctx, url), src.id);
    case "hacker_news": {
      const ids = (await getJson(ctx, `${url}/topstories.json`)) as number[];
      if (!Array.isArray(ids)) throw new Error("Hacker News topstories 응답 형식이 예상과 다릅니다");
      const top = ids.slice(0, ctx.hackerNewsTopN);
      const items = await mapLimit(top, 8, async (id) => {
        try {
          return mapHnItem(await getJson(ctx, `${url}/item/${id}.json`), src.id);
        } catch {
          return null; // 개별 항목 실패는 건너뛴다. 다음 수집에서 다시 시도된다.
        }
      });
      return { items: items.filter((x): x is FeedItem => x !== null) };
    }
    case "feed": {
      const entries = parseFeed(await getText(ctx, url));
      return { items: entries.map((e) => ({ ...e, source: src.id, type: src.type })) };
    }
  }
}
