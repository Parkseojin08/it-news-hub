// 보고 방식과 메일 발송 서비스의 인터페이스.
// 기본 구현: 보고 방식 ImmediateDigestPolicy (policy.ts), 메일 GmailAdapter (gmail.ts) 또는 ResendAdapter (resend.ts). 고르는 곳은 mail.ts.
// 메일 설정이 없으면 어댑터가 null 이라 보고 기록은 "pending" 으로 쌓이기만 하고 발송되지 않는다.

import type { ReportRecord } from "../db/repo";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/**
 * 사용자에게 그대로 보여도 되는 문장만 담는 발송 오류 (토큰·응답 원문 금지).
 * hold: 받는 사람 문제가 아니라 설정·한도 문제라, 기록의 시도 횟수를 쓰지 않고 풀릴 때까지 남겨 둔다.
 */
export class MailError extends Error {
  constructor(
    message: string,
    public hold = false,
  ) {
    super(message);
    this.name = "MailError";
  }
}

/** 메일 발송 서비스 어댑터. 다른 서비스로 바꾸려면 이 인터페이스를 구현해 index.ts 에서 연결한다. */
export interface MailAdapter {
  send(msg: MailMessage): Promise<void>;
}

export interface ReportBatch {
  /** 이 메시지로 처리되는 보고 기록 */
  recordIds: number[];
  message: MailMessage;
}

/**
 * 보고 방식 (즉시 발송 / 하루 요약 / 주간 요약 등).
 * 이번 수집에서 보낼 기록을 골라 메시지로 묶는다. 고르지 않은 기록은 다음 수집 때 다시 넘어온다.
 */
export interface ReportPolicy {
  plan(records: ReportRecord[], now: Date): ReportBatch[];
}
