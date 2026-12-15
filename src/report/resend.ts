import { fetchWithTimeout, HttpError, type FetchLike } from "../http";
import type { MailAdapter, MailMessage } from "./interfaces";

/**
 * Resend HTTP API 어댑터 (POST https://api.resend.com/emails, Authorization: Bearer <키>).
 * Render 무료 서비스는 SMTP 포트(25, 465, 587)를 막으므로 HTTP API 를 쓴다 (docs/verification.md).
 * 무료: 하루 100통, 월 3,000통. resend.dev 발신 주소는 계정 본인 메일로만 보낼 수 있어 MAIL_FROM 에 인증한 도메인이 필요하다.
 */
export class ResendAdapter implements MailAdapter {
  constructor(
    private apiKey: string,
    private from: string,
    private fetchFn: FetchLike = (u, i) => fetch(u, i),
    private baseUrl = "https://api.resend.com",
  ) {}

  async send(msg: MailMessage): Promise<void> {
    const r = await fetchWithTimeout(this.fetchFn, `${this.baseUrl}/emails`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: this.from, to: [msg.to], subject: msg.subject, text: msg.text }),
      timeoutMs: 20000,
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new HttpError(r.status, "resend", `메일 발송 실패 (${r.status}) ${body.slice(0, 200)}`);
    }
  }
}

/** 키나 발신 주소가 없으면 null: 보고 기록은 쌓이고 보내지 않는다 */
export function mailAdapterFromEnv(env: Record<string, string | undefined>, fetchFn?: FetchLike): MailAdapter | null {
  const key = env.RESEND_API_KEY?.trim();
  const from = env.MAIL_FROM?.trim();
  if (!key || !from) return null;
  return new ResendAdapter(key, from, fetchFn);
}
