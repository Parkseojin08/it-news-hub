import type { Project, Repo } from "./db/repo";
import { GitHubError, githubErrorMessage, type GitHubApp } from "./github";
import type { FetchLike } from "./http";
import { parseLockfile } from "./lockfile";
import { saveProjectLock } from "./projects";

export interface RepoSyncDeps {
  repo: Repo;
  github: GitHubApp;
  fetch: FetchLike;
}

export type SyncOutcome =
  | { kind: "updated"; out: Awaited<ReturnType<typeof saveProjectLock>>; skipped: { name: string; version: string }[] }
  | { kind: "unchanged" }
  | { kind: "busy" }
  | { kind: "error"; error: string };

/** 같은 프로젝트를 웹훅·수집·수동 요청이 동시에 다시 점검하지 않게 (인스턴스 안) */
const syncing = new Set<string>();

/**
 * 연결된 레포에서 lock 파일을 읽어 다시 점검한다.
 * blob sha 가 지난번과 같으면 내용을 받지 않고 끝낸다 (force 면 다시 점검).
 * 결과(sha·시각·오류)를 프로젝트에 기록한다. 오류는 화면에 보일 문장만 남긴다.
 */
export async function syncProjectRepo(deps: RepoSyncDeps, project: Project, opts: { force: boolean; now?: () => string }): Promise<SyncOutcome> {
  const now = opts.now ?? (() => new Date().toISOString());
  const link = project.repo;
  if (!link) return { kind: "error", error: "연결된 레포가 없습니다" };
  if (link.installationId === null) return { kind: "error", error: link.error ?? "GitHub App 설치가 해제되어 동기화를 멈췄습니다" };
  if (syncing.has(project.id)) return { kind: "busy" };
  syncing.add(project.id);
  try {
    const meta = await deps.github.lockSha(link.installationId, link.repoId, link.path, link.branch);
    if (!opts.force && meta.sha === link.sha) {
      await deps.repo.recordRepoSync(project.id, { at: now(), error: null });
      return { kind: "unchanged" };
    }
    const text = await deps.github.lockText(link.installationId, link.repoId, link.path, link.branch, meta.size);
    const parsed = parseLockfile(text);
    if (!parsed.ok) {
      await deps.repo.recordRepoSync(project.id, { sha: meta.sha, at: now(), error: parsed.message });
      return { kind: "error", error: parsed.message };
    }
    const out = await saveProjectLock(deps.repo, project, parsed.packages, { fetch: deps.fetch }, { reupload: true });
    await deps.repo.recordRepoSync(project.id, { sha: meta.sha, at: now(), error: null });
    return { kind: "updated", out, skipped: parsed.skipped };
  } catch (e) {
    const fromGithub = e instanceof GitHubError || (e as { url?: string })?.url !== undefined || /시간 초과|abort/i.test((e as Error)?.message ?? "");
    const error = fromGithub ? githubErrorMessage(e) : "다시 점검하지 못했습니다. 잠시 뒤 다시 시도합니다";
    if (!fromGithub) console.error(`[repo-sync] ${project.id}:`, e);
    await deps.repo.recordRepoSync(project.id, { at: now(), error }).catch(() => {});
    return { kind: "error", error };
  } finally {
    syncing.delete(project.id);
  }
}

/** 수집 때마다: 오래 확인하지 않은 연결 프로젝트부터 limit 개 (웹훅을 놓쳐도 여기서 따라잡는다) */
export async function syncLinkedRepos(deps: RepoSyncDeps, limit = 30): Promise<{ checked: number; updated: number; failed: number }> {
  const projects = await deps.repo.listLinkedProjects({ limit });
  const sum = { checked: 0, updated: 0, failed: 0 };
  for (const p of projects) {
    const r = await syncProjectRepo(deps, p, { force: false });
    sum.checked++;
    if (r.kind === "updated") sum.updated++;
    if (r.kind === "error") sum.failed++;
  }
  return sum;
}

/** push 웹훅이 이 프로젝트의 lock 파일을 바꿨을 수 있는지 */
export function pushTouches(project: Project, payload: { ref?: string; commits?: { added?: string[]; modified?: string[]; removed?: string[] }[] }): boolean {
  const link = project.repo;
  if (!link || payload.ref !== `refs/heads/${link.branch}`) return false;
  const commits = payload.commits ?? [];
  // 웹훅은 커밋을 최대 20개만 싣는다. 많거나 없으면(강제 push 등) 확인해 본다 (sha 가 같으면 내용은 받지 않는다)
  if (commits.length === 0 || commits.length >= 20) return true;
  return commits.some((c) => [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])].includes(link.path));
}
