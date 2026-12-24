import type { LockFileState, Project, Repo } from "./db/repo";
import { GitHubError, githubErrorMessage, MAX_LOCK_BYTES, type GitHubApp } from "./github";
import type { FetchLike } from "./http";
import { MAX_PACKAGES, parseLockfile } from "./lockfile";
import { saveProjectLock } from "./projects";
import type { PackageRef } from "./types";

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

const isGithubFailure = (e: unknown) =>
  e instanceof GitHubError || (e as { url?: string })?.url !== undefined || /시간 초과|abort/i.test((e as Error)?.message ?? "");

/**
 * 여러 lock 파일의 패키지를 하나로 합친다. 같은 이름·버전은 한 번만 점검하고, 들어 있는 파일(sources)과
 * 파일별 위치(viaBySource)를 함께 남긴다. 고치는 명령어는 파일 폴더 기준으로 만들기 때문이다.
 */
export function mergeLockPackages(perFile: { path: string; packages: PackageRef[] }[]): PackageRef[] {
  const out = new Map<string, PackageRef>();
  for (const f of perFile) {
    for (const p of f.packages) {
      const key = `${p.name}@${p.version}`;
      const cur = out.get(key) ?? { name: p.name, version: p.version, sources: [], viaBySource: {} };
      if (!cur.sources!.includes(f.path)) cur.sources!.push(f.path);
      if (p.via) cur.viaBySource![f.path] = p.via;
      out.set(key, cur);
    }
  }
  return [...out.values()].map((p) => (Object.keys(p.viaBySource!).length ? p : { name: p.name, version: p.version, sources: p.sources }));
}

/** lock 파일과 같은 폴더의 package.json 경로 */
const manifestPath = (lockPath: string) => `${lockPath.slice(0, lockPath.lastIndexOf("/") + 1)}package.json`;

/**
 * 연결된 레포의 lock 파일들을 다시 읽어 점검한다.
 * 먼저 레포 정보를 읽어 지금의 기본 브랜치·이름을 따른다 (바뀌었으면 연결에도 기록한다).
 * 트리 조회 한 번으로 모든 파일의 blob sha 를 비교한다. 하나도 바뀌지 않았으면 내용을 받지 않는다 (force 면 다시 점검).
 * 레포가 커서 목록이 잘렸으면 목록에 없는 lock 파일과 package.json 은 경로로 직접 조회한다.
 * 하나라도 바뀌면 묶인 파일을 모두 다시 읽어 합친 뒤 점검한다 (내용은 저장하지 않으므로).
 * report 면(push, 예약 수집) 새로 생긴 문제를 보고 기록으로 남긴다. 회원이 화면에서 부른 동기화는 남기지 않는다.
 * 파일별 상태(형식·sha·패키지 수·오류)와 전체 오류를 프로젝트에 기록한다. 오류는 화면에 보일 문장만 남긴다.
 */
export async function syncProjectRepo(deps: RepoSyncDeps, project: Project, opts: { force: boolean; report?: boolean; now?: () => string }): Promise<SyncOutcome> {
  const now = opts.now ?? (() => new Date().toISOString());
  const link = project.repo;
  if (!link) return { kind: "error", error: "연결된 레포가 없습니다" };
  if (link.installationId === null) return { kind: "error", error: link.error ?? "GitHub App 설치가 해제되어 동기화를 멈췄습니다" };
  if (link.files.length === 0) return { kind: "error", error: "묶인 lock 파일이 없습니다" };
  if (syncing.has(project.id)) return { kind: "busy" };
  syncing.add(project.id);
  /** 연결할 때와 달라진 기본 브랜치·레포 이름 */
  const moved: { branch?: string; fullName?: string } = {};
  try {
    const { installationId, repoId } = link;
    const info = await deps.github.getRepo(installationId, repoId);
    const branch = info.defaultBranch;
    if (branch !== link.branch) moved.branch = branch;
    if (info.fullName !== link.fullName) moved.fullName = info.fullName;

    const tree = await deps.github.treeBlobs(installationId, repoId, branch);
    /** package.json 경로 → 있는지. 직접 조회도 실패했으면 null (없다고 하지 않는다) */
    const manifests = new Map<string, boolean | null>();
    if (tree.truncated) {
      // 잘린 목록에 없다고 지워진 것은 아니다. lock 파일 조회가 실패하면 이번 동기화 전체를 오류로 두고 지난 결과를 지킨다
      await Promise.all(
        link.files
          .filter((f) => !tree.blobs.has(f.path))
          .map(async (f) => {
            const found = await deps.github.fileInfo(installationId, repoId, f.path, branch);
            if (found) tree.blobs.set(f.path, found);
          }),
      );
      await Promise.all(
        [...new Set(link.files.map((f) => manifestPath(f.path)))]
          .filter((path) => !tree.blobs.has(path))
          .map(async (path) => {
            manifests.set(path, await deps.github.fileInfo(installationId, repoId, path, branch).then((x) => x !== null, () => null));
          }),
      );
    }
    const changed = opts.force || link.files.some((f) => tree.blobs.get(f.path)?.sha !== f.sha || f.error !== null);
    /** lock 과 같은 폴더의 package.json 유무 */
    const withManifest = (f: LockFileState): LockFileState => {
      const path = manifestPath(f.path);
      return { ...f, manifest: tree.blobs.has(path) ? true : manifests.has(path) ? manifests.get(path)! : false };
    };
    if (!changed) {
      // lock 은 그대로여도 package.json 이 생기거나 없어졌으면(또는 이 칸이 없던 예전 기록이면) 상태만 고친다
      const files = link.files.map(withManifest);
      const same = files.every((f, i) => f.manifest === link.files[i]!.manifest);
      await deps.repo.recordRepoSync(project.id, { at: now(), error: null, ...moved, ...(same ? {} : { files }) });
      return { kind: "unchanged" };
    }

    const states: LockFileState[] = [];
    const perFile: { path: string; packages: PackageRef[] }[] = [];
    const skipped: PackageRef[] = [];
    for (const f of link.files) {
      const blob = tree.blobs.get(f.path);
      if (!blob) {
        states.push({ path: f.path, format: f.format, sha: null, packages: null, error: "기본 브랜치에서 이 파일을 찾지 못했습니다 (옮겨졌거나 지워짐)" });
        continue;
      }
      if (blob.size > MAX_LOCK_BYTES) {
        states.push({ path: f.path, format: f.format, sha: blob.sha, packages: null, error: "lock 파일이 너무 큽니다 (15MB 이하)" });
        continue;
      }
      try {
        const parsed = parseLockfile(await deps.github.lockText(installationId, repoId, f.path, branch, blob.size));
        if (!parsed.ok) {
          states.push({ path: f.path, format: null, sha: blob.sha, packages: null, error: parsed.message });
          continue;
        }
        perFile.push({ path: f.path, packages: parsed.packages });
        skipped.push(...parsed.skipped);
        states.push({ path: f.path, format: parsed.format, sha: blob.sha, packages: parsed.packages.length, error: null });
      } catch (e) {
        if (!isGithubFailure(e)) throw e;
        states.push({ path: f.path, format: f.format, sha: null, packages: null, error: githubErrorMessage(e) });
      }
    }

    if (perFile.length === 0) {
      // 하나도 읽지 못하면 이전 점검 결과를 그대로 둔다 (빈 목록으로 덮어 "해결됨" 으로 바꾸지 않는다)
      const error = states.find((s) => s.error)?.error ?? "lock 파일을 읽지 못했습니다";
      await deps.repo.recordRepoSync(project.id, { at: now(), error, ...moved, files: states.map(withManifest) });
      return { kind: "error", error };
    }
    // 이번에 읽지 못한 파일은 지난번 결과를 이어받는다 (일시적인 GitHub 오류로 그 파일의 패키지가 사라지지 않게)
    const failedPaths = states.filter((s) => s.error).map((s) => s.path);
    if (failedPaths.length) {
      const prev = await deps.repo.getCheckResults(project.id);
      for (const path of failedPaths) {
        const packages = prev
          .filter((r) => r.result.sources?.includes(path))
          .map((r) => ({ name: r.packageName, version: r.installedVersion, ...(r.result.viaBySource?.[path] ? { via: r.result.viaBySource[path] } : {}) }));
        if (packages.length) perFile.push({ path, packages });
      }
    }
    const merged = mergeLockPackages(perFile);
    if (merged.length > MAX_PACKAGES) {
      // 파일마다는 상한 안이어도 합치면 넘을 수 있다. 지난 결과를 그대로 두고, sha 를 비워 다음 동기화 때 다시 확인한다
      const error = `묶은 lock 파일의 패키지를 합치면 너무 많습니다 (${merged.length}개). 한 프로젝트에 ${MAX_PACKAGES}개까지 점검합니다. 묶을 파일을 줄여 주세요`;
      await deps.repo.recordRepoSync(project.id, { at: now(), error, ...moved, files: states.map((s) => withManifest({ ...s, sha: null })) });
      return { kind: "error", error };
    }
    const out = await saveProjectLock(deps.repo, project, merged, { fetch: deps.fetch }, { reupload: true, report: opts.report });
    const failed = states.filter((s) => s.error).length;
    await deps.repo.recordRepoSync(project.id, {
      at: now(),
      error: failed ? `lock 파일 ${failed}개를 읽지 못했습니다` : null,
      ...moved,
      files: states.map(withManifest),
    });
    return { kind: "updated", out, skipped };
  } catch (e) {
    const error = isGithubFailure(e) ? githubErrorMessage(e) : "다시 점검하지 못했습니다. 잠시 뒤 다시 시도합니다";
    if (!isGithubFailure(e)) console.error(`[repo-sync] ${project.id}:`, e);
    await deps.repo.recordRepoSync(project.id, { at: now(), error, ...moved }).catch(() => {});
    return { kind: "error", error };
  } finally {
    syncing.delete(project.id);
  }
}

/**
 * 수집 때마다: 오래 확인하지 않은 연결 프로젝트부터 limit 개 (웹훅을 놓쳐도 여기서 따라잡는다).
 * 남은 시간(leftMs)이 없으면 거기서 멈춘다. 나머지는 다음 수집 때 먼저 확인된다.
 */
export async function syncLinkedRepos(deps: RepoSyncDeps, limit = 30, leftMs: () => number = () => Infinity): Promise<{ checked: number; updated: number; failed: number }> {
  const projects = await deps.repo.listLinkedProjects({ limit });
  const sum = { checked: 0, updated: 0, failed: 0 };
  for (const p of projects) {
    if (leftMs() <= 0) break;
    const r = await syncProjectRepo(deps, p, { force: false, report: true });
    sum.checked++;
    if (r.kind === "updated") sum.updated++;
    if (r.kind === "error") sum.failed++;
  }
  return sum;
}

/** push 웹훅이 이 프로젝트의 lock 파일을 바꿨을 수 있는지. 기본 브랜치는 웹훅이 알려 준 값을 먼저 쓴다 (연결 뒤 바뀌었을 수 있다) */
export function pushTouches(
  project: Project,
  payload: { ref?: string; repository?: { default_branch?: string }; commits?: { added?: string[]; modified?: string[]; removed?: string[] }[] },
): boolean {
  const link = project.repo;
  if (!link || payload.ref !== `refs/heads/${payload.repository?.default_branch ?? link.branch}`) return false;
  const commits = payload.commits ?? [];
  // 웹훅은 커밋을 최대 20개만 싣는다. 많거나 없으면(강제 push 등) 확인해 본다 (sha 가 같으면 내용은 받지 않는다)
  if (commits.length === 0 || commits.length >= 20) return true;
  const paths = new Set(link.files.map((f) => f.path));
  return commits.some((c) => [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])].some((p) => paths.has(p)));
}
