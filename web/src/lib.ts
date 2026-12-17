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

/** 숫자를 숫자로 비교한다 ("10.0.0" > "9.0.0") */
const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** 서버(src/sort.ts)와 같은 표시 순서: 실제 공격 중 → 취약(점수 높은 순) → deprecated → 확인 실패 → 나머지 → 이름·버전 */
export function sortLikeServer(list: PackageResult[]): PackageResult[] {
  const rank = (p: PackageResult) => (p.activelyExploited ? 0 : p.vulns.length ? 1 : p.deprecated ? 2 : p.state === "failed" ? 3 : 4);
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
    out.push({ name: (p as Pkg).name, version: (p as Pkg).version });
  }
  return out;
}
