import { normalizeLink } from "../feedParser";
import type { FeedItem, KevEntry, PackageRef } from "../types";
import { isAfter, sortAtOf, typeRank, type FeedCursor } from "./repo";
import type {
  GithubInstallationRow,
  Project,
  ProjectRepoInput,
  ReportRecord,
  ReportState,
  Repo,
  RepoSyncRecord,
  SourceStatus,
  StoredCheckResult,
  StoredFeedItem,
} from "./repo";

/** 테스트와 DATABASE_URL 없는 로컬 실행용 저장소. 동작은 PgRepo 와 같다. */
export class MemoryRepo implements Repo {
  feed: StoredFeedItem[] = [];
  kev = new Map<string, KevEntry>();
  sources = new Map<string, SourceStatus>();
  projects = new Map<string, Project>();
  deps = new Map<string, PackageRef[]>();
  results = new Map<string, StoredCheckResult>();
  matches = new Set<string>();
  /** 권고 id → 대조 대기 상태 */
  pendingMatch = new Map<number, { pending: boolean; attempts: number }>();
  reports: ReportRecord[] = [];
  /** user_id → 확인된 App 설치 */
  ghInstalls = new Map<string, GithubInstallationRow[]>();
  /** 쓰기 호출 기록 (비회원 데이터 미저장 테스트용) */
  writes: string[] = [];
  private seq = 1;

  private now() {
    return new Date().toISOString();
  }

  async insertFeedItems(items: FeedItem[]) {
    this.writes.push("insertFeedItems");
    const existing = new Map(this.feed.map((f) => [f.link, f]));
    const out: StoredFeedItem[] = [];
    for (const it of items) {
      const link = normalizeLink(it.link);
      const prev = existing.get(link);
      if (prev) {
        // 이미 있는 권고는 cwes·product 만 채운다 (PgRepo 와 같다)
        if (prev.advisory && it.advisory && prev.source === it.source) {
          if (it.advisory.cwes?.length) prev.advisory.cwes = it.advisory.cwes;
          if (it.advisory.product) prev.advisory.product = it.advisory.product;
        }
        continue;
      }
      const s: StoredFeedItem = { ...it, link, id: this.seq++, collectedAt: this.now() };
      existing.set(link, s);
      this.feed.push(s);
      if (s.type === "advisory" && (s.advisory?.packages.length ?? 0) > 0) this.pendingMatch.set(s.id, { pending: true, attempts: 0 });
      out.push(s);
    }
    return out;
  }
  async listFeedItems(q: { type?: "advisory" | "news"; limit: number; cursor?: FeedCursor }) {
    const key = (f: StoredFeedItem): FeedCursor => ({ at: sortAtOf(f), rank: typeRank(f.type), id: f.id });
    return this.feed
      .filter((f) => !q.type || f.type === q.type)
      .filter((f) => !q.cursor || isAfter(key(f), q.cursor))
      .sort((a, b) => (isAfter(key(a), key(b)) ? 1 : -1))
      .slice(0, q.limit);
  }

  async replaceKev(entries: KevEntry[]) {
    this.writes.push("replaceKev");
    this.kev = new Map(entries.map((e) => [e.cveId, e]));
  }
  async kevLookup(cveIds: string[]) {
    return new Set(cveIds.filter((c) => this.kev.has(c)));
  }

  leases = new Map<string, number>();
  async acquireLease(name: string, ttlSec: number) {
    const now = Date.now();
    const until = this.leases.get(name);
    if (until && until > now) return false;
    this.leases.set(name, now + ttlSec * 1000);
    return true;
  }
  async releaseLease(name: string) {
    this.leases.delete(name);
  }
  async getSourceStatuses() {
    return new Map(this.sources);
  }
  async recordSourceAttempt(sourceId: string, at: string, error: string | null) {
    this.writes.push("recordSourceAttempt");
    const prev = this.sources.get(sourceId);
    this.sources.set(sourceId, {
      sourceId,
      lastAttemptAt: at,
      lastSuccessAt: error ? (prev?.lastSuccessAt ?? null) : at,
      lastError: error,
    });
  }

  async createProject(p: { userId: string; name: string; notifyEmail: string | null }) {
    this.writes.push("createProject");
    const id = crypto.randomUUID();
    const proj: Project = { id, ...p, createdAt: this.now(), updatedAt: this.now(), repo: null };
    this.projects.set(id, proj);
    return proj;
  }
  async listProjects(userId: string) {
    return [...this.projects.values()].filter((p) => p.userId === userId);
  }
  async getProject(id: string) {
    const p = this.projects.get(id);
    return p ? { ...p, repo: p.repo ? { ...p.repo, files: p.repo.files.map((f) => ({ ...f })) } : null } : null;
  }
  async deleteProject(id: string) {
    this.writes.push("deleteProject");
    this.projects.delete(id);
    this.deps.delete(id);
    for (const [k, r] of this.results) if (r.projectId === id) this.results.delete(k);
    for (const m of [...this.matches]) if (m.endsWith(`|${id}`)) this.matches.delete(m);
    this.reports = this.reports.filter((r) => r.projectId !== id);
  }
  async updateProject(id: string, patch: { name?: string; notifyEmail?: string | null }) {
    this.writes.push("updateProject");
    const p = this.projects.get(id);
    if (!p) return null;
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.notifyEmail !== undefined) p.notifyEmail = patch.notifyEmail;
    p.updatedAt = this.now();
    return { ...p };
  }
  async replaceGithubInstallations(userId: string, list: GithubInstallationRow[]) {
    this.writes.push("replaceGithubInstallations");
    this.ghInstalls.set(userId, list.map((x) => ({ ...x })));
  }
  async listGithubInstallations(userId: string) {
    return [...(this.ghInstalls.get(userId) ?? [])].sort((a, b) => a.installationId - b.installationId);
  }
  async removeGithubInstallation(installationId: number, reason: string) {
    this.writes.push("removeGithubInstallation");
    for (const [u, list] of this.ghInstalls) this.ghInstalls.set(u, list.filter((x) => x.installationId !== installationId));
    for (const p of this.projects.values()) {
      if (p.repo?.installationId === installationId) p.repo = { ...p.repo, installationId: null, error: reason };
    }
  }
  async setProjectRepo(projectId: string, link: ProjectRepoInput | null) {
    this.writes.push("setProjectRepo");
    const p = this.projects.get(projectId);
    if (!p) return;
    // 0008 의 유일 인덱스(user_id, repo_id)와 같게
    if (link && [...this.projects.values()].some((o) => o.id !== p.id && o.userId === p.userId && o.repo?.repoId === link.repoId)) {
      throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    }
    p.repo = link
      ? {
          installationId: link.installationId,
          repoId: link.repoId,
          fullName: link.fullName,
          branch: link.branch,
          files: link.paths.map((path) => ({ path, format: null, sha: null, packages: null, error: null })),
          syncedAt: null,
          error: null,
        }
      : null;
  }
  async recordRepoSync(projectId: string, r: RepoSyncRecord) {
    this.writes.push("recordRepoSync");
    const p = this.projects.get(projectId);
    if (!p?.repo) return;
    p.repo = {
      ...p.repo,
      files: r.files ? r.files.map((f) => ({ ...f })) : p.repo.files,
      branch: r.branch ?? p.repo.branch,
      fullName: r.fullName ?? p.repo.fullName,
      syncedAt: r.at,
      error: r.error,
    };
  }
  async listLinkedProjects(q: { limit: number; installationId?: number; repoId?: number }) {
    return [...this.projects.values()]
      .filter((p) => p.repo && p.repo.installationId !== null)
      .filter((p) => (q.installationId === undefined || p.repo!.installationId === q.installationId) && (q.repoId === undefined || p.repo!.repoId === q.repoId))
      .sort((a, b) => (a.repo!.syncedAt ?? "") < (b.repo!.syncedAt ?? "") ? -1 : 1)
      .slice(0, q.limit)
      .map((p) => ({ ...p, repo: { ...p.repo!, files: p.repo!.files.map((f) => ({ ...f })) } }));
  }
  async replaceDependencies(projectId: string, deps: PackageRef[]) {
    this.writes.push("replaceDependencies");
    this.deps.set(projectId, deps.map((d) => ({ name: d.name, version: d.version }))); // PgRepo 처럼 이름·버전만
  }
  async getDependencies(projectId: string) {
    return this.deps.get(projectId) ?? [];
  }
  async findProjectsUsingPackages(names: string[]) {
    const set = new Set(names);
    const out: { projectId: string; name: string; version: string }[] = [];
    for (const [projectId, list] of this.deps) for (const d of list) if (set.has(d.name)) out.push({ projectId, ...d });
    return out;
  }

  async getCheckResults(projectId: string) {
    return [...this.results.values()].filter((r) => r.projectId === projectId);
  }
  async saveProjectState(projectId: string, state: { deps?: PackageRef[]; rows: StoredCheckResult[]; keepKeys?: string[] }) {
    this.writes.push("saveProjectState");
    if (state.deps) this.deps.set(projectId, state.deps.map((d) => ({ name: d.name, version: d.version })));
    for (const r of state.rows) this.results.set(`${r.projectId}|${r.packageName}|${r.installedVersion}`, r);
    if (state.keepKeys) {
      const keep = new Set(state.keepKeys);
      for (const [k, r] of this.results)
        if (r.projectId === projectId && !keep.has(`${r.packageName}@${r.installedVersion}`)) this.results.delete(k);
    }
  }
  async upsertCheckResult(r: StoredCheckResult) {
    this.writes.push("upsertCheckResult");
    this.results.set(`${r.projectId}|${r.packageName}|${r.installedVersion}`, r);
  }
  async deleteCheckResultsExcept(projectId: string, keys: string[]) {
    this.writes.push("deleteCheckResultsExcept");
    const keep = new Set(keys);
    for (const [k, r] of this.results)
      if (r.projectId === projectId && !keep.has(`${r.packageName}@${r.installedVersion}`)) this.results.delete(k);
  }

  async markAdvisoryMatch(feedItemId: number, projectId: string) {
    this.writes.push("markAdvisoryMatch");
    this.matches.add(`${feedItemId}|${projectId}`);
  }
  async listPendingAdvisoryMatches(limit: number) {
    return this.feed
      .filter((f) => this.pendingMatch.get(f.id)?.pending)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((f) => ({
        id: f.id,
        advisoryId: f.advisory?.advisoryId ?? null,
        packages: f.advisory?.packages ?? [],
        ranges: f.advisory?.ranges ?? [],
        attempts: this.pendingMatch.get(f.id)!.attempts,
      }));
  }
  async finishAdvisoryMatch(id: number, done: boolean) {
    this.writes.push("finishAdvisoryMatch");
    const cur = this.pendingMatch.get(id) ?? { pending: true, attempts: 0 };
    this.pendingMatch.set(id, { pending: !done, attempts: cur.attempts + 1 });
  }
  async listAdvisoryMatches(userId: string) {
    const mine = new Set((await this.listProjects(userId)).map((p) => p.id));
    const out = new Set<number>();
    for (const m of this.matches) {
      const [fid, pid] = m.split("|");
      if (mine.has(pid!)) out.add(Number(fid));
    }
    return out;
  }

  async listNewlyExploited() {
    return [...this.results.values()].filter(
      (r) => r.status === "change_required" && r.result.vulns.some((v) => !v.activelyExploited && [v.id, ...v.aliases].some((id) => this.kev.has(id))),
    );
  }
  async replaceResultIfSame(row: StoredCheckResult) {
    this.writes.push("replaceResultIfSame");
    const k = `${row.projectId}|${row.packageName}|${row.installedVersion}`;
    if (this.results.get(k)?.checkedAt !== row.checkedAt) return false;
    this.results.set(k, row);
    return true;
  }
  async createReport(r: Omit<ReportRecord, "id" | "state" | "attempts" | "lastError" | "createdAt" | "sentAt">) {
    this.writes.push("createReport");
    if (this.reports.some((x) => x.dedupKey === r.dedupKey)) return null;
    const rec: ReportRecord = { ...r, id: this.seq++, state: "pending", attempts: 0, lastError: null, createdAt: this.now(), sentAt: null };
    this.reports.push(rec);
    return rec;
  }
  async listUnsentReports(maxAttempts: number) {
    return this.reports.filter((r) => r.state !== "sent" && r.attempts < maxAttempts);
  }
  async markReport(id: number, state: ReportState, error: string | null, at: string) {
    this.writes.push("markReport");
    const r = this.reports.find((x) => x.id === id);
    if (!r) return;
    r.state = state;
    r.lastError = error;
    r.attempts += 1;
    if (state === "sent") r.sentAt = at;
  }
  async listReports(projectId: string, limit: number) {
    return this.reports
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.id - a.id)
      .slice(0, limit);
  }
}
