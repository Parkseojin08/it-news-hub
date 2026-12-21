import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export interface AuthUser {
  id: string;
  email: string | null;
  /** GitHub 로그인 계정의 숫자 id (레포 연결 때 GitHub 사용자와 같은 사람인지 확인한다) */
  githubId?: string | null;
}

/** Authorization: Bearer <Supabase access token> 을 검증한다. 로그인은 웹에서 Supabase Auth(GitHub)로 한다. */
export type Authenticator = (bearer: string) => Promise<AuthUser | null>;

export function supabaseAuthenticator(url: string, anonKey: string): Authenticator {
  const client: SupabaseClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return async (token) => {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data.user) return null;
    const gh = data.user.identities?.find((i) => i.provider === "github");
    const ghId = gh ? (gh.identity_data?.provider_id ?? gh.identity_data?.sub ?? gh.id) : null;
    return { id: data.user.id, email: data.user.email ?? null, githubId: ghId == null ? null : String(ghId) };
  };
}

/** 길이와 내용을 상수 시간으로 비교한다 */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
