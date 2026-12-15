import type { Repo } from "../db/repo";
import type { MailAdapter, ReportPolicy } from "./interfaces";

/** 첫 발송 + 실패 시 다음 수집 때 한 번 더 = 최대 2회 */
export const MAX_REPORT_ATTEMPTS = 2;

export interface SendSummary {
  configured: boolean;
  sent: number;
  failed: number;
}

/**
 * 보내지 않은 보고 기록을 보낸다.
 * - 발송 기록(report_log)의 dedup_key 로 같은 내용은 한 번만 기록되고, "sent" 는 다시 보내지 않는다.
 * - 실패하면 기록하고 다음 수집 때 한 번 더 시도한다 (MAX_REPORT_ATTEMPTS).
 * - 어댑터나 보고 방식이 정해지지 않았으면 아무것도 보내지 않는다.
 */
export async function sendPendingReports(
  repo: Repo,
  adapter: MailAdapter | null,
  policy: ReportPolicy | null,
  now: Date = new Date(),
): Promise<SendSummary> {
  if (!adapter || !policy) return { configured: false, sent: 0, failed: 0 };
  const records = (await repo.listUnsentReports(MAX_REPORT_ATTEMPTS)).filter((r) => r.toEmail);
  let sent = 0;
  let failed = 0;
  for (const batch of policy.plan(records, now)) {
    try {
      await adapter.send(batch.message);
      for (const id of batch.recordIds) await repo.markReport(id, "sent", null, now.toISOString());
      sent += batch.recordIds.length;
    } catch (e) {
      for (const id of batch.recordIds) await repo.markReport(id, "failed", (e as Error).message, now.toISOString());
      failed += batch.recordIds.length;
    }
  }
  return { configured: true, sent, failed };
}
