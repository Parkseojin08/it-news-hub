import type { FetchLike } from "../http";
import { GmailAdapter } from "./gmail";
import type { MailAdapter } from "./interfaces";
import { ResendAdapter } from "./resend";

/**
 * 환경 변수로 메일 어댑터를 고른다. GMAIL_CLIENT_ID·GMAIL_REFRESH_TOKEN·MAIL_FROM 이 있으면 Gmail, 아니면 RESEND_API_KEY 와 MAIL_FROM 이 있을 때 Resend.
 * 어느 쪽도 갖춰지지 않으면 null: 보고 기록은 쌓이고 보내지 않는다.
 */
export function mailAdapterFromEnv(env: Record<string, string | undefined>, fetchFn?: FetchLike): MailAdapter | null {
  const get = (k: string) => env[k]?.trim() || null;
  const from = get("MAIL_FROM");
  const clientId = get("GMAIL_CLIENT_ID");
  const refreshToken = get("GMAIL_REFRESH_TOKEN");
  if (from && clientId && refreshToken) return new GmailAdapter({ clientId, clientSecret: get("GMAIL_CLIENT_SECRET"), refreshToken, from }, fetchFn);
  if (clientId || refreshToken) {
    const missing = ["GMAIL_CLIENT_ID", "GMAIL_REFRESH_TOKEN", "MAIL_FROM"].filter((k) => !get(k));
    console.warn(`[warn] Gmail 설정이 덜 됐습니다. 빠진 환경 변수: ${missing.join(", ")}`);
  }
  const key = get("RESEND_API_KEY");
  return key && from ? new ResendAdapter(key, from, fetchFn) : null;
}
