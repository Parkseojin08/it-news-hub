import { createApp, type AppDeps } from "./app";
import { supabaseAuthenticator } from "./auth";
import { MemoryRepo } from "./db/memoryRepo";
import { PgRepo, type PgOptions } from "./db/pgRepo";
import type { Repo } from "./db/repo";
import { ImmediateDigestPolicy } from "./report/policy";
import { mailAdapterFromEnv } from "./report/mail";

/** 환경 변수로 서버를 만든다. 상주 서버(src/index.ts)와 Vercel 함수(server.ts)가 함께 쓴다 */
export function buildServer(env: Record<string, string | undefined>, opts: { pg?: PgOptions; app?: Partial<AppDeps> } = {}) {
  let repo: Repo;
  if (env.DATABASE_URL) {
    repo = new PgRepo(env.DATABASE_URL, opts.pg);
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

  const app = createApp({ repo, fetch: (u, i) => fetch(u, i), env, authenticate, mailAdapter, reportPolicy, ...opts.app });
  return { app, repo };
}
