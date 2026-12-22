import { fetchWithTimeout, type FetchLike } from "../http";
import { MailError, type MailAdapter, type MailMessage } from "./interfaces";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

export interface GmailConfig {
  clientId: string;
  /** Google 이 데스크톱 앱에 주지 않을 수도 있어 선택이다 */
  clientSecret: string | null;
  refreshToken: string;
  /** "이름 <주소>" 또는 주소만. 주소는 연결한 Gmail 계정이어야 한다 (다르면 Gmail 이 계정 주소로 바꾼다) */
  from: string;
}

/**
 * Gmail API 어댑터. SMTP 가 아니라 HTTPS 라서 Render 무료 서비스에서도 나간다.
 * 권한은 gmail.send(보내기만)이고, 갱신 토큰은 scripts/gmail-connect.mjs 로 사용자가 직접 만든다.
 * 오류 문장에는 응답 원문이나 토큰을 넣지 않는다.
 */
export class GmailAdapter implements MailAdapter {
  private token: { value: string; exp: number } | null = null;

  constructor(
    private cfg: GmailConfig,
    private fetchFn: FetchLike = (u, i) => fetch(u, i),
    private now: () => number = Date.now,
  ) {}

  async send(msg: MailMessage): Promise<void> {
    const body = JSON.stringify({ raw: Buffer.from(buildMime(this.cfg.from, msg), "utf8").toString("base64url") });
    let r = await this.post(body);
    if (r.status === 401) {
      // 저장해 둔 접근 토큰이 먼저 취소된 경우. 새로 받아 한 번만 다시 보낸다
      this.token = null;
      r = await this.post(body);
    }
    if (!r.ok) throw await sendError(r);
  }

  private async post(body: string): Promise<Response> {
    const token = await this.accessToken();
    return fetchWithTimeout(this.fetchFn, SEND_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
      timeoutMs: 20000,
    });
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > this.now()) return this.token.value;
    let r: Response;
    try {
      r = await fetchWithTimeout(this.fetchFn, TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: this.cfg.clientId,
          ...(this.cfg.clientSecret ? { client_secret: this.cfg.clientSecret } : {}),
          refresh_token: this.cfg.refreshToken,
        }).toString(),
        timeoutMs: 20000,
      });
    } catch {
      throw new MailError("Google 인증 서버에 연결하지 못했습니다", true);
    }
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (r.ok && j.access_token) {
      this.token = { value: j.access_token, exp: this.now() + Math.max(0, (j.expires_in ?? 3600) - 60) * 1000 };
      return j.access_token;
    }
    if (j.error === "invalid_grant") throw new MailError("Gmail 연결이 끊겼습니다. 연결 도우미를 다시 실행해 GMAIL_REFRESH_TOKEN 을 바꿔야 합니다", true);
    if (j.error === "invalid_client") throw new MailError("GMAIL_CLIENT_ID 또는 GMAIL_CLIENT_SECRET 이 맞지 않습니다", true);
    throw new MailError(`Google 인증에 실패했습니다 (HTTP ${r.status})`, true);
  }
}

async function sendError(r: Response): Promise<MailError> {
  const j = (await r.json().catch(() => ({}))) as { error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] } };
  const reasons = [...(j.error?.errors ?? []), ...(j.error?.details ?? [])].map((x) => x.reason ?? "");
  const has = (...names: string[]) => reasons.some((x) => names.includes(x));
  if (has("accessNotConfigured", "SERVICE_DISABLED")) return new MailError("Google Cloud 프로젝트에서 Gmail API 가 꺼져 있습니다", true);
  if (r.status === 401 || has("insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"))
    return new MailError("Gmail 보내기 권한이 없습니다. 연결 도우미를 다시 실행하고 메일 보내기 권한을 허용해야 합니다", true);
  if (r.status === 429 || has("dailyLimitExceeded", "userRateLimitExceeded", "rateLimitExceeded", "quotaExceeded"))
    return new MailError("Gmail 발송 한도를 넘었습니다. 한도가 풀리면 다시 보냅니다", true);
  return new MailError(`Gmail 이 발송을 거절했습니다 (HTTP ${r.status})`);
}

const ADDRESS = /^[^\s<>"(),:;@\\]+@[^\s<>"(),:;@\\]+$/;

/** RFC 2047: 한글이 든 머리글을 75자 이하 조각으로 나눠 적는다. 글자 중간에서 자르지 않는다 */
function encodeHeader(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const chunks: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch) > 45) {
      chunks.push(cur);
      cur = "";
    }
    cur += ch;
  }
  chunks.push(cur);
  return chunks.map((x) => `=?UTF-8?B?${Buffer.from(x, "utf8").toString("base64")}?=`).join("\r\n ");
}

function fromHeader(from: string): string {
  const m = /^(.*)<([^<>]+)>\s*$/.exec(from);
  const address = (m ? m[2]! : from).trim();
  if (!ADDRESS.test(address)) throw new MailError("MAIL_FROM 의 메일 주소 형식이 올바르지 않습니다", true);
  const name = (m?.[1] ?? "").trim().replace(/["\\\r\n]/g, "") || "IT News Hub";
  const encoded = encodeHeader(name);
  return `${encoded === name ? `"${name}"` : encoded} <${address}>`;
}

/** 본문은 base64 로 적어 한글과 긴 줄이 깨지지 않게 한다 */
export function buildMime(from: string, msg: MailMessage): string {
  if (!ADDRESS.test(msg.to)) throw new MailError("받는 메일 주소 형식이 올바르지 않습니다");
  const body = Buffer.from(msg.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return [
    `From: ${fromHeader(from)}`,
    `To: ${msg.to}`,
    `Subject: ${encodeHeader(msg.subject.replace(/[\r\n]+/g, " "))}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}
