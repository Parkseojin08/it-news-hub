import { createClient, type Session } from "@supabase/supabase-js";
import { friendlyError, packBody, parsePkgList } from "./lib";
import type { FeedItem, GithubRepo, GithubStatus, PackageFolder, PackageResult, Pkg, ProjectSaveResponse, ProjectSummary, ReportList, SourceInfo } from "./types";
export type { FeedItem, PackageResult, Pkg, ReportList, SourceInfo, Vuln } from "./types";

const API = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");
const SB_URL = import.meta.env.VITE_SUPABASE_URL;
const SB_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const supabase = SB_URL && SB_KEY ? createClient(SB_URL, SB_KEY) : null;

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

let session: Session | null = null;
export const setSession = (s: Session | null) => (session = s);

/** 패키지가 많은 점검은 1분 가까이 걸릴 수 있어 넉넉히 기다린다 */
const TIMEOUT_MS = 90_000;

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (typeof body === "string") {
    headers.set("content-type", "application/json");
    const packed = await packBody(body);
    if (!packed) throw new ApiError(413, friendlyError("http", 413));
    body = packed.body;
    if (packed.gzip) headers.set("content-encoding", "gzip");
  }
  if (session?.access_token) headers.set("authorization", `Bearer ${session.access_token}`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let r: Response;
  try {
    r = await fetch(`${API}${path}`, { ...init, body, headers, signal: ctl.signal });
  } catch (e) {
    const timeout = (e as Error).name === "AbortError";
    throw new ApiError(0, friendlyError(timeout ? "timeout" : "network"), timeout ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
  if (r.status === 204) return undefined as T;
  const out = (await r.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!r.ok) throw new ApiError(r.status, friendlyError("http", r.status, out.error), out.code);
  return out as T;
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
  projects: () => call<{ projects: ProjectSummary[] }>("/api/projects"),
  project: (id: string) =>
    call<{ project: ProjectSummary; checks: { packageName: string; installedVersion: string; status: string; result: PackageResult }[] }>(
      `/api/projects/${id}`,
    ),
  createProject: (name: string, content: string) =>
    call<ProjectSaveResponse>("/api/projects", { method: "POST", body: JSON.stringify({ name, content }) }),
  reupload: (id: string, content: string) =>
    call<ProjectSaveResponse>(`/api/projects/${id}/lockfile`, { method: "PUT", body: JSON.stringify({ content }) }),
  recheck: (id: string) => call<ProjectSaveResponse>(`/api/projects/${id}/recheck`, { method: "POST" }),
  deleteProject: (id: string) => call<void>(`/api/projects/${id}`, { method: "DELETE" }),
  updateProject: (id: string, patch: { name?: string; notify?: boolean }) =>
    call<{ project: ProjectSummary }>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  testMail: (id: string) => call<{ to: string }>(`/api/projects/${id}/test-mail`, { method: "POST" }),
  reports: (id: string) => call<ReportList>(`/api/projects/${id}/reports`),
  // GitHub 레포 연결
  github: () => call<GithubStatus>("/api/github"),
  githubLink: (code: string) => call<GithubStatus>("/api/github/link", { method: "POST", body: JSON.stringify({ code }) }),
  githubRepos: () => call<{ repos: GithubRepo[]; failed: string[] }>("/api/github/repos"),
  githubLockfiles: (installationId: number, repoId: number) =>
    call<{ repo: GithubRepo; folders: PackageFolder[]; truncated: boolean }>(`/api/github/lockfiles?installationId=${installationId}&repoId=${repoId}`),
  createFromRepo: (body: { installationId: number; repoId: number; paths: string[]; name?: string }) =>
    call<ProjectSaveResponse>("/api/projects/from-repo", { method: "POST", body: JSON.stringify(body) }),
  syncProject: (id: string) =>
    call<{ project: ProjectSummary; outcome: "updated" | "unchanged" | "busy" | "error"; error: string | null }>(`/api/projects/${id}/sync`, { method: "POST" }),
  updateRepoFiles: (id: string, paths: string[]) =>
    call<{ project: ProjectSummary; outcome: "updated" | "unchanged" | "busy" | "error"; error: string | null }>(`/api/projects/${id}/repo`, {
      method: "PUT",
      body: JSON.stringify({ paths }),
    }),
  unlinkRepo: (id: string) => call<{ project: ProjectSummary }>(`/api/projects/${id}/repo`, { method: "DELETE" }),
};

// 비회원 의존성 목록은 브라우저에만 저장한다
const KEY = "itnh.packages.v1";
export const localDeps = {
  load(): Pkg[] | null {
    try {
      return parsePkgList(JSON.parse(localStorage.getItem(KEY) ?? "null"));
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
