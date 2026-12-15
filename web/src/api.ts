import { createClient, type Session } from "@supabase/supabase-js";

const API = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");
const SB_URL = import.meta.env.VITE_SUPABASE_URL;
const SB_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const supabase = SB_URL && SB_KEY ? createClient(SB_URL, SB_KEY) : null;

export interface Pkg {
  name: string;
  version: string;
}
export interface Vuln {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  score: number | null;
  scoreSource: "cvss_v3" | "severity_label" | "none";
  severityLabel: string | null;
  fixedVersions: string[];
  activelyExploited: boolean;
  url: string;
}
export interface PackageResult {
  name: string;
  version: string;
  state: "ok" | "vulnerable" | "failed" | "skipped";
  failureReasons: string[];
  vulns: Vuln[];
  activelyExploited: boolean;
  maxScore: number | null;
  deprecated: string | null;
  latest: string | null;
  recommended: string | null;
  recommendedKind: "fix_same_major" | "fix_major_change" | "same_major_latest" | "no_fix" | null;
  majorChange: boolean;
  noFixVulnIds: string[];
}
export interface FeedItem {
  id: number;
  type: "advisory" | "news";
  title: string;
  link: string;
  source: string;
  publishedAt: string | null;
  areas: string[];
  packages: string[];
  myProject: boolean;
}
export interface SourceInfo {
  id: string;
  name: string;
  type: string;
  official: boolean;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

let session: Session | null = null;
export const setSession = (s: Session | null) => (session = s);

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.access_token) headers.authorization = `Bearer ${session.access_token}`;
  const r = await fetch(`${API}${path}`, { ...init, headers: { ...headers, ...(init.headers as any) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, body.error ?? `요청 실패 (${r.status})`, body.code);
  return body as T;
}

export const api = {
  scanLockfile: (content: string) =>
    call<{ packages: Pkg[]; skipped: Pkg[]; results: PackageResult[] }>("/api/scan/lockfile", { method: "POST", body: JSON.stringify({ content }) }),
  scan: (packages: Pkg[]) => call<{ results: PackageResult[] }>("/api/scan", { method: "POST", body: JSON.stringify({ packages }) }),
  feed: (q: { type: "advisory" | "news" | null; areas: string[]; cursor?: string | null }) => {
    const p = new URLSearchParams({ limit: "50" });
    if (q.type) p.set("type", q.type);
    if (q.areas.length) p.set("areas", q.areas.join(","));
    if (q.cursor) p.set("cursor", q.cursor);
    return call<{ areas: { id: string; label: string }[]; types: { id: string; label: string }[]; items: FeedItem[]; nextCursor: string | null }>(
      `/api/feed?${p}`,
    );
  },
  sources: () => call<{ sources: SourceInfo[] }>("/api/sources"),
  projects: () => call<{ projects: { id: string; name: string; updatedAt: string }[] }>("/api/projects"),
  project: (id: string) =>
    call<{ project: { id: string; name: string }; checks: { packageName: string; installedVersion: string; status: string; result: PackageResult }[] }>(
      `/api/projects/${id}`,
    ),
  createProject: (name: string, content: string) => call<any>("/api/projects", { method: "POST", body: JSON.stringify({ name, content }) }),
  reupload: (id: string, content: string) => call<any>(`/api/projects/${id}/lockfile`, { method: "PUT", body: JSON.stringify({ content }) }),
  recheck: (id: string) => call<any>(`/api/projects/${id}/recheck`, { method: "POST" }),
  deleteProject: async (id: string) => {
    const headers: Record<string, string> = {};
    if (session?.access_token) headers.authorization = `Bearer ${session.access_token}`;
    const r = await fetch(`${API}/api/projects/${id}`, { method: "DELETE", headers });
    if (!r.ok) throw new ApiError(r.status, `삭제 실패 (${r.status})`);
  },
};

// 비회원 의존성 목록은 브라우저에만 저장한다
const KEY = "itnh.packages.v1";
export const localDeps = {
  load(): Pkg[] | null {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  },
  save(p: Pkg[]) {
    localStorage.setItem(KEY, JSON.stringify(p));
  },
  clear() {
    localStorage.removeItem(KEY);
  },
};
