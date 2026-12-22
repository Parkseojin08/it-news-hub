import { fetchWithTimeout, HttpError, mapLimit, type FetchLike } from "./http";

export interface NpmPackageInfo {
  latest: string | null;
  versions: string[];
  deprecated: Record<string, string>; // 버전 -> deprecated 메시지
  engines?: Record<string, string>; // 버전 -> engines.node 범위
}

export interface NpmConfig {
  baseUrl: string;
  concurrency: number;
  timeoutMs: number;
}

export const defaultNpmConfig: NpmConfig = {
  baseUrl: process.env.NPM_REGISTRY_URL ?? "https://registry.npmjs.org",
  concurrency: 8,
  timeoutMs: 20000,
};

function encodeName(name: string): string {
  // 스코프 패키지: @scope/name -> @scope%2fname
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

export function parseNpmDoc(doc: any): NpmPackageInfo {
  const versions = doc && typeof doc.versions === "object" ? Object.keys(doc.versions) : [];
  const deprecated: Record<string, string> = {};
  const engines: Record<string, string> = {};
  for (const v of versions) {
    const d = doc.versions[v]?.deprecated;
    if (typeof d === "string" && d.length > 0) deprecated[v] = d;
    const node = doc.versions[v]?.engines?.node; // 옛 패키지는 engines 가 배열이거나 없다
    if (typeof node === "string" && node.trim()) engines[v] = node.trim();
  }
  const latest = typeof doc?.["dist-tags"]?.latest === "string" ? doc["dist-tags"].latest : null;
  return { latest, versions, deprecated, engines };
}

export async function fetchNpmInfos(
  names: string[],
  fetchFn: FetchLike,
  cfg: NpmConfig = defaultNpmConfig,
): Promise<Map<string, NpmPackageInfo | { error: string }>> {
  const uniq = [...new Set(names)].sort();
  const res = await mapLimit(uniq, cfg.concurrency, async (name) => {
    try {
      // 축약 문서(install-v1)에도 dist-tags, versions, versions[v].deprecated·engines 가 들어 있다 (실제 응답으로 확인)
      const r = await fetchWithTimeout(fetchFn, `${cfg.baseUrl}/${encodeName(name)}`, {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        timeoutMs: cfg.timeoutMs,
      });
      if (!r.ok) throw new HttpError(r.status, name);
      return parseNpmDoc(await r.json());
    } catch (e) {
      return { error: `npm 레지스트리 조회 실패 (${name}): ${(e as Error).message}` };
    }
  });
  return new Map(uniq.map((n, i) => [n, res[i]!]));
}
