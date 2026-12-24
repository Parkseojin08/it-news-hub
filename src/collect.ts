import sourcesConfig from "../config/sources.json";
import { runCollector, type CollectorContext, type SourceConfig } from "./collectors";
import type { Repo, SourceStatus } from "./db/repo";
import { HttpError, type FetchLike } from "./http";
import type { GitHubApp } from "./github";
import { flagNewlyExploited, matchPendingAdvisories } from "./projects";
import { syncLinkedRepos } from "./repoSync";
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
  /** KEV 사본 교체 하한 (테스트용) */
  kevMinEntries?: number;
  /** 잠든 출처를 깨운 뒤 다시 시도하기까지 기다리는 시간 (기본 45초) */
  retryDelayMs?: number;
  /** 출처 요청 하나의 시간 제한 (기본 30초) */
  timeoutMs?: number;
  /** 깨운 뒤 다시 하는 요청의 시간 제한 (기본 60초) */
  retryTimeoutMs?: number;
  /** 출처 ID 를 지정하면 주기와 상관없이 그 출처만 실행 */
  only?: string[];
  /** 있으면 연결된 레포의 lock 파일이 바뀌었는지 확인한다 (웹훅을 놓친 경우 대비) */
  github?: GitHubApp | null;
  /** 이 시간 안에 끝나도록 단계마다 새 일을 그만 시작한다. 없으면 제한하지 않는다 (Vercel 은 정해진 시간이 지나면 함수를 끈다) */
  budgetMs?: number;
  /** 메일 발송 기록 저장을 다시 시도하는 간격 */
  reportRetryDelaysMs?: number[];
}

/** budgetMs 가운데 출처 읽기에 쓸 몫과, 레포 확인을 새로 시작해도 되는 시점. 나머지는 권고 대조와 메일 발송에 남긴다 */
const SOURCE_SHARE = 0.6;
const REPO_SHARE = 0.8;

export interface SourceRunResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped_not_due" | "skipped_no_token" | "skipped_no_time";
  inserted?: number;
  error?: string;
}

export interface CollectSummary {
  startedAt: string;
  sources: SourceRunResult[];
  matching: { matched: number; reportsCreated: number; recomputed: number; pending: number; givenUp: number } | { error: string };
  reports: SendSummary | { error: string };
  exploited: { flagged: number; reportsCreated: number } | { error: string };
  repos?: { checked: number; updated: number; failed: number } | { error: string };
}

/**
 * 잠든 무료 서비스(Render 의 RSSHub 등)는 첫 요청에 502·503·504 를 주거나 시간 초과가 난다.
 * 그 첫 요청이 서비스를 깨우므로 잠시 기다렸다 한 번 더 시도한다. 다른 오류와, 기다릴 시간이 남지 않은 때는 바로 실패로 둔다.
 * 두 번째에는 fn 에 true 를 넘긴다. 깨는 데 1분을 넘길 때가 있어 부르는 쪽이 더 오래 기다리게 할 수 있다.
 */
export async function runWithWakeRetry<T>(fn: (woken: boolean) => Promise<T>, delayMs: number, leftMs: () => number = () => Infinity): Promise<T> {
  try {
    return await fn(false);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : null;
    const msg = (e as Error).message ?? "";
    const wakeable = status === 502 || status === 503 || status === 504 || /시간 초과|abort/i.test(msg);
    if (!wakeable || leftMs() <= delayMs) throw e;
    await new Promise((r) => setTimeout(r, delayMs));
    return fn(true);
  }
}

/** ms 안에 끝나지 않으면 실패로 두고 다음으로 넘어간다 */
async function within<T>(task: Promise<T>, ms: number): Promise<T> {
  if (ms === Infinity) return task;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("시간 초과 (이번 수집에 쓸 시간이 끝남)")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
    kevMinEntries: deps.kevMinEntries,
    timeoutMs: deps.timeoutMs,
  };
  const wokenCtx = { ...ctx, timeoutMs: deps.retryTimeoutMs ?? 60_000 };
  const began = Date.now();
  const leftFor = (share: number) => () => (deps.budgetMs === undefined ? Infinity : began + deps.budgetMs * share - Date.now());
  const sourceLeft = leftFor(SOURCE_SHARE);
  const statuses = await deps.repo.getSourceStatuses();
  const results: SourceRunResult[] = [];

  for (const src of sources) {
    const forced = deps.only?.includes(src.id);
    if (deps.only && !forced) continue;
    if (!forced && !isDue(src, statuses.get(src.id), now, tolerance)) {
      results.push({ sourceId: src.id, status: "skipped_not_due" });
      continue;
    }
    // GitHub Advisory 는 토큰 없이 부르면 Render 등 클라우드 공용 IP 의 비인증 한도로 403 이 난다.
    // 토큰이 없는 호출(Supabase 예약기)에서는 실패로 남기지 않고 건너뛴다. 토큰이 오는 GitHub Actions 호출에서 받는다 (D-36)
    if (src.kind === "github_advisory" && !deps.env.GITHUB_API_TOKEN) {
      results.push({ sourceId: src.id, status: "skipped_no_token" });
      continue;
    }
    // 시간이 다 됐으면 남은 출처는 상태를 바꾸지 않고 다음 수집에 맡긴다
    if (sourceLeft() <= 0) {
      results.push({ sourceId: src.id, status: "skipped_no_time" });
      continue;
    }
    const at = new Date().toISOString();
    try {
      const out = await within(runWithWakeRetry((woken) => runCollector(src, woken ? wokenCtx : ctx), deps.retryDelayMs ?? 45_000, sourceLeft), sourceLeft());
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

  // 새 KEV 사본을 저장된 결과에 먼저 맞춘다. 아래 점검들은 이 결과와 비교해 새로 생긴 것만 알린다
  let exploited: CollectSummary["exploited"];
  try {
    exploited = await flagNewlyExploited(deps.repo);
  } catch (e) {
    exploited = { error: (e as Error).message };
  }

  let matching: CollectSummary["matching"];
  try {
    matching = await matchPendingAdvisories(deps.repo, { fetch: deps.fetch }, now.toISOString());
  } catch (e) {
    matching = { error: (e as Error).message };
  }

  // 레포 동기화가 만든 보고도 이번에 보내도록 보고 발송 전에 한다
  let repos: CollectSummary["repos"];
  if (deps.github) {
    try {
      repos = await syncLinkedRepos({ repo: deps.repo, github: deps.github, fetch: deps.fetch }, undefined, leftFor(REPO_SHARE));
    } catch (e) {
      repos = { error: (e as Error).message };
    }
  }

  let reports: CollectSummary["reports"];
  try {
    reports = await sendPendingReports(deps.repo, deps.mailAdapter ?? null, deps.reportPolicy ?? null, now, deps.reportRetryDelaysMs);
  } catch (e) {
    reports = { error: (e as Error).message };
  }

  return { startedAt: now.toISOString(), sources: results, matching, exploited, reports, ...(repos ? { repos } : {}) };
}
