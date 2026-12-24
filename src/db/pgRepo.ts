import postgres from "postgres";
import { normalizeLink } from "../feedParser";
import type { FeedItem, KevEntry, PackageRef } from "../types";
import { isAfter, sortAtOf, typeRank, type FeedCursor } from "./repo";
import type { GithubInstallationRow, LockFileState, Project, ProjectRepoInput, ProjectRepoLink, ReportRecord, ReportState, Repo, RepoSyncRecord, SourceStatus, StoredCheckResult, StoredFeedItem } from "./repo";

/**
 * text[] 의 형식 번호. sql.array 에 주지 않으면 드라이버가 접속 뒤에 읽어 온 형식 표로 짐작하는데,
 * 새 접속의 첫 조회에는 그 표가 아직 없어 "requires array on right side" 로 실패한다 (서버가 깨어난 뒤 첫 점검)
 */
const TEXT_ARRAY = 1009;

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

export interface PgOptions {
  /** 동시에 여는 연결 수 (기본 5) */
  max?: number;
  /** 쓰지 않는 연결을 닫기까지 (기본: 닫지 않음) */
  idleTimeoutSec?: number;
  /** 접속을 기다리는 시간 (기본 30초) */
  connectTimeoutSec?: number;
}

/** PostgreSQL(Supabase) 저장소. 스키마는 migrations/0001_init.sql */
export class PgRepo implements Repo {
  private sql: postgres.Sql;
  constructor(databaseUrl: string, opts: PgOptions = {}) {
    // Supabase 연결 풀러(transaction 모드)에서는 prepared statement 를 쓰지 않는다
    this.sql = postgres(databaseUrl, {
      prepare: false,
      max: opts.max ?? 5,
      ...(opts.idleTimeoutSec ? { idle_timeout: opts.idleTimeoutSec } : {}),
      ...(opts.connectTimeoutSec ? { connect_timeout: opts.connectTimeoutSec } : {}),
    });
  }

  /** 테스트와 종료 시 연결을 닫는다 */
  async close() {
    await this.sql.end({ timeout: 5 });
  }

  /**
   * 500건씩 한 번의 쿼리로 넣는다 (jsonb_to_recordset). 한 건씩 넣으면 첫 수집(KEV 1,800여 건 등)이
   * 수 분 걸려 수집 호출이 시간 초과로 끊겼다 (2026-12-16 실제 배포에서 확인).
   * 같은 링크는 입력 안에서 먼저 하나로 줄이고, DB 에 이미 있으면 새로 넣지 않는다.
   * 이미 있는 권고는 cwes·product 만 채운다 (0007 이전에 저장된 것, 출처가 나중에 붙인 것).
   * 돌려주는 것은 새로 넣은 항목뿐이다.
   */
  async insertFeedItems(items: FeedItem[]): Promise<StoredFeedItem[]> {
    const byLink = new Map<string, FeedItem>();
    for (const it of items) {
      const link = normalizeLink(it.link);
      if (!byLink.has(link)) byLink.set(link, { ...it, link });
    }
    const adv = [...byLink.values()].filter((i) => i.type === "advisory");
    const news = [...byLink.values()].filter((i) => i.type === "news");
    const out: StoredFeedItem[] = [];
    const CHUNK = 500;

    for (let i = 0; i < adv.length; i += CHUNK) {
      const chunk = adv.slice(i, i + CHUNK);
      const payload = chunk.map((it) => ({
        source_id: it.source,
        title: it.title,
        link: it.link,
        published_at: it.publishedAt,
        advisory_id: it.advisory?.advisoryId ?? null,
        cve_ids: it.advisory?.cveIds ?? [],
        packages: it.advisory?.packages ?? [],
        vulnerable_ranges: it.advisory?.ranges ?? [],
        match_pending: (it.advisory?.packages.length ?? 0) > 0,
        cwes: it.advisory?.cwes ?? [],
        product: it.advisory?.product ?? null,
      }));
      const rows = await this.sql`
        insert into advisories (source_id, title, link, published_at, advisory_id, cve_ids, packages, vulnerable_ranges, match_pending, cwes, product)
        select x.source_id, x.title, x.link, x.published_at, x.advisory_id,
               coalesce(array(select jsonb_array_elements_text(x.cve_ids)), '{}'),
               coalesce(array(select jsonb_array_elements_text(x.packages)), '{}'),
               coalesce(x.vulnerable_ranges, '[]'::jsonb),
               coalesce(x.match_pending, false),
               coalesce(array(select jsonb_array_elements_text(x.cwes)), '{}'),
               x.product
        from jsonb_to_recordset(${this.sql.json(payload as any)}::jsonb)
          as x(source_id text, title text, link text, published_at timestamptz, advisory_id text, cve_ids jsonb, packages jsonb,
               vulnerable_ranges jsonb, match_pending boolean, cwes jsonb, product text)
        on conflict (link) do update set
          cwes = case when cardinality(excluded.cwes) > 0 then excluded.cwes else advisories.cwes end,
          product = coalesce(excluded.product, advisories.product)
        where advisories.source_id = excluded.source_id
          and ((cardinality(excluded.cwes) > 0 and excluded.cwes is distinct from advisories.cwes)
            or (excluded.product is not null and excluded.product is distinct from advisories.product))
        returning id, link, collected_at, (xmax = 0) as inserted`;
      const map = new Map(chunk.map((c) => [c.link, c]));
      for (const r of rows as any[]) {
        if (r.inserted) out.push({ ...map.get(r.link)!, id: Number(r.id), collectedAt: iso(r.collected_at)! });
      }
    }

    for (let i = 0; i < news.length; i += CHUNK) {
      const chunk = news.slice(i, i + CHUNK);
      const payload = chunk.map((it) => ({ source_id: it.source, title: it.title, link: it.link, published_at: it.publishedAt }));
      const rows = await this.sql`
        insert into news_items (source_id, title, link, published_at)
        select x.source_id, x.title, x.link, x.published_at
        from jsonb_to_recordset(${this.sql.json(payload as any)}::jsonb)
          as x(source_id text, title text, link text, published_at timestamptz)
        on conflict (link) do nothing
        returning id, link, collected_at`;
      const map = new Map(chunk.map((c) => [c.link, c]));
      for (const r of rows as any[]) out.push({ ...map.get(r.link)!, id: Number(r.id), collectedAt: iso(r.collected_at)! });
    }
    return out;
  }

  async listFeedItems(q: { type?: "advisory" | "news"; limit: number; cursor?: FeedCursor }): Promise<StoredFeedItem[]> {
    // 정렬 키는 밀리초로 자른 coalesce(published_at, collected_at). JS Date 와 같은 정밀도로 비교하기 위함
    const cond = (rank: number) => {
      const c = q.cursor;
      if (!c) return this.sql`true`;
      const at = this.sql`date_trunc('milliseconds', coalesce(published_at, collected_at))`;
      if (rank < c.rank) return this.sql`${at} <= ${c.at}::timestamptz`;
      if (rank > c.rank) return this.sql`${at} < ${c.at}::timestamptz`;
      return this.sql`(${at} < ${c.at}::timestamptz or (${at} = ${c.at}::timestamptz and id < ${c.id}))`;
    };
    const order = this.sql`order by date_trunc('milliseconds', coalesce(published_at, collected_at)) desc, id desc limit ${q.limit}`;
    const adv = q.type === "news" ? [] : await this.sql`select * from advisories where ${cond(1)} ${order}`;
    const news = q.type === "advisory" ? [] : await this.sql`select * from news_items where ${cond(0)} ${order}`;
    const mapped: StoredFeedItem[] = [
      ...adv.map((r: any) => ({
        id: Number(r.id),
        title: r.title,
        link: r.link,
        source: r.source_id,
        publishedAt: iso(r.published_at),
        collectedAt: iso(r.collected_at)!,
        type: "advisory" as const,
        advisory: { advisoryId: r.advisory_id, cveIds: r.cve_ids ?? [], packages: r.packages ?? [], cwes: r.cwes ?? [], product: r.product ?? null },
      })),
      ...news.map((r: any) => ({
        id: Number(r.id),
        title: r.title,
        link: r.link,
        source: r.source_id,
        publishedAt: iso(r.published_at),
        collectedAt: iso(r.collected_at)!,
        type: "news" as const,
      })),
    ];
    const key = (f: StoredFeedItem): FeedCursor => ({ at: sortAtOf(f), rank: typeRank(f.type), id: f.id });
    return mapped.sort((a, b) => (isAfter(key(a), key(b)) ? 1 : -1)).slice(0, q.limit);
  }

  async replaceKev(entries: KevEntry[]) {
    await this.sql.begin(async (tx) => {
      await tx`delete from kev_entries`;
      for (let i = 0; i < entries.length; i += 500) {
        const chunk = entries.slice(i, i + 500).map((e) => ({
          cve_id: e.cveId,
          vendor_project: e.vendorProject,
          product: e.product,
          vulnerability_name: e.vulnerabilityName,
          date_added: e.dateAdded,
        }));
        await tx`insert into kev_entries ${tx(chunk)} on conflict (cve_id) do nothing`;
      }
    });
  }
  async kevLookup(cveIds: string[]) {
    if (cveIds.length === 0) return new Set<string>();
    const rows = await this.sql`select cve_id from kev_entries where cve_id = any(${this.sql.array(cveIds, TEXT_ARRAY)})`;
    return new Set(rows.map((r: any) => r.cve_id as string));
  }

  // 임대는 source_status 의 "__lease:<이름>" 행으로 둔다 (last_attempt_at = 잡은 시각). 공개 출처 목록에는 나오지 않는다
  async acquireLease(name: string, ttlSec: number) {
    const rows = await this.sql`
      insert into source_status (source_id, last_attempt_at) values (${"__lease:" + name}, now())
      on conflict (source_id) do update set last_attempt_at = now()
      where source_status.last_attempt_at is null or source_status.last_attempt_at < now() - make_interval(secs => ${ttlSec})
      returning source_id`;
    return rows.length > 0;
  }
  async releaseLease(name: string) {
    await this.sql`update source_status set last_attempt_at = null where source_id = ${"__lease:" + name}`;
  }
  async getSourceStatuses() {
    const rows = await this.sql`select * from source_status`;
    return new Map<string, SourceStatus>(
      rows.map((r: any) => [
        r.source_id,
        { sourceId: r.source_id, lastAttemptAt: iso(r.last_attempt_at), lastSuccessAt: iso(r.last_success_at), lastError: r.last_error },
      ]),
    );
  }
  async recordSourceAttempt(sourceId: string, at: string, error: string | null) {
    await this.sql`
      insert into source_status (source_id, last_attempt_at, last_success_at, last_error)
      values (${sourceId}, ${at}, ${error ? null : at}, ${error})
      on conflict (source_id) do update set
        last_attempt_at = excluded.last_attempt_at,
        last_success_at = coalesce(excluded.last_success_at, source_status.last_success_at),
        last_error = excluded.last_error`;
  }

  private mapProject(r: any): Project {
    const repo: ProjectRepoLink | null =
      r.repo_id == null
        ? null
        : {
            installationId: r.repo_installation_id == null ? null : Number(r.repo_installation_id),
            repoId: Number(r.repo_id),
            fullName: r.repo_full_name,
            branch: r.repo_branch,
            files: Array.isArray(r.lock_files) ? (r.lock_files as LockFileState[]) : [],
            syncedAt: iso(r.synced_at),
            error: r.sync_error ?? null,
          };
    return { id: r.id, userId: r.user_id, name: r.name, notifyEmail: r.notify_email, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, repo };
  }
  async replaceGithubInstallations(userId: string, list: GithubInstallationRow[]) {
    await this.sql.begin(async (tx) => {
      await tx`delete from github_installations where user_id = ${userId}`;
      for (const x of list) {
        await tx`insert into github_installations (installation_id, user_id, account_login, account_type)
          values (${x.installationId}, ${userId}, ${x.accountLogin}, ${x.accountType}) on conflict do nothing`;
      }
    });
  }
  async listGithubInstallations(userId: string) {
    const rows = await this.sql`select * from github_installations where user_id = ${userId} order by installation_id`;
    return rows.map((r) => ({ installationId: Number(r.installation_id), accountLogin: r.account_login, accountType: r.account_type }));
  }
  async removeGithubInstallation(installationId: number, reason: string) {
    await this.sql.begin(async (tx) => {
      await tx`delete from github_installations where installation_id = ${installationId}`;
      await tx`update projects set repo_installation_id = null, sync_error = ${reason} where repo_installation_id = ${installationId}`;
    });
  }
  async setProjectRepo(projectId: string, link: ProjectRepoInput | null) {
    if (!link) {
      await this.sql`update projects set repo_installation_id = null, repo_id = null, repo_full_name = null, repo_branch = null,
        lock_path = null, lock_sha = null, lock_files = '[]'::jsonb, synced_at = null, sync_error = null, updated_at = now() where id = ${projectId}`;
      return;
    }
    const files: LockFileState[] = link.paths.map((path) => ({ path, format: null, sha: null, packages: null, error: null }));
    await this.sql`update projects set repo_installation_id = ${link.installationId}, repo_id = ${link.repoId}, repo_full_name = ${link.fullName},
      repo_branch = ${link.branch}, lock_path = null, lock_sha = null, lock_files = ${this.sql.json(files as any)}, synced_at = null, sync_error = null,
      updated_at = now() where id = ${projectId}`;
  }
  async recordRepoSync(projectId: string, r: RepoSyncRecord) {
    const files = r.files ? this.sql.json(r.files as any) : null;
    await this.sql`update projects set lock_files = coalesce(${files}::jsonb, lock_files), synced_at = ${r.at}, sync_error = ${r.error},
      repo_branch = coalesce(${r.branch ?? null}::text, repo_branch), repo_full_name = coalesce(${r.fullName ?? null}::text, repo_full_name)
      where id = ${projectId} and repo_id is not null`;
  }
  async listLinkedProjects(q: { limit: number; installationId?: number; repoId?: number }) {
    const inst = q.installationId ?? null;
    const rid = q.repoId ?? null;
    const rows = await this.sql`select * from projects
      where repo_id is not null and repo_installation_id is not null
        and (${inst}::bigint is null or repo_installation_id = ${inst})
        and (${rid}::bigint is null or repo_id = ${rid})
      order by synced_at asc nulls first, id
      limit ${q.limit}`;
    return rows.map((r) => this.mapProject(r));
  }
  async createProject(p: { userId: string; name: string; notifyEmail: string | null }) {
    const [r] = await this.sql`insert into projects (user_id, name, notify_email) values (${p.userId}, ${p.name}, ${p.notifyEmail}) returning *`;
    return this.mapProject(r);
  }
  async listProjects(userId: string) {
    const rows = await this.sql`select * from projects where user_id = ${userId} order by created_at`;
    return rows.map((r) => this.mapProject(r));
  }
  async getProject(id: string) {
    const rows = await this.sql`select * from projects where id = ${id}`;
    return rows[0] ? this.mapProject(rows[0]) : null;
  }
  async deleteProject(id: string) {
    // dependencies, check_results, advisory_matches, report_log 는 on delete cascade
    await this.sql`delete from projects where id = ${id}`;
  }
  async updateProject(id: string, patch: { name?: string; notifyEmail?: string | null }) {
    const setName = patch.name !== undefined;
    const setMail = patch.notifyEmail !== undefined;
    const rows = await this.sql`
      update projects set
        name = case when ${setName} then ${patch.name ?? null} else name end,
        notify_email = case when ${setMail} then ${patch.notifyEmail ?? null} else notify_email end,
        updated_at = now()
      where id = ${id} returning *`;
    return rows[0] ? this.mapProject(rows[0]) : null;
  }
  async replaceDependencies(projectId: string, deps: PackageRef[]) {
    await this.sql.begin(async (tx) => {
      await tx`delete from dependencies where project_id = ${projectId}`;
      for (let i = 0; i < deps.length; i += 1000) {
        const chunk = deps.slice(i, i + 1000).map((d) => ({ project_id: projectId, name: d.name, version: d.version }));
        await tx`insert into dependencies ${tx(chunk)} on conflict do nothing`;
      }
      await tx`update projects set updated_at = now() where id = ${projectId}`;
    });
  }
  async getDependencies(projectId: string) {
    const rows = await this.sql`select name, version from dependencies where project_id = ${projectId} order by name, version`;
    return rows.map((r: any) => ({ name: r.name, version: r.version }));
  }
  async findProjectsUsingPackages(names: string[]) {
    if (names.length === 0) return [];
    const rows = await this.sql`select project_id, name, version from dependencies where name = any(${this.sql.array(names, TEXT_ARRAY)})`;
    return rows.map((r: any) => ({ projectId: r.project_id, name: r.name, version: r.version }));
  }

  async getCheckResults(projectId: string): Promise<StoredCheckResult[]> {
    const rows = await this.sql`select * from check_results where project_id = ${projectId}`;
    return rows.map((r) => this.mapResult(r));
  }
  private mapResult(r: any): StoredCheckResult {
    return {
      projectId: r.project_id,
      packageName: r.package_name,
      installedVersion: r.installed_version,
      status: r.status,
      requiredVersion: r.required_version,
      result: r.result,
      checkedAt: iso(r.checked_at)!,
    };
  }
  async listNewlyExploited() {
    const rows = await this.sql`
      select c.* from check_results c where c.status = 'change_required' and exists (
        select 1 from jsonb_array_elements(c.result->'vulns') v
        cross join lateral (select v->>'id' as cve union all select jsonb_array_elements_text(v->'aliases')) a
        join kev_entries k on k.cve_id = a.cve
        where not coalesce((v->>'activelyExploited')::boolean, false)
      ) order by c.project_id, c.package_name, c.installed_version`;
    return rows.map((r) => this.mapResult(r));
  }
  async replaceResultIfSame(row: StoredCheckResult) {
    const rows = await this.sql`
      update check_results set result = ${this.sql.json(row.result as any)}
      where project_id = ${row.projectId} and package_name = ${row.packageName} and installed_version = ${row.installedVersion}
        and checked_at = ${row.checkedAt} returning project_id`;
    return rows.length > 0;
  }
  async saveProjectState(projectId: string, state: { deps?: PackageRef[]; rows: StoredCheckResult[]; keepKeys?: string[] }) {
    await this.sql.begin(async (tx) => {
      if (state.deps) {
        await tx`delete from dependencies where project_id = ${projectId}`;
        for (let i = 0; i < state.deps.length; i += 1000) {
          const chunk = state.deps.slice(i, i + 1000).map((d) => ({ project_id: projectId, name: d.name, version: d.version }));
          await tx`insert into dependencies ${tx(chunk)} on conflict do nothing`;
        }
      }
      for (let i = 0; i < state.rows.length; i += 500) {
        const payload = state.rows.slice(i, i + 500).map((r) => ({
          project_id: r.projectId,
          package_name: r.packageName,
          installed_version: r.installedVersion,
          status: r.status,
          required_version: r.requiredVersion,
          result: r.result,
          checked_at: r.checkedAt,
        }));
        await tx`
          insert into check_results (project_id, package_name, installed_version, status, required_version, result, checked_at)
          select x.project_id::uuid, x.package_name, x.installed_version, x.status, x.required_version, x.result, x.checked_at
          from jsonb_to_recordset(${tx.json(payload as any)}::jsonb)
            as x(project_id text, package_name text, installed_version text, status text, required_version text, result jsonb, checked_at timestamptz)
          on conflict (project_id, package_name, installed_version) do update set
            status = excluded.status, required_version = excluded.required_version,
            result = excluded.result, checked_at = excluded.checked_at`;
      }
      if (state.keepKeys) {
        await tx`delete from check_results where project_id = ${projectId}
          and not (package_name || '@' || installed_version = any(${tx.array(state.keepKeys, TEXT_ARRAY)}))`;
      }
      await tx`update projects set updated_at = now() where id = ${projectId}`;
    });
  }
  async upsertCheckResult(r: StoredCheckResult) {
    await this.sql`
      insert into check_results (project_id, package_name, installed_version, status, required_version, result, checked_at)
      values (${r.projectId}, ${r.packageName}, ${r.installedVersion}, ${r.status}, ${r.requiredVersion}, ${this.sql.json(r.result as any)}, ${r.checkedAt})
      on conflict (project_id, package_name, installed_version) do update set
        status = excluded.status, required_version = excluded.required_version,
        result = excluded.result, checked_at = excluded.checked_at`;
  }
  async deleteCheckResultsExcept(projectId: string, keys: string[]) {
    await this.sql`delete from check_results where project_id = ${projectId}
      and not (package_name || '@' || installed_version = any(${this.sql.array(keys, TEXT_ARRAY)}))`;
  }

  async markAdvisoryMatch(feedItemId: number, projectId: string) {
    await this.sql`insert into advisory_matches (advisory_id, project_id) values (${feedItemId}, ${projectId}) on conflict do nothing`;
  }
  async listPendingAdvisoryMatches(limit: number) {
    const rows = await this.sql`
      select id, advisory_id, packages, vulnerable_ranges, match_attempts from advisories
      where match_pending order by id limit ${limit}`;
    return rows.map((r: any) => ({
      id: Number(r.id),
      advisoryId: r.advisory_id,
      packages: r.packages ?? [],
      ranges: Array.isArray(r.vulnerable_ranges) ? r.vulnerable_ranges : [],
      attempts: r.match_attempts,
    }));
  }
  async finishAdvisoryMatch(id: number, done: boolean) {
    await this.sql`update advisories set match_attempts = match_attempts + 1, match_pending = ${!done} where id = ${id}`;
  }
  async listAdvisoryMatches(userId: string) {
    const rows = await this.sql`select m.advisory_id from advisory_matches m join projects p on p.id = m.project_id where p.user_id = ${userId}`;
    return new Set(rows.map((r: any) => Number(r.advisory_id)));
  }

  private mapReport(r: any): ReportRecord {
    return {
      id: Number(r.id),
      projectId: r.project_id,
      packageName: r.package_name,
      dedupKey: r.dedup_key,
      toEmail: r.to_email,
      payload: r.payload,
      state: r.state,
      attempts: r.attempts,
      lastError: r.last_error,
      createdAt: iso(r.created_at)!,
      sentAt: iso(r.sent_at),
    };
  }
  async createReport(r: Omit<ReportRecord, "id" | "state" | "attempts" | "lastError" | "createdAt" | "sentAt">) {
    const rows = await this.sql`
      insert into report_log (project_id, package_name, dedup_key, to_email, payload)
      values (${r.projectId}, ${r.packageName}, ${r.dedupKey}, ${r.toEmail}, ${this.sql.json(r.payload as any)})
      on conflict (dedup_key) do nothing returning *`;
    return rows[0] ? this.mapReport(rows[0]) : null;
  }
  async listUnsentReports(maxAttempts: number) {
    const rows = await this.sql`select * from report_log where state <> 'sent' and attempts < ${maxAttempts} order by id`;
    return rows.map((r) => this.mapReport(r));
  }
  async markReport(id: number, state: ReportState, error: string | null, at: string) {
    await this.sql`update report_log set state = ${state}, last_error = ${error}, attempts = attempts + 1,
      sent_at = case when ${state} = 'sent' then ${at}::timestamptz else sent_at end where id = ${id}`;
  }
  async listReports(projectId: string, limit: number) {
    const rows = await this.sql`select * from report_log where project_id = ${projectId} order by id desc limit ${limit}`;
    return rows.map((r) => this.mapReport(r));
  }
}
