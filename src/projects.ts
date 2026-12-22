import { createHash } from "node:crypto";
import semver from "semver";
import type { Project, Repo, StoredCheckResult } from "./db/repo";
import { scanPackages, type ScanDeps } from "./scan";
import { applyResults, type Finding } from "./status";
import type { PackageRef } from "./types";

/**
 * 같은 알림을 한 번만 만드는 키. since(비교한 직전 결과의 시각)를 넣어,
 * 같은 결과를 두 번 계산해도 하나만 남고, 고쳤다가 나중에 되돌린 것은 다시 알린다
 */
export function reportDedupKey(projectId: string, f: Finding, since: string): string {
  return createHash("sha256").update([projectId, f.reason, f.packageName, f.version, f.vulnIds.join(","), since].join("|")).digest("hex");
}

/** 알릴 일을 보고 기록으로 남긴다. 메일은 수집할 때 보낸다 (report/reporter.ts). 새로 만든 수를 돌려준다 */
async function reportFindings(repo: Repo, project: Project, prev: StoredCheckResult[], findings: Finding[]): Promise<number> {
  const since = prev.reduce((max, r) => (r.checkedAt > max ? r.checkedAt : max), "");
  let created = 0;
  for (const f of findings) {
    const about = f.result.vulns.filter((v) => f.vulnIds.includes(v.id));
    const rec = await repo.createReport({
      projectId: project.id,
      packageName: f.packageName,
      dedupKey: reportDedupKey(project.id, f, since),
      toEmail: project.notifyEmail,
      payload: {
        projectName: project.name,
        packageName: f.packageName,
        version: f.version,
        vulnIds: f.vulnIds,
        recommended: f.result.recommended,
        reason: f.reason,
        ...(about.some((v) => v.activelyExploited) ? { exploited: true } : {}),
        ...(about.some((v) => v.malicious) ? { malicious: true } : {}),
      },
    });
    if (rec) created++;
  }
  return created;
}

/**
 * 회원이 lock 파일을 처음 올리거나 다시 올렸을 때, 레포를 동기화했을 때.
 * report: 회원이 화면을 보고 있지 않은 동기화(push, 예약 수집)면 새로 생긴 문제를 메일로 알린다. 직접 올리거나 다시 점검하면 화면에 바로 나오므로 알리지 않는다
 */
export async function saveProjectLock(
  repo: Repo,
  project: Project,
  pkgs: PackageRef[],
  scan: Omit<ScanDeps, "kevLookup">,
  opts: { reupload: boolean; report?: boolean },
  now = new Date().toISOString(),
) {
  const prev = await repo.getCheckResults(project.id);
  const results = await scanPackages(pkgs, { ...scan, kevLookup: (c) => repo.kevLookup(c) });
  const { rows, findings } = applyResults(project.id, prev, results, { reupload: opts.reupload, now });
  // 비교할 직전 결과가 없으면(첫 점검) 전부 새것이라 알리지 않는다.
  // 저장보다 먼저 기록한다. 저장이 실패하면 다음에 같은 키로 다시 계산돼 중복되지 않고, 반대로 하면 알림을 잃는다
  if (opts.report && prev.length > 0) await reportFindings(repo, project, prev, findings);
  // 의존성 교체·결과 저장·지난 결과 삭제를 한 트랜잭션으로 (외부 조회인 점검은 트랜잭션 밖에서 먼저 한다)
  await repo.saveProjectState(project.id, { deps: pkgs, rows, keepKeys: pkgs.map((p) => `${p.name}@${p.version}`) });
  return { results, statuses: rows.map((r) => ({ name: r.packageName, version: r.installedVersion, status: r.status })) };
}

/** GitHub 형식 범위(">= 1.0.0, < 1.2.3")가 버전에 해당하는지 */
export function rangeMatches(range: string, version: string): boolean {
  const normalized = range.split(",").map((s) => s.trim().replace(/^=\s*/, "").replace(/\s+/g, "")).join(" ");
  return semver.validRange(normalized) !== null && semver.satisfies(version, normalized, { includePrerelease: true });
}

/** 대조 재시도 상한: 30분 주기면 약 하루. 넘으면 대기에서 빼고 결과에 남긴다 */
export const MAX_MATCH_ATTEMPTS = 48;

/**
 * 수집할 때마다 "대조 대기" 권고를 회원 프로젝트와 대조한다 (명세 6, 7, 리뷰 H-5).
 * - 권고의 영향 범위에 프로젝트의 패키지·버전이 들면 "내 프로젝트 해당"으로 표시한다.
 * - 해당하는 name@version 을 모든 프로젝트에서 모아 한 번만 다시 점검하고(같은 패키지를 반복 조회하지 않음),
 *   프로젝트별로 상태를 다시 계산한다. "변경 필요"로 바뀌거나 이미 "변경 필요"인 패키지에 새 취약점이 나오면 보고 기록을 만든다.
 * - 재점검이 실패했거나 OSV 결과에 그 권고가 아직 없으면 대기에 남겨 다음 수집 때 다시 시도한다.
 *   권고가 어느 프로젝트에도 해당하지 않으면 바로 끝낸다.
 */
export async function matchPendingAdvisories(
  repo: Repo,
  scan: Omit<ScanDeps, "kevLookup">,
  now = new Date().toISOString(),
  limit = 200,
): Promise<{ matched: number; reportsCreated: number; recomputed: number; pending: number; givenUp: number }> {
  const advisories = await repo.listPendingAdvisoryMatches(limit);
  const out = { matched: 0, reportsCreated: 0, recomputed: 0, pending: 0, givenUp: 0 };
  if (advisories.length === 0) return out;

  const names = [...new Set(advisories.flatMap((a) => a.packages))].sort();
  const uses = names.length ? await repo.findProjectsUsingPackages(names) : [];

  // 권고별로 해당하는 (프로젝트, name@version)
  const hitsByAdvisory = new Map<number, { projectId: string; ref: PackageRef }[]>();
  const refs = new Map<string, PackageRef>();
  for (const a of advisories) {
    const hits: { projectId: string; ref: PackageRef }[] = [];
    for (const u of uses) {
      if (!a.packages.includes(u.name)) continue;
      const ranges = a.ranges.filter((r) => r.packageName === u.name);
      if (!ranges.some((r) => rangeMatches(r.vulnerableRange, u.version))) continue;
      hits.push({ projectId: u.projectId, ref: { name: u.name, version: u.version } });
      refs.set(`${u.name}@${u.version}`, { name: u.name, version: u.version });
    }
    hitsByAdvisory.set(a.id, hits);
    for (const h of hits) {
      await repo.markAdvisoryMatch(a.id, h.projectId);
      out.matched++;
    }
  }

  // 모든 프로젝트에서 모은 name@version 을 한 번만 점검한다
  const results = refs.size ? await scanPackages([...refs.values()], { ...scan, kevLookup: (c) => repo.kevLookup(c) }) : [];
  const byKey = new Map(results.map((r) => [`${r.name}@${r.version}`, r]));

  const projectIds = [...new Set([...hitsByAdvisory.values()].flatMap((h) => h.map((x) => x.projectId)))].sort();
  for (const projectId of projectIds) {
    const project = await repo.getProject(projectId);
    if (!project) continue;
    const keys = new Set(
      [...hitsByAdvisory.values()].flatMap((h) => h.filter((x) => x.projectId === projectId).map((x) => `${x.ref.name}@${x.ref.version}`)),
    );
    const mine = [...keys].map((k) => byKey.get(k)).filter((r): r is NonNullable<typeof r> => !!r);
    const prev = await repo.getCheckResults(projectId);
    const currentKeys = new Set((await repo.getDependencies(projectId)).map((d) => `${d.name}@${d.version}`));
    const { rows, findings } = applyResults(projectId, prev, mine, { reupload: false, now, currentKeys });
    out.reportsCreated += await reportFindings(repo, project, prev, findings);
    await repo.saveProjectState(projectId, { rows });
    out.recomputed += rows.length;
  }

  // 대조가 확인된 권고는 대기에서 뺀다
  for (const a of advisories) {
    const hits = hitsByAdvisory.get(a.id) ?? [];
    const confirmed = hits.every((h) => {
      const r = byKey.get(`${h.ref.name}@${h.ref.version}`);
      if (!r || r.state === "failed") return false;
      // 권고 ID 가 없으면(KEV 등) 재점검 성공만으로 끝낸다
      return !a.advisoryId || r.vulns.some((v) => v.id === a.advisoryId || v.aliases.includes(a.advisoryId!));
    });
    const giveUp = !confirmed && a.attempts + 1 >= MAX_MATCH_ATTEMPTS;
    await repo.finishAdvisoryMatch(a.id, confirmed || giveUp);
    if (giveUp) out.givenUp++;
    else if (!confirmed) out.pending++;
  }
  return out;
}

/**
 * 나중에 KEV(실제 공격 중) 목록에 오른 취약점을 저장된 결과에 표시하고 알린다.
 * 점검할 때 본 KEV 사본은 그때 것이라, 사본을 새로 받을 때마다 저장된 결과와 다시 맞춘다 (외부 조회 없음).
 */
export async function flagNewlyExploited(repo: Repo): Promise<{ flagged: number; reportsCreated: number }> {
  const out = { flagged: 0, reportsCreated: 0 };
  const rows = await repo.listNewlyExploited();
  if (rows.length === 0) return out;
  const kev = await repo.kevLookup([...new Set(rows.flatMap((r) => r.result.vulns.flatMap((v) => [v.id, ...v.aliases])))].filter((id) => id.startsWith("CVE-")));
  for (const row of rows) {
    const project = await repo.getProject(row.projectId);
    if (!project) continue;
    const hit = row.result.vulns.filter((v) => !v.activelyExploited && [v.id, ...v.aliases].some((id) => kev.has(id)));
    const known = row.result.known;
    const ids = hit.flatMap((v) => [v.id, ...v.aliases]);
    const result = {
      ...row.result,
      activelyExploited: true,
      vulns: row.result.vulns.map((v) => (hit.includes(v) ? { ...v, activelyExploited: true } : v)),
      // 확인 실패로 남은 결과면, 다음 점검에서 같은 것을 또 알리지 않게 아는 것에 더한다
      ...(known ? { known: { ids: [...known.ids, ...ids], kev: [...known.kev, ...ids] } } : {}),
    };
    const fresh = hit.filter((v) => ![v.id, ...v.aliases].some((id) => known?.kev.includes(id)));
    if (fresh.length) {
      const vulnIds = fresh.map((v) => v.id).sort();
      out.reportsCreated += await reportFindings(repo, project, [row], [{ packageName: row.packageName, version: row.installedVersion, reason: "kev", vulnIds, result }]);
    }
    if (await repo.replaceResultIfSame({ ...row, result })) out.flagged++;
  }
  return out;
}
