import { createApp } from "./app";
import { supabaseAuthenticator } from "./auth";
import { MemoryRepo } from "./db/memoryRepo";
import { PgRepo } from "./db/pgRepo";
import type { Repo } from "./db/repo";
import { ImmediateDigestPolicy } from "./report/policy";
import { mailAdapterFromEnv } from "./report/mail";
import { shutdown, type CollectLock } from "./shutdown";

const env = process.env;

let repo: Repo;
if (env.DATABASE_URL) {
  repo = new PgRepo(env.DATABASE_URL);
} else {
  console.warn("[warn] DATABASE_URL 이 없어 메모리 저장소로 실행합니다 (재시작하면 사라집니다).");
  repo = new MemoryRepo();
}

const authenticate =
  env.SUPABASE_URL && env.SUPABASE_ANON_KEY ? supabaseAuthenticator(env.SUPABASE_URL, env.SUPABASE_ANON_KEY) : null;
if (!authenticate) console.warn("[warn] SUPABASE_URL/SUPABASE_ANON_KEY 가 없어 회원 기능이 꺼집니다.");
if (!env.COLLECT_TOKEN) console.warn("[warn] COLLECT_TOKEN 이 없어 /api/collect 는 모두 거부됩니다.");

// 메일: Gmail(GMAIL_*) 또는 Resend(RESEND_API_KEY) 설정과 MAIL_FROM 이 있을 때만 보낸다. 없으면 보고 기록만 쌓인다.
const mailAdapter = mailAdapterFromEnv(env);
if (!mailAdapter) console.warn("[warn] 메일 설정(GMAIL_* 또는 RESEND_API_KEY, MAIL_FROM)이 없어 보고 메일을 보내지 않습니다 (기록만 남깁니다).");
// 보고 방식 기본값: 수집할 때마다 받는 사람별로 묶어 바로 보낸다
const reportPolicy = new ImmediateDigestPolicy(env.WEB_BASE_URL ?? null);

const collecting: CollectLock = { held: false, closing: false };
const app = createApp({ collecting, repo, fetch: (u, i) => fetch(u, i), env, authenticate, mailAdapter, reportPolicy });

const port = Number(env.PORT ?? 8787);
console.log(`IT News Hub API listening on :${port}`);

// 배포·재시작 때 Render 는 SIGTERM 을 보내고 30초 뒤 강제로 끈다. 수집 임대를 남기면 다음 수집이 최대 15분 막힌다
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`${sig}: 종료합니다${collecting.held ? " (수집이 끝나기를 잠시 기다립니다)" : ""}`);
    void shutdown(collecting, repo).finally(() => process.exit(0));
  });
}

export default {
  port,
  fetch: app.fetch,
  // 수집 요청은 오래 걸릴 수 있다 (Bun 기본 10초 → 최대 255초)
  idleTimeout: 255,
};
