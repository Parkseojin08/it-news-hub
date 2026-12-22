// Gmail 어댑터, 메일 어댑터 고르기, 보고 발송의 오류 처리 (B-09, B-10)
import { describe, expect, test } from "bun:test";
import { MemoryRepo } from "../src/db/memoryRepo";
import { buildMime, GmailAdapter } from "../src/report/gmail";
import { MailError, type MailMessage } from "../src/report/interfaces";
import { mailAdapterFromEnv } from "../src/report/mail";
import { ImmediateDigestPolicy } from "../src/report/policy";
import { sendPendingReports } from "../src/report/reporter";
import { ResendAdapter } from "../src/report/resend";
import { json, mockFetch } from "./helpers";

const CFG = { clientId: "cid", clientSecret: "csecret", refreshToken: "rtoken", from: "sender@example.com" };
const MSG = { to: "a@x.io", subject: "s", text: "t" };

/** MIME 문자열을 머리글과 본문으로 되돌린다 */
function parse(mime: string) {
  const [head, body] = mime.split("\r\n\r\n") as [string, string];
  const headers = Object.fromEntries(head.replace(/\r\n /g, " ").split("\r\n").map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 2)]));
  const words = (s: string) => s.replace(/\?= =\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b) => Buffer.from(b, "base64").toString("utf8"));
  return { headers, subject: words(headers.subject!), from: words(headers.from!), text: Buffer.from(body, "base64").toString("utf8"), lines: mime.split("\r\n") };
}

describe("Gmail 메일 형식", () => {
  test("한글 제목·본문이 그대로 돌아오고, 줄 길이와 이모지 경계를 지킨다", () => {
    const subject = "[IT News Hub] 변경이 필요한 패키지 12개 🚨 " + "아주 긴 제목 ".repeat(12);
    const text = "첫 줄\n" + "가나다 abc 🚀 ".repeat(40) + "\n끝";
    const m = parse(buildMime("보안 알림 <sender@example.com>", { to: "a@x.io", subject, text }));
    expect(m.subject).toBe(subject);
    expect(m.from).toBe("보안 알림 <sender@example.com>");
    expect(m.text).toBe(text.replace(/\n/g, "\r\n"));
    expect(Math.max(...m.lines.map((l) => l.length))).toBeLessThanOrEqual(85); // "Subject: " + 75자 조각
    expect(m.headers["content-type"]).toBe('text/plain; charset="UTF-8"');
  });

  test("주소만 적으면 보내는 이름은 IT News Hub. 머리글을 끼워 넣는 주소는 거절한다", () => {
    expect(parse(buildMime("sender@example.com", MSG)).headers.from).toBe('"IT News Hub" <sender@example.com>');
    expect(() => buildMime("sender@example.com", { ...MSG, to: "a@x.io\r\nBcc: b@x.io" })).toThrow(MailError);
    expect(() => buildMime("주소 아님", MSG)).toThrow("MAIL_FROM");
    expect(parse(buildMime("sender@example.com", { ...MSG, subject: "a\r\nBcc: b@x.io" })).headers.bcc).toBeUndefined();
  });
});

describe("GmailAdapter", () => {
  function google(opts: { token?: () => Response; send?: (n: number) => Response } = {}) {
    const log = { tokens: 0, sends: [] as { auth: string; raw: string }[] };
    const fetch = mockFetch((url, init) => {
      if (url === "https://oauth2.googleapis.com/token") {
        log.tokens++;
        const p = new URLSearchParams(String(init!.body));
        expect(Object.fromEntries(p)).toEqual({ grant_type: "refresh_token", client_id: "cid", client_secret: "csecret", refresh_token: "rtoken" });
        return opts.token?.() ?? json({ access_token: `at${log.tokens}`, expires_in: 3600 });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
        log.sends.push({ auth: (init!.headers as Record<string, string>).authorization!, raw: JSON.parse(String(init!.body)).raw });
        return opts.send?.(log.sends.length) ?? json({ id: "m1" });
      }
      return undefined;
    });
    return { log, fetch };
  }

  test("접근 토큰을 받아 보내고, 만료 전에는 다시 받지 않는다", async () => {
    const g = google();
    let now = 0;
    const a = new GmailAdapter(CFG, g.fetch, () => now);
    await a.send(MSG);
    await a.send(MSG);
    expect(g.log.tokens).toBe(1);
    expect(g.log.sends.map((s) => s.auth)).toEqual(["Bearer at1", "Bearer at1"]);
    expect(g.log.sends[0]!.raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parse(Buffer.from(g.log.sends[0]!.raw, "base64url").toString("utf8"))).toMatchObject({ subject: "s", text: "t" });
    now = 3600_000;
    await a.send(MSG);
    expect(g.log.tokens).toBe(2);
  });

  test("접근 토큰이 먼저 취소됐으면 새로 받아 한 번만 다시 보낸다", async () => {
    const once = google({ send: (n) => (n === 1 ? json({}, 401) : json({ id: "m" })) });
    await new GmailAdapter(CFG, once.fetch).send(MSG);
    expect(once.log.sends.map((s) => s.auth)).toEqual(["Bearer at1", "Bearer at2"]);
    const always = google({ send: () => json({}, 401) });
    await expect(new GmailAdapter(CFG, always.fetch).send(MSG)).rejects.toThrow("권한이 없습니다");
    expect(always.log.sends).toHaveLength(2);
  });

  test("오류를 이유별 문장으로 바꾼다. 설정·한도 오류만 hold", async () => {
    const reason = (r: string, status = 403) => json({ error: { code: status, errors: [{ reason: r }], message: "원문 secret" } }, status);
    const cases: [Parameters<typeof google>[0], string, boolean][] = [
      [{ token: () => json({ error: "invalid_grant" }, 400) }, "연결이 끊겼습니다", true],
      [{ token: () => json({ error: "invalid_client" }, 401) }, "GMAIL_CLIENT_ID", true],
      [{ token: () => new Response("busy", { status: 503 }) }, "HTTP 503", true],
      [{ send: () => reason("accessNotConfigured") }, "Gmail API 가 꺼져", true],
      [{ send: () => json({ error: { code: 403, details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, 403) }, "권한이 없습니다", true],
      [{ send: () => reason("dailyLimitExceeded") }, "한도", true],
      [{ send: () => json({}, 429) }, "한도", true],
      [{ send: () => reason("invalidArgument", 400) }, "HTTP 400", false],
    ];
    for (const [opts, text, hold] of cases) {
      const e = (await new GmailAdapter(CFG, google(opts).fetch).send(MSG).catch((x) => x)) as MailError;
      expect(e).toBeInstanceOf(MailError);
      expect(e.message).toContain(text);
      expect(e.message).not.toContain("secret");
      expect(e.hold).toBe(hold);
    }
  });
});

test("환경 변수로 고르기: Gmail 이 갖춰지면 Gmail, 빠지면 Resend, 둘 다 없으면 null", () => {
  const g = { GMAIL_CLIENT_ID: "a", GMAIL_CLIENT_SECRET: "b", GMAIL_REFRESH_TOKEN: "c", MAIL_FROM: "s@example.com" };
  expect(mailAdapterFromEnv(g)).toBeInstanceOf(GmailAdapter);
  expect(mailAdapterFromEnv({ ...g, GMAIL_CLIENT_SECRET: undefined })).toBeInstanceOf(GmailAdapter); // 보안 비밀은 선택
  expect(mailAdapterFromEnv({ ...g, GMAIL_REFRESH_TOKEN: " " })).toBeNull();
  expect(mailAdapterFromEnv({ ...g, GMAIL_REFRESH_TOKEN: "", RESEND_API_KEY: "k" })).toBeInstanceOf(ResendAdapter);
  expect(mailAdapterFromEnv({ ...g, MAIL_FROM: "" })).toBeNull();
});

describe("보고 발송", () => {
  async function setup() {
    const repo = new MemoryRepo();
    const add = async (user: string, email: string | null, key: string) => {
      const p = await repo.createProject({ userId: user, name: user, notifyEmail: email });
      await repo.createReport({ projectId: p.id, packageName: key, dedupKey: key, toEmail: email, payload: { projectName: user, packageName: key, version: "1.0.0", vulnIds: ["GHSA-x"], recommended: null } });
      return p;
    };
    const mails: MailMessage[] = [];
    const send = (adapter: { send: (m: MailMessage) => Promise<void> } = { send: async (m) => void mails.push(m) }) =>
      sendPendingReports(repo, adapter, new ImmediateDigestPolicy(), new Date(Date.now() + 1000), [0, 0]);
    return { repo, add, mails, send };
  }

  test("B-10: 기록한 뒤 알림을 껐으면 보내지 않고, 다시 켜면 그때 주소로 보낸다", async () => {
    const s = await setup();
    const p = await s.add("u1", "old@x.io", "a");
    await s.repo.updateProject(p.id, { notifyEmail: null });
    expect(await s.send()).toEqual({ configured: true, sent: 0, failed: 0 });
    expect(s.repo.reports[0]).toMatchObject({ state: "pending", attempts: 0 });
    await s.repo.updateProject(p.id, { notifyEmail: "new@x.io" });
    expect(await s.send()).toEqual({ configured: true, sent: 1, failed: 0 });
    expect(s.mails.map((m) => m.to)).toEqual(["new@x.io"]);
  });

  test("B-09: 보낸 뒤 기록 저장이 계속 실패해도 같은 메일을 또 보내지 않고, 다음에 기록만 저장한다", async () => {
    const s = await setup();
    await s.add("u1", "a@x.io", "a");
    await s.add("u2", "b@x.io", "b");
    const mark = s.repo.markReport.bind(s.repo);
    s.repo.markReport = async () => { throw new Error("db down"); };
    expect(await s.send()).toEqual({ configured: true, sent: 2, failed: 0, unrecorded: 2 }); // 첫 사람의 기록 오류가 다음 사람을 막지 않는다
    expect(await s.send()).toEqual({ configured: true, sent: 0, failed: 0, unrecorded: 2 });
    s.repo.markReport = mark;
    expect(await s.send()).toEqual({ configured: true, sent: 0, failed: 0 });
    expect(s.mails).toHaveLength(2);
    expect(s.repo.reports.map((r) => r.state)).toEqual(["sent", "sent"]);
  });

  test("B-09: 기록 저장이 잠깐 실패하면 다시 저장한다", async () => {
    const s = await setup();
    await s.add("u1", "a@x.io", "a");
    const mark = s.repo.markReport.bind(s.repo);
    let n = 0;
    s.repo.markReport = async (...a) => { if (n++ === 0) throw new Error("blip"); return mark(...a); };
    expect(await s.send()).toEqual({ configured: true, sent: 1, failed: 0 });
    expect(s.repo.reports[0]!.state).toBe("sent");
  });

  test("설정·한도 오류는 시도 횟수를 쓰지 않고 멈췄다가, 풀리면 보낸다", async () => {
    const s = await setup();
    await s.add("u1", "a@x.io", "a");
    await s.add("u2", "b@x.io", "b");
    let calls = 0;
    const broken = { send: async () => { calls++; throw new MailError("Gmail 연결이 끊겼습니다", true); } };
    for (let i = 0; i < 3; i++) await s.send(broken);
    expect(calls).toBe(3); // 수집마다 한 번만 두드린다
    expect(s.repo.reports.map((r) => [r.state, r.attempts])).toEqual([["pending", 0], ["pending", 0]]);
    expect(await s.send()).toEqual({ configured: true, sent: 2, failed: 0 });
  });
});
