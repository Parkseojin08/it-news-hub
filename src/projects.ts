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
 *   프로젝트별로 상태를 다시 계산한다. "변경 필요"로 바뀌면 보고 기록을 만든다.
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
    const { rows, transitions } = applyResults(projectId, prev, mine, { reupload: false, now, currentKeys });
    await repo.saveProjectState(projectId, { rows });
    out.recomputed += rows.length;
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
      if (rec) out.reportsCreated++;
    }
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
