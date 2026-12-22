import type { Repo, ReportState } from "../db/repo";
import { MailError, type MailAdapter, type ReportPolicy } from "./interfaces";

/** 첫 발송 + 실패 시 다음 수집 때 한 번 더 = 최대 2회 */
export const MAX_REPORT_ATTEMPTS = 2;

export interface SendSummary {
  configured: boolean;
  sent: number;
  failed: number;
  /** 메일은 나갔지만 "보냄" 기록을 저장하지 못한 수. 다음 수집 때 기록만 다시 저장한다 */
  unrecorded?: number;
}

/** 메일은 나갔는데 기록 저장이 실패한 보고. 같은 메일을 또 보내지 않도록 기억한다 */
const unrecordedByRepo = new WeakMap<Repo, Map<number, string>>();

/**
 * 보내지 않은 보고 기록을 보낸다.
 * - 발송 기록(report_log)의 dedup_key 로 같은 내용은 한 번만 기록되고, "sent" 는 다시 보내지 않는다.
 * - 받는 주소는 기록할 때가 아니라 보낼 때의 알림 설정을 따른다. 그 사이 알림을 껐으면 보내지 않는다 (B-10).
 * - 발송이 실패하면 기록하고 다음 수집 때 한 번 더 시도한다 (MAX_REPORT_ATTEMPTS). 설정·한도 오류는 횟수를 쓰지 않고 멈춘다.
 * - 발송은 됐는데 기록이 실패하면 발송 실패로 보지 않는다. 기록만 다시 저장하고 메일은 또 보내지 않는다 (B-09).
 * - 어댑터나 보고 방식이 정해지지 않았으면 아무것도 보내지 않는다.
 */
export async function sendPendingReports(
  repo: Repo,
  adapter: MailAdapter | null,
  policy: ReportPolicy | null,
  now: Date = new Date(),
  retryDelaysMs: number[] = [500, 2000],
): Promise<SendSummary> {
  if (!adapter || !policy) return { configured: false, sent: 0, failed: 0 };

  const unrecorded = unrecordedByRepo.get(repo) ?? new Map<number, string>();
  unrecordedByRepo.set(repo, unrecorded);
  const mark = async (id: number, state: ReportState, error: string | null, at: string): Promise<boolean> => {
    for (let i = 0; ; i++) {
      try {
        await repo.markReport(id, state, error, at);
        return true;
      } catch (e) {
        if (i >= retryDelaysMs.length) {
          console.error(`[report] 기록 저장 실패 (id ${id}, ${state}):`, (e as Error).message);
          return false;
        }
        await new Promise((r) => setTimeout(r, retryDelaysMs[i]));
      }
    }
  };
  for (const [id, at] of [...unrecorded]) if (await mark(id, "sent", null, at)) unrecorded.delete(id);

  const waiting = (await repo.listUnsentReports(MAX_REPORT_ATTEMPTS)).filter((r) => r.toEmail && !unrecorded.has(r.id));
  const notify = new Map<string, string | null>();
  for (const id of new Set(waiting.map((r) => r.projectId))) notify.set(id, (await repo.getProject(id))?.notifyEmail ?? null);
  const records = waiting.map((r) => ({ ...r, toEmail: notify.get(r.projectId)! })).filter((r) => r.toEmail);

  let sent = 0;
  let failed = 0;
  for (const batch of policy.plan(records, now)) {
    try {
      await adapter.send(batch.message);
    } catch (e) {
      failed += batch.recordIds.length;
      if (e instanceof MailError && e.hold) {
        // 모두에게 똑같이 실패할 오류다. 기록은 그대로 두고 이번 수집에서는 그만 보낸다
        console.error("[report] 메일 발송을 멈춥니다:", e.message);
        break;
      }
      for (const id of batch.recordIds) await mark(id, "failed", (e as Error).message, now.toISOString());
      continue;
    }
    sent += batch.recordIds.length;
    for (const id of batch.recordIds) if (!(await mark(id, "sent", null, now.toISOString()))) unrecorded.set(id, now.toISOString());
  }
  return { configured: true, sent, failed, ...(unrecorded.size ? { unrecorded: unrecorded.size } : {}) };
}
