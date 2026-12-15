import { createHash } from "node:crypto";
import semver from "semver";
import type { Project, Repo } from "./db/repo";
import { scanPackages, type ScanDeps } from "./scan";
import { applyResults, type Transition } from "./status";
import type { PackageRef } from "./types";

export function reportDedupKey(projectId: string, t: Transition): string {
  const ids = t.result.vulns.map((v) => v.id).sort().join(",");
  return createHash("sha256").update(`${projectId}|${t.packageName}|${t.version}|${ids}`).digest("hex");
}

/** 회원이 lock 파일을 처음 올리거나 다시 올렸을 때 */
export async function saveProjectLock(
  repo: Repo,
  project: Project,
  pkgs: PackageRef[],
  scan: Omit<ScanDeps, "kevLookup">,
  opts: { reupload: boolean },
  now = new Date().toISOString(),
) {
  const prev = await repo.getCheckResults(project.id);
  const results = await scanPackages(pkgs, { ...scan, kevLookup: (c) => repo.kevLookup(c) });
  const { rows } = applyResults(project.id, prev, results, { reupload: opts.reupload, now });
  await repo.replaceDependencies(project.id, pkgs);
  for (const r of rows) await repo.upsertCheckResult(r);
  await repo.deleteCheckResultsExcept(project.id, pkgs.map((p) => `${p.name}@${p.version}`));
  return { results, statuses: rows.map((r) => ({ name: r.packageName, version: r.installedVersion, status: r.status })) };
}

/** GitHub 형식 범위(">= 1.0.0, < 1.2.3")가 버전에 해당하는지 */
export function rangeMatches(range: string, version: string): boolean {
  const normalized = range.split(",").map((s) => s.trim().replace(/^=\s*/, "").replace(/\s+/g, "")).join(" ");
  return semver.validRange(normalized) !== null && semver.satisfies(version, normalized, { includePrerelease: true });
}

/**
 * 수집할 때마다 새 권고를 회원 프로젝트와 대조한다 (명세 6, 7).
 * - 권고가 프로젝트의 패키지·버전에 해당하면 "내 프로젝트 해당"으로 표시한다.
 * - 해당 프로젝트의 그 패키지 점검 결과를 다시 계산한다.
 * - 결과가 "변경 필요"로 바뀌면 보고 기록을 만든다 (발송은 reporter 가 한다).
 */
export async function matchNewAdvisories(
  repo: Repo,
  advisories: { id: number; packages: string[]; ranges: { packageName: string; vulnerableRange: string }[] }[],
  scan: Omit<ScanDeps, "kevLookup">,
  now = new Date().toISOString(),
): Promise<{ matched: number; reportsCreated: number; recomputed: number }> {
  const names = [...new Set(advisories.flatMap((a) => a.packages))].sort();
  if (names.length === 0) return { matched: 0, reportsCreated: 0, recomputed: 0 };
  const uses = await repo.findProjectsUsingPackages(names);

  const toRecompute = new Map<string, Map<string, PackageRef>>(); // projectId -> name@version -> ref
  let matched = 0;
  for (const a of advisories) {
    for (const u of uses) {
      if (!a.packages.includes(u.name)) continue;
      const ranges = a.ranges.filter((r) => r.packageName === u.name);
      // 범위 정보가 없으면 패키지 이름만으로 다시 계산 대상에 넣되 "해당" 표시는 하지 않는다
      const hit = ranges.some((r) => rangeMatches(r.vulnerableRange, u.version));
      if (hit) {
        await repo.markAdvisoryMatch(a.id, u.projectId);
        matched++;
      }
      if (hit || ranges.length === 0) {
        if (!toRecompute.has(u.projectId)) toRecompute.set(u.projectId, new Map());
        toRecompute.get(u.projectId)!.set(`${u.name}@${u.version}`, { name: u.name, version: u.version });
      }
    }
  }

  let reportsCreated = 0;
  let recomputed = 0;
  for (const [projectId, refs] of [...toRecompute.entries()].sort()) {
    const project = await repo.getProject(projectId);
    if (!project) continue;
    const pkgs = [...refs.values()];
    const prev = await repo.getCheckResults(projectId);
    const results = await scanPackages(pkgs, { ...scan, kevLookup: (c) => repo.kevLookup(c) });
    const { rows, transitions } = applyResults(projectId, prev, results, { reupload: false, now });
    for (const r of rows) await repo.upsertCheckResult(r);
    recomputed += rows.length;
    for (const t of transitions.filter((t) => t.to === "change_required")) {
      const rec = await repo.createReport({
        projectId,
        packageName: t.packageName,
        dedupKey: reportDedupKey(projectId, t),
        toEmail: project.notifyEmail,
        payload: {
          projectName: project.name,
          packageName: t.packageName,
          version: t.version,
          vulnIds: t.result.vulns.map((v) => v.id).sort(),
          recommended: t.result.recommended,
        },
      });
      if (rec) reportsCreated++;
    }
  }
  return { matched, reportsCreated, recomputed };
}
