import { cvss3BaseScore, labelScore } from "./cvss";
import type { FetchLike } from "./http";
import { nodeNeed } from "./nodeEngine";
import { fetchNpmInfos, type NpmConfig, defaultNpmConfig } from "./npmRegistry";
import {
  defaultOsvConfig,
  fixedVersionsFor,
  isAffectedBy,
  isMaliciousVuln,
  osvGetVulns,
  osvQueryBatch,
  type OsvConfig,
  type OsvVulnRecord,
} from "./osv";
import { fitsBySource, fitsRanges } from "./placement";
import { recommend } from "./recommend";
import { sortResults } from "./sort";
import type { PackageRef, PackageResult, VulnSummary } from "./types";

export interface ScanDeps {
  fetch: FetchLike;
  /** KEV 사본에 있는 CVE 중 주어진 것들을 돌려준다 (DB 읽기 전용) */
  kevLookup: (cveIds: string[]) => Promise<Set<string>>;
  osv?: OsvConfig;
  npm?: NpmConfig;
}

export function summarizeVuln(rec: OsvVulnRecord, pkgName: string, kev: Set<string>): VulnSummary {
  const aliases = [...(rec.aliases ?? [])].sort();
  let score: number | null = null;
  let vector: string | null = null;
  let scoreSource: VulnSummary["scoreSource"] = "none";
  for (const s of rec.severity ?? []) {
    if (s.type === "CVSS_V3" && typeof s.score === "string") {
      const v = cvss3BaseScore(s.score);
      if (v !== null) {
        score = v;
        vector = s.score;
        scoreSource = "cvss_v3";
        break;
      }
    }
  }
  const severityLabel =
    typeof rec.database_specific?.severity === "string" ? rec.database_specific.severity : null;
  if (score === null) {
    const ls = labelScore(severityLabel);
    if (ls !== null) {
      score = ls;
      scoreSource = "severity_label";
    }
    vector = rec.severity?.[0]?.score ?? null;
  }
  const cves = [rec.id, ...aliases].filter((a) => a.startsWith("CVE-"));
  return {
    id: rec.id,
    aliases,
    summary: rec.summary ?? "",
    details: rec.details ?? "",
    score,
    scoreSource,
    severityLabel,
    vector,
    fixedVersions: fixedVersionsFor(rec, pkgName),
    activelyExploited: cves.some((c) => kev.has(c)),
    ...(isMaliciousVuln(rec) ? { malicious: true } : {}),
    url: `https://osv.dev/vulnerability/${encodeURIComponent(rec.id)}`,
  };
}

function emptyResult(p: PackageRef): PackageResult {
  return {
    name: p.name,
    version: p.version,
    state: "ok",
    failureReasons: [],
    vulns: [],
    activelyExploited: false,
    maxScore: null,
    deprecated: null,
    latest: null,
    recommended: null,
    recommendedKind: null,
    majorChange: false,
    noFixVulnIds: [],
    via: p.via ?? null,
    fitsParents: null,
    ...(p.sources ? { sources: p.sources } : {}),
    ...(p.viaBySource ? { viaBySource: p.viaBySource } : {}),
  };
}

/**
 * 의존성 목록을 점검한다. OSV 와 npm 은 매번 조회하고 저장하지 않는다.
 * 이 함수는 어떤 저장소에도 쓰지 않는다 (비회원 점검은 서버에 남지 않는다).
 */
export async function scanPackages(pkgs: PackageRef[], deps: ScanDeps): Promise<PackageResult[]> {
  const osvCfg = deps.osv ?? defaultOsvConfig;
  const npmCfg = deps.npm ?? defaultNpmConfig;

  const [batch, npmInfos] = await Promise.all([
    osvQueryBatch(pkgs, deps.fetch, osvCfg),
    fetchNpmInfos(
      pkgs.map((p) => p.name),
      deps.fetch,
      npmCfg,
    ),
  ]);

  const allIds = batch.flatMap((b) => (b.ok ? b.vulnIds : []));
  const details = await osvGetVulns(allIds, deps.fetch, osvCfg);

  const cveSet = new Set<string>();
  for (const d of details.values()) {
    if ("error" in d) continue;
    for (const a of [d.id, ...(d.aliases ?? [])]) if (a.startsWith("CVE-")) cveSet.add(a);
  }
  let kev = new Set<string>();
  let kevError: string | null = null;
  try {
    kev = await deps.kevLookup([...cveSet].sort());
  } catch (e) {
    console.error("[scan] KEV 사본 조회 실패:", e);
    kevError = "KEV 사본 조회 실패 (잠시 뒤 다시 점검해 주세요)"; // DB 오류 원문은 응답에 넣지 않는다
  }

  const results = pkgs.map((p, i) => {
    const r = emptyResult(p);
    const b = batch[i]!;
    const info = npmInfos.get(p.name);

    if (!b.ok) r.failureReasons.push(b.error);
    if (!info || "error" in info) r.failureReasons.push(info ? info.error : "npm 정보 없음");
    if (kevError) r.failureReasons.push(kevError);

    if (b.ok) {
      for (const id of b.vulnIds) {
        const d = details.get(id);
        if (!d || "error" in d) {
          r.failureReasons.push(d ? d.error : `OSV 상세 없음 (${id})`);
          continue;
        }
        r.vulns.push(summarizeVuln(d, p.name, kev));
      }
    }
    r.vulns.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.id < b.id ? -1 : 1));
    r.activelyExploited = r.vulns.some((v) => v.activelyExploited);
    if (r.vulns.some((v) => v.malicious)) r.malicious = true;
    r.maxScore = r.vulns.reduce<number | null>(
      (m, v) => (v.score === null ? m : m === null ? v.score : Math.max(m, v.score)),
      null,
    );

    if (info && !("error" in info)) {
      r.latest = info.latest;
      r.deprecated = info.deprecated[p.version] ?? null;
      if (r.failureReasons.length === 0) {
        // 권장 후보가 다른 취약점의 영향 범위에 다시 드는지 OSV ranges 로 확인한다
        const withRanges = r.vulns.map((v) => {
          const recd = details.get(v.id);
          return {
            id: v.id,
            fixedVersions: v.fixedVersions,
            malicious: v.malicious,
            affects: recd && !("error" in recd) ? (ver: string) => isAffectedBy(recd, p.name, ver) : undefined,
          };
        });
        const rec = recommend(p.version, withRanges, info);
        r.recommended = rec.recommended;
        r.recommendedKind = rec.recommendedKind;
        r.majorChange = rec.majorChange;
        r.noFixVulnIds = rec.noFixVulnIds;
        const need = r.vulns.length > 0 && r.recommended ? nodeNeed(p.version, r.recommended, info) : null;
        if (need) r.nodeNeed = need;
        r.fitsParents = r.via ? fitsRanges(r.recommended, r.via.ranges) : null;
        if (r.viaBySource) r.fitsBySource = fitsBySource(r.recommended, r.viaBySource);
      }
    }

    r.state = r.failureReasons.length > 0 ? "failed" : r.vulns.length > 0 ? "vulnerable" : "ok";
    return r;
  });

  return sortResults(results);
}
