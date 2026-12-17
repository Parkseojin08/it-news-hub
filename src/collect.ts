import sourcesConfig from "../config/sources.json";
import { runCollector, type CollectorContext, type SourceConfig } from "./collectors";
import type { Repo, SourceStatus } from "./db/repo";
import type { FetchLike } from "./http";
import { matchPendingAdvisories } from "./projects";
import type { MailAdapter, ReportPolicy } from "./report/interfaces";
import { sendPendingReports, type SendSummary } from "./report/reporter";

export interface CollectDeps {
  repo: Repo;
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  sources?: SourceConfig[];
  toleranceMinutes?: number;
  hackerNewsTopN?: number;
  mailAdapter?: MailAdapter | null;
  reportPolicy?: ReportPolicy | null;
  /** 출처 ID 를 지정하면 주기와 상관없이 그 출처만 실행 */
  only?: string[];
}

export interface SourceRunResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped_not_due";
  inserted?: number;
  error?: string;
}

export interface CollectSummary {
  startedAt: string;
  sources: SourceRunResult[];
  matching: { matched: number; reportsCreated: number; recomputed: number; pending: number; givenUp: number } | { error: string };
  reports: SendSummary | { error: string };
}

export function isDue(src: SourceConfig, st: SourceStatus | undefined, now: Date, toleranceMinutes: number): boolean {
  if (!st?.lastSuccessAt) return true;
  const elapsedMin = (now.getTime() - Date.parse(st.lastSuccessAt)) / 60000;
  // GitHub Actions 예약 실행은 몇 분씩 늦거나 이를 수 있어 허용 오차를 둔다
  return elapsedMin >= src.intervalMinutes - toleranceMinutes;
}

/**
 * 출처마다 독립 실행한다. 한 출처가 실패해도 나머지는 저장한다.
 * 서버 안의 스케줄러는 없다. 이 함수는 /api/collect 호출(GitHub Actions 예약 실행)로만 돈다.
 */
export async function runCollection(deps: CollectDeps, now = new Date()): Promise<CollectSummary> {
  const sources = deps.sources ?? (sourcesConfig.sources as SourceConfig[]);
  const tolerance = deps.toleranceMinutes ?? sourcesConfig.toleranceMinutes;
  const ctx: CollectorContext = {
    fetch: deps.fetch,
    env: deps.env,
    hackerNewsTopN: deps.hackerNewsTopN ?? sourcesConfig.hackerNewsTopN,
  };
  const statuses = await deps.repo.getSourceStatuses();
  const results: SourceRunResult[] = [];

  for (const src of sources) {
    const forced = deps.only?.includes(src.id);
    if (deps.only && !forced) continue;
    if (!forced && !isDue(src, statuses.get(src.id), now, tolerance)) {
      results.push({ sourceId: src.id, status: "skipped_not_due" });
      continue;
    }
    const at = new Date().toISOString();
    try {
      const out = await runCollector(src, ctx);
      if (out.kev) await deps.repo.replaceKev(out.kev);
      // 패키지가 있는 새 권고는 저장할 때 "대조 대기"가 된다 (matchPendingAdvisories)
      const inserted = await deps.repo.insertFeedItems(out.items);
      await deps.repo.recordSourceAttempt(src.id, at, null);
      results.push({ sourceId: src.id, status: "ok", inserted: inserted.length });
    } catch (e) {
      const msg = (e as Error).message || String(e);
      try {
        await deps.repo.recordSourceAttempt(src.id, at, msg);
      } catch {
        /* 상태 기록 실패도 다른 출처를 막지 않는다 */
      }
      results.push({ sourceId: src.id, status: "failed", error: msg });
    }
  }

  let matching: CollectSummary["matching"];
  try {
    matching = await matchPendingAdvisories(deps.repo, { fetch: deps.fetch }, now.toISOString());
  } catch (e) {
    matching = { error: (e as Error).message };
  }

  let reports: CollectSummary["reports"];
  try {
    reports = await sendPendingReports(deps.repo, deps.mailAdapter ?? null, deps.reportPolicy ?? null, now);
  } catch (e) {
    reports = { error: (e as Error).message };
  }

  return { startedAt: now.toISOString(), sources: results, matching, reports };
}
