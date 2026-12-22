import type { FindingReason } from "../status";
import type { FeedItem, KevEntry, PackageRef, PackageResult, ResultStatus, AdvisoryRange } from "../types";

export interface StoredFeedItem extends FeedItem {
  id: number;
  collectedAt: string;
}

/** 피드 정렬 키: 게시 시각(없으면 저장 시각, 밀리초) 내림차순 → 유형 순위(advisory 1, news 0) → id 내림차순 */
export interface FeedCursor {
  at: string; // ISO, 밀리초
  rank: number;
  id: number;
}
export const typeRank = (t: "advisory" | "news") => (t === "advisory" ? 1 : 0);
export const sortAtOf = (f: { publishedAt: string | null; collectedAt: string }) =>
  new Date(f.publishedAt ?? f.collectedAt).toISOString();
/** a 가 b 보다 목록에서 뒤에 오면 true */
export function isAfter(a: FeedCursor, b: FeedCursor): boolean {
  if (a.at !== b.at) return a.at < b.at;
  if (a.rank !== b.rank) return a.rank < b.rank;
  return a.id < b.id;
}

export interface SourceStatus {
  sourceId: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

/** 레포 프로젝트에 묶인 lock 파일 하나의 상태 (내용은 저장하지 않는다) */
export interface LockFileState {
  path: string;
  format: string | null;
  /** 마지막으로 읽은 blob sha */
  sha: string | null;
  /** 이 파일의 패키지 수 */
  packages: number | null;
  error: string | null;
  /** 같은 폴더에 package.json 이 있는지. 없으면 고치는 명령어를 만들지 않는다. 모르면(예전 기록, 잘린 파일 목록) null·없음 */
  manifest?: boolean | null;
}

export interface RepoSyncRecord {
  at: string;
  error: string | null;
  files?: LockFileState[];
  branch?: string;
  fullName?: string;
}

/** 프로젝트에 연결된 GitHub 레포. 레포 하나 = 프로젝트 하나, 그 안의 lock 파일 여러 개 */
export interface ProjectRepoLink {
  installationId: number | null; // App 설치가 해제되면 null (동기화 멈춤)
  repoId: number;
  fullName: string;
  branch: string;
  files: LockFileState[];
  syncedAt: string | null;
  error: string | null;
}
export interface ProjectRepoInput {
  installationId: number;
  repoId: number;
  fullName: string;
  branch: string;
  paths: string[];
}

export interface Project {
  id: string;
  userId: string;
  name: string;
  notifyEmail: string | null;
  createdAt: string;
  updatedAt: string;
  repo: ProjectRepoLink | null;
}

export interface GithubInstallationRow {
  installationId: number;
  accountLogin: string;
  accountType: string;
}

export interface StoredCheckResult {
  projectId: string;
  packageName: string;
  installedVersion: string;
  status: ResultStatus;
  /** 마지막 점검 결과 전체 (화면 표시용). 설명은 OSV 원문. */
  result: PackageResult;
  /** "변경 필요" 로 바뀐 시점의 권장 버전 (해결 판정 기준) */
  requiredVersion: string | null;
  checkedAt: string;
}

export type ReportState = "pending" | "sent" | "failed";
export interface ReportRecord {
  id: number;
  projectId: string;
  packageName: string;
  /** 같은 내용 중복 발송 방지 키 (projects.ts 의 reportDedupKey) */
  dedupKey: string;
  toEmail: string | null;
  payload: {
    projectName: string;
    packageName: string;
    version: string;
    vulnIds: string[];
    recommended: string | null;
    /** 알리는 이유 (status.ts 의 FindingReason). 예전 기록에는 없고, 그때는 모두 "new" 였다 */
    reason?: FindingReason;
    /** 알리는 취약점 가운데 실제 공격 중인 것이 있다 */
    exploited?: boolean;
    malicious?: boolean;
  };
  state: ReportState;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

/** 회원 프로젝트와 대조를 기다리는 권고 (H-5). 대조가 확인될 때까지 수집마다 다시 시도한다 */
export interface PendingAdvisory {
  id: number;
  advisoryId: string | null;
  packages: string[];
  ranges: AdvisoryRange[];
  attempts: number;
}

export interface Repo {
  // 피드
  /** 링크가 이미 있으면 저장하지 않는다. 새로 저장된 항목만 돌려준다. */
  insertFeedItems(items: FeedItem[]): Promise<StoredFeedItem[]>;
  /** 정렬 키 순서. cursor 가 있으면 그보다 뒤의 항목만 */
  listFeedItems(q: { type?: "advisory" | "news"; limit: number; cursor?: FeedCursor }): Promise<StoredFeedItem[]>;

  // KEV
  replaceKev(entries: KevEntry[]): Promise<void>;
  kevLookup(cveIds: string[]): Promise<Set<string>>;

  // 출처 상태
  getSourceStatuses(): Promise<Map<string, SourceStatus>>;
  /**
   * 이름 있는 임대(lease). 다른 인스턴스가 같은 이름을 잡고 있으면 false (리뷰 LOW: 인스턴스가 둘이어도 수집은 하나만).
   * ttlSec 이 지나면 잡은 쪽이 죽었어도 풀린 것으로 본다.
   */
  acquireLease(name: string, ttlSec: number): Promise<boolean>;
  releaseLease(name: string): Promise<void>;
  recordSourceAttempt(sourceId: string, at: string, error: string | null): Promise<void>;

  // 회원 프로젝트
  createProject(p: { userId: string; name: string; notifyEmail: string | null }): Promise<Project>;
  listProjects(userId: string): Promise<Project[]>;
  getProject(id: string): Promise<Project | null>;
  /** 프로젝트와 의존성·점검 결과·해당 표시·보고 기록을 함께 지운다 */
  deleteProject(id: string): Promise<void>;
  /** 이름·알림 메일 바꾸기 (주지 않은 값은 그대로). 없는 프로젝트면 null */
  updateProject(id: string, patch: { name?: string; notifyEmail?: string | null }): Promise<Project | null>;
  replaceDependencies(projectId: string, deps: PackageRef[]): Promise<void>;

  // GitHub 레포 연결
  /** 이 회원의 설치 목록을 GitHub 에서 확인한 목록으로 바꾼다 */
  replaceGithubInstallations(userId: string, list: GithubInstallationRow[]): Promise<void>;
  listGithubInstallations(userId: string): Promise<GithubInstallationRow[]>;
  /** App 설치 해제 (웹훅): 확인 기록을 지우고 연결된 프로젝트의 동기화를 멈춘다 */
  removeGithubInstallation(installationId: number, reason: string): Promise<void>;
  /** 레포 연결·해제 (null 이면 해제). 같은 회원의 다른 프로젝트가 이 레포를 이미 쓰면 code "23505" 오류를 던진다 */
  setProjectRepo(projectId: string, link: ProjectRepoInput | null): Promise<void>;
  /** 동기화 결과 기록. files·branch·fullName 은 주지 않으면 그대로 둔다 (기본 브랜치·레포 이름이 바뀌었을 때만 준다) */
  recordRepoSync(projectId: string, r: RepoSyncRecord): Promise<void>;
  /** 동기화할 연결 프로젝트 (오래 확인하지 않은 것부터). 레포를 주면 그 레포만 */
  listLinkedProjects(q: { limit: number; installationId?: number; repoId?: number }): Promise<Project[]>;
  getDependencies(projectId: string): Promise<PackageRef[]>;
  /** 패키지 이름으로 해당 패키지를 쓰는 회원 프로젝트 찾기 */
  findProjectsUsingPackages(names: string[]): Promise<{ projectId: string; name: string; version: string }[]>;

  getCheckResults(projectId: string): Promise<StoredCheckResult[]>;
  /**
   * 프로젝트 점검 상태를 한 트랜잭션으로 저장한다 (리뷰 M).
   * deps 가 있으면 의존성을 바꾸고, rows 를 일괄 upsert 하고, keepKeys("name@version")가 있으면 그 밖의 결과를 지운다.
   */
  saveProjectState(projectId: string, state: { deps?: PackageRef[]; rows: StoredCheckResult[]; keepKeys?: string[] }): Promise<void>;
  upsertCheckResult(r: StoredCheckResult): Promise<void>;
  /** keys: "name@version" 목록. 그 밖의 결과 행은 지운다 */
  deleteCheckResultsExcept(projectId: string, keys: string[]): Promise<void>;

  /** 권고-프로젝트 해당 표시 */
  markAdvisoryMatch(feedItemId: number, projectId: string): Promise<void>;
  /** 대조 대기 권고 (오래된 것부터) */
  listPendingAdvisoryMatches(limit: number): Promise<PendingAdvisory[]>;
  /** 대조 시도 1회 기록. done 이면 대기에서 뺀다 */
  finishAdvisoryMatch(id: number, done: boolean): Promise<void>;
  listAdvisoryMatches(userId: string): Promise<Set<number>>;

  // 보고 기록
  /** dedupKey 가 이미 있으면 만들지 않고 null */
  /** "변경 필요" 결과 가운데, 취약점의 CVE 가 KEV 사본에 있는데 아직 "실제 공격 중"으로 표시하지 않은 것 */
  listNewlyExploited(): Promise<StoredCheckResult[]>;
  /** 읽은 뒤 바뀌지 않았을 때만(checkedAt 이 같을 때만) 결과를 바꾼다. 바꿨으면 true */
  replaceResultIfSame(row: StoredCheckResult): Promise<boolean>;
  createReport(r: Omit<ReportRecord, "id" | "state" | "attempts" | "lastError" | "createdAt" | "sentAt">): Promise<ReportRecord | null>;
  /** 아직 보내지 못했고 시도 횟수가 maxAttempts 미만인 기록 */
  listUnsentReports(maxAttempts: number): Promise<ReportRecord[]>;
  markReport(id: number, state: ReportState, error: string | null, at: string): Promise<void>;
  /** 프로젝트의 보고 기록 (최근 것부터) */
  listReports(projectId: string, limit: number): Promise<ReportRecord[]>;
}
