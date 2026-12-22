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
  /** 제목이 버전 번호뿐일 때("2.1.354") 앞에 붙이는 이름 */
  versionTitlePrefix?: string;
}

export interface CollectorContext {
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  hackerNewsTopN: number;
  /** KEV 사본 교체 하한 (기본 KEV_MIN_ENTRIES) */
  kevMinEntries?: number;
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

/** 출처가 준 CWE 번호만 순서대로 남긴다 */
function cweIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((x): x is string => typeof x === "string" && /^CWE-\d+$/.test(x)))];
}

/** KEV 의 제조사와 제품을 한 이름으로. 제품 이름이 제조사로 시작하면 겹쳐 쓰지 않는다 (Acronis + Acronis Backup) */
export function kevProduct(vendor: string, product: string): string | null {
  const v = vendor.trim();
  const p = product.trim();
  if (!v || !p) return v || p || null;
  const rest = p.slice(v.length);
  const starts = p.toLowerCase().startsWith(v.toLowerCase()) && !/^[a-z0-9]/i.test(rest);
  return starts ? p : `${v} ${p}`;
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
          cwes: cweIds((Array.isArray(a.cwes) ? a.cwes : []).map((w: any) => w?.cwe_id)),
        },
      };
    });
}

export const GITHUB_MAX_PAGES = 3;

/** RFC 8288 Link 헤더에서 rel="next" 주소 */
export function nextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
    if (m) return m[1]!;
  }
  return null;
}

/** KEV 사본 교체 하한. 2026-12 기준 1,800건이 넘는다 */
export const KEV_MIN_ENTRIES = 100;

export function mapKev(json: any, sourceId: string): CollectorOutput {
  if (!json || !Array.isArray(json.vulnerabilities)) throw new Error("KEV 응답 형식이 예상과 다릅니다");
  const valid = json.vulnerabilities.filter((v: any) => typeof v?.cveID === "string");
  const cwes = new Map<string, string[]>(valid.map((v: any) => [v.cveID, cweIds(v.cwes)]));
  const kev: KevEntry[] = valid.map((v: any) => ({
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
    advisory: {
      advisoryId: k.cveId,
      cveIds: [k.cveId],
      packages: [],
      cwes: cwes.get(k.cveId) ?? [],
      product: kevProduct(k.vendorProject, k.product),
    },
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
      // 수집이 한동안 멈췄다 재개돼도 빠지지 않게 Link 헤더의 다음 페이지를 따라간다 (최대 3페이지 = 300건)
      const items: FeedItem[] = [];
      let next: string | null = url;
      for (let page = 0; page < GITHUB_MAX_PAGES && next; page++) {
        const r = await fetchWithTimeout(ctx.fetch, next, { headers: { "user-agent": UA, ...headers }, timeoutMs: ctx.timeoutMs ?? 30000 });
        if (!r.ok) throw new HttpError(r.status, next);
        items.push(...mapGithubAdvisories(await r.json(), src.id));
        next = nextLink(r.headers.get("link"));
      }
      return { items };
    }
    case "cisa_kev": {
      const out = mapKev(await getJson(ctx, url), src.id);
      // 형식은 맞아도 비정상적으로 적으면 사본을 바꾸지 않는다 (빈 배열로 "실제 공격 중" 표시가 사라지는 것 방지)
      const min = ctx.kevMinEntries ?? KEV_MIN_ENTRIES;
      if ((out.kev?.length ?? 0) < min) throw new Error(`KEV 항목이 비정상적으로 적습니다 (${out.kev?.length ?? 0}건)`);
      return out;
    }
    case "hacker_news": {
      const ids = (await getJson(ctx, `${url}/topstories.json`)) as number[];
      if (!Array.isArray(ids)) throw new Error("Hacker News topstories 응답 형식이 예상과 다릅니다");
      const top = ids.slice(0, ctx.hackerNewsTopN);
      let failed = 0;
      const items = await mapLimit(top, 8, async (id) => {
        try {
          return mapHnItem(await getJson(ctx, `${url}/item/${id}.json`), src.id);
        } catch {
          failed++;
          return null; // 개별 항목 실패는 건너뛴다. 다음 수집에서 다시 시도된다.
        }
      });
      const ok = items.filter((x): x is FeedItem => x !== null);
      // 항목 조회가 전부 실패하면 출처를 실패로 기록한다 (0건 성공으로 숨기지 않는다)
      if (top.length > 0 && ok.length === 0 && failed === top.length) throw new Error("Hacker News 항목 조회가 모두 실패했습니다");
      return { items: ok };
    }
    case "feed": {
      const entries = parseFeed(await getText(ctx, url));
      return { items: entries.map((e) => ({ ...e, source: src.id, type: src.type })) };
    }
  }
}
