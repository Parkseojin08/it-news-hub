// 화면과 분리한 순수 함수 (테스트: lib.test.ts)
import type { PackageResult, Pkg } from "./types";

/** http·https 링크만 건다. 서버가 이미 거르지만 화면에서도 한 번 더 확인한다 */
export function safeHref(link: string): string | undefined {
  try {
    const u = new URL(link);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR") : "-");
/** 목록용 짧은 날짜: 12월 17일 오후 12:55 */
export const fmtShort = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("ko-KR", { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : "-";

/** 숫자를 숫자로 비교한다 ("10.0.0" > "9.0.0") */
const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** 서버(src/sort.ts)와 같은 표시 순서: 악성 → 실제 공격 중 → 취약(점수 높은 순) → deprecated → 확인 실패 → 나머지 → 이름·버전 */
export function sortLikeServer(list: PackageResult[]): PackageResult[] {
  const rank = (p: PackageResult) => (p.malicious ? 0 : p.activelyExploited ? 1 : p.vulns.length ? 2 : p.deprecated ? 3 : p.state === "failed" ? 4 : 5);
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || (b.maxScore ?? -1) - (a.maxScore ?? -1) || natural(a.name, b.name) || natural(a.version, b.version),
  );
}

/** 브라우저에 저장된 목록 검증. 형태가 깨졌으면 null */
export function parsePkgList(v: unknown): Pkg[] | null {
  if (!Array.isArray(v)) return null;
  const out: Pkg[] = [];
  for (const p of v) {
    if (!p || typeof p !== "object" || typeof (p as Pkg).name !== "string" || typeof (p as Pkg).version !== "string") return null;
    const via = (p as Pkg).via;
    // 위치 정보는 서버가 다시 검증한다. 모양이 객체일 때만 함께 보낸다
    out.push(via && typeof via === "object" ? { name: (p as Pkg).name, version: (p as Pkg).version, via } : { name: (p as Pkg).name, version: (p as Pkg).version });
  }
  return out;
}

export type StateKey = "mal" | "kev" | "vuln" | "dep" | "fail" | "ok";
/** 화면에 보이는 대표 상태 하나 (정렬 순서와 같은 우선순위) */
export function stateOf(r: PackageResult): StateKey {
  if (r.malicious) return "mal";
  if (r.activelyExploited) return "kev";
  if (r.vulns.length > 0) return "vuln";
  if (r.state === "failed") return "fail";
  if (r.deprecated) return "dep";
  return "ok";
}
export const STATE_LABEL: Record<StateKey, string> = { mal: "악성 패키지", kev: "실제 공격 중", vuln: "취약", dep: "deprecated", fail: "확인 실패", ok: "문제 없음" };

export const TABS = ["scan", "feed", "projects"] as const;
export type Tab = (typeof TABS)[number];
/** 주소의 #scan·#feed·#projects 를 탭으로. 그 밖(로그인 토큰 등)은 점검 탭 */
export const tabFromHash = (hash: string): Tab => {
  const h = hash.replace(/^#/, "");
  return (TABS as readonly string[]).includes(h) ? (h as Tab) : "scan";
};

export type FailKind = "network" | "timeout" | "http";
/** 사용자에게 보여 줄 오류 문장. 서버가 준 한국어 문장이 있으면 그대로 쓴다 */
/** 이보다 큰 본문은 압축해 보낸다 */
const GZIP_OVER = 1_000_000;
/** 서버(Vercel)가 받는 본문 크기 4.5MB 에서 조금 뺀 값. 넘으면 이유 없이 연결 오류로만 보이므로 보내기 전에 막는다 */
const MAX_SEND = 4_400_000;

/** 큰 lock 파일을 gzip 으로 줄인다. 줄여도 보낼 수 없는 크기면 null */
export async function packBody(text: string, gzipOver = GZIP_OVER, maxSend = MAX_SEND): Promise<{ body: Blob | string; gzip: boolean } | null> {
  if (text.length <= gzipOver / 3) return { body: text, gzip: false };
  const raw = new Blob([text]);
  if (raw.size <= gzipOver) return { body: text, gzip: false };
  if (typeof CompressionStream === "undefined") return raw.size <= maxSend ? { body: text, gzip: false } : null;
  const body = await new Response(raw.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  return body.size <= maxSend ? { body, gzip: true } : null;
}

export function friendlyError(kind: FailKind, status = 0, serverMsg?: string): string {
  if (kind === "network") return "서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 잠시 뒤 다시 시도하세요.";
  if (kind === "timeout") return "서버 응답이 너무 늦습니다. 잠시 뒤 다시 시도하세요.";
  if (status === 401) return "로그인이 만료됐습니다. 다시 로그인하세요.";
  // 서버가 보낸 이유가 있으면 그대로 보여 준다. 서버에 닿기 전에 난 502·503 에는 {error} 가 없다
  if (serverMsg) return serverMsg;
  if (status === 502 || status === 503 || status === 504)
    return "서버가 잠시 응답하지 않습니다. 1분쯤 뒤 다시 시도하세요.";
  if (status === 413) return "파일이 너무 커서 보낼 수 없습니다 (15MB 이하).";
  if (status === 429) return "요청이 많아 잠시 막혔습니다. 1분쯤 뒤 다시 시도하세요.";
  return `요청을 처리하지 못했습니다 (${status}).`;
}
