import semver from "semver";
import { fetchWithTimeout, HttpError, mapLimit, type FetchLike } from "./http";
import type { PackageRef } from "./types";

export interface OsvConfig {
  baseUrl: string; // https://api.osv.dev
  /** 실제 응답으로 확인한 한도: 1000 (1001 이면 400 "too many queries"). docs/verification.md */
  batchSize: number;
  /** 한 쿼리당 따라갈 최대 페이지 수 (무한 루프 방지) */
  maxPages: number;
  concurrency: number;
  timeoutMs: number;
}

export const defaultOsvConfig: OsvConfig = {
  baseUrl: process.env.OSV_BASE_URL ?? "https://api.osv.dev",
  batchSize: Number(process.env.OSV_BATCH_SIZE ?? 1000),
  maxPages: 20,
  concurrency: 8,
  timeoutMs: 30000,
};

export interface OsvVulnRecord {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: { type: string; score: string }[];
  affected?: {
    package?: { name?: string; ecosystem?: string };
    ranges?: { type: string; events: Record<string, string>[] }[];
    versions?: string[];
    database_specific?: Record<string, unknown>;
  }[];
  database_specific?: { severity?: string } & Record<string, unknown>;
  references?: { type: string; url: string }[];
}

export type BatchOutcome =
  | { ok: true; vulnIds: string[] }
  | { ok: false; error: string };

/**
 * querybatch 로 패키지별 취약점 ID 목록을 받는다.
 * - batchSize 단위로 나눠 보낸다.
 * - 결과에 next_page_token 이 있으면 해당 쿼리에 page_token 을 붙여 다시 묻는다.
 * - 실패한 배치에 속한 패키지는 ok:false 로 돌려준다 ("문제 없음"으로 두지 않는다).
 */
export async function osvQueryBatch(
  pkgs: PackageRef[],
  fetchFn: FetchLike,
  cfg: OsvConfig = defaultOsvConfig,
): Promise<BatchOutcome[]> {
  const out: BatchOutcome[] = new Array(pkgs.length);
  const ids: string[][] = pkgs.map(() => []);

  type Pending = { idx: number; token?: string; pages: number };
  let pending: Pending[] = pkgs.map((_, idx) => ({ idx, pages: 0 }));

  while (pending.length > 0) {
    const nextRound: Pending[] = [];
    for (let s = 0; s < pending.length; s += cfg.batchSize) {
      const chunk = pending.slice(s, s + cfg.batchSize);
      const body = {
        queries: chunk.map((p) => ({
          package: { name: pkgs[p.idx]!.name, ecosystem: "npm" },
          version: pkgs[p.idx]!.version,
          ...(p.token ? { page_token: p.token } : {}),
        })),
      };
      try {
        const res = await fetchWithTimeout(fetchFn, `${cfg.baseUrl}/v1/querybatch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          timeoutMs: cfg.timeoutMs,
        });
        if (!res.ok) throw new HttpError(res.status, "querybatch");
        const json = (await res.json()) as {
          results?: { vulns?: { id: string }[]; next_page_token?: string }[];
        };
        const results = json.results;
        if (!Array.isArray(results) || results.length !== chunk.length) {
          throw new Error("querybatch 응답 형식이 예상과 다릅니다");
        }
        results.forEach((r, j) => {
          const p = chunk[j]!;
          for (const v of r.vulns ?? []) if (v && typeof v.id === "string") ids[p.idx]!.push(v.id);
          if (r.next_page_token) {
            if (p.pages + 1 >= cfg.maxPages) {
              out[p.idx] = { ok: false, error: "OSV 페이지 수가 한도를 넘었습니다" };
            } else {
              nextRound.push({ idx: p.idx, token: r.next_page_token, pages: p.pages + 1 });
            }
          } else if (!out[p.idx]) {
            out[p.idx] = { ok: true, vulnIds: [...new Set(ids[p.idx])].sort() };
          }
        });
      } catch (e) {
        const msg = `OSV 조회 실패: ${(e as Error).message}`;
        for (const p of chunk) out[p.idx] = { ok: false, error: msg };
      }
    }
    pending = nextRound.filter((p) => !out[p.idx]);
  }
  return out;
}

/** 취약점 상세. ID 별 결과 (실패 시 error) */
export async function osvGetVulns(
  ids: string[],
  fetchFn: FetchLike,
  cfg: OsvConfig = defaultOsvConfig,
): Promise<Map<string, OsvVulnRecord | { error: string }>> {
  const uniq = [...new Set(ids)].sort();
  const res = await mapLimit(uniq, cfg.concurrency, async (id) => {
    try {
      const r = await fetchWithTimeout(fetchFn, `${cfg.baseUrl}/v1/vulns/${encodeURIComponent(id)}`, {
        timeoutMs: cfg.timeoutMs,
      });
      if (!r.ok) throw new HttpError(r.status, id);
      return (await r.json()) as OsvVulnRecord;
    } catch (e) {
      return { error: `OSV 상세 조회 실패 (${id}): ${(e as Error).message}` };
    }
  });
  return new Map(uniq.map((id, i) => [id, res[i]!]));
}

/** 특정 npm 패키지에 대한 수정 버전 목록 */
export function fixedVersionsFor(vuln: OsvVulnRecord, pkgName: string): string[] {
  const out = new Set<string>();
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== "npm" || a.package?.name !== pkgName) continue;
    for (const r of a.ranges ?? []) {
      for (const ev of r.events ?? []) if (typeof ev.fixed === "string") out.add(ev.fixed);
    }
  }
  return [...out];
}

/**
 * 악성 코드가 들어간 배포판의 기록인지. OSV 의 악성 패키지 기록(MAL-)이거나 별칭에 그것이 있거나,
 * GitHub 권고의 종류가 CWE-506(악성 코드 포함)이면 악성으로 본다. 이런 기록에는 심각도 점수가 없는 경우가 많다
 */
export function isMaliciousVuln(rec: OsvVulnRecord): boolean {
  if ([rec.id, ...(rec.aliases ?? [])].some((id) => id.startsWith("MAL-"))) return true;
  const ids = rec.database_specific?.cwe_ids;
  if (Array.isArray(ids) && ids.includes("CWE-506")) return true;
  return (rec.affected ?? []).some((a) => {
    const cwes = a.database_specific?.cwes;
    return Array.isArray(cwes) && cwes.some((c) => (c as { cweId?: string } | null)?.cweId === "CWE-506");
  });
}

/** OSV 버전 비교용: "0" 은 가장 낮은 버전으로 본다 */
function cmp(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "0") return -1;
  if (b === "0") return 1;
  return semver.compare(a, b);
}

/**
 * 이 npm 패키지 버전이 취약점의 영향 범위에 드는지 (OSV 스키마의 SEMVER/ECOSYSTEM range 평가 규칙).
 * 이벤트를 버전순으로 훑으며 introduced 에서 켜고 fixed 에서 끄고, last_affected 는 그 버전까지 포함한다.
 * affected[].versions 목록에 있으면 그대로 해당으로 본다.
 */
export function isAffectedBy(vuln: OsvVulnRecord, pkgName: string, version: string): boolean {
  if (!semver.valid(version)) return false;
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== "npm" || a.package?.name !== pkgName) continue;
    if ((a.versions ?? []).includes(version)) return true;
    for (const r of a.ranges ?? []) {
      if (r.type !== "SEMVER" && r.type !== "ECOSYSTEM") continue;
      const evs = (r.events ?? [])
        .map((e) => {
          const [kind, v] = Object.entries(e)[0] ?? [];
          return kind && typeof v === "string" && (v === "0" || semver.valid(v)) ? { kind, v } : null;
        })
        .filter((e): e is { kind: string; v: string } => e !== null)
        .sort((x, y) => cmp(x.v, y.v));
      let affected = false;
      for (const e of evs) {
        const c = cmp(version, e.v);
        if (e.kind === "introduced" && c >= 0) affected = true;
        else if (e.kind === "fixed" && c >= 0) affected = false;
        else if (e.kind === "last_affected" && c > 0) affected = false;
      }
      if (affected) return true;
    }
  }
  return false;
}
