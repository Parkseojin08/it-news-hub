// API 응답 타입 (서버 src/api/schemas.ts 와 같은 모양)
export interface Placement {
  direct: { workspace: string; kind: "prod" | "dev" | "optional" | "peer" }[];
  parents: string[];
  /** 상위 패키지가 5개 이상일 때 빠진 것이 없다는 표시 (없으면 5개에서 잘린 예전 기록일 수 있다) */
  parentsAll?: boolean;
  ranges: string[];
  /** 이 설치본에 닿는 직접 의존성 이름 */
  roots: string[];
  devOnly: boolean;
  alias: string | null;
  /** 이 위치를 읽은 lock 의 패키지 관리자 (없으면 npm) */
  pm?: "npm" | "bun" | "yarn" | "yarn-berry" | "pnpm";
}
export interface Pkg {
  name: string;
  version: string;
  /** lock 파일에서 읽은 위치. 재점검 때 서버에 돌려보낸다 */
  via?: Placement;
}
export interface Vuln {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  score: number | null;
  scoreSource: "cvss_v3" | "severity_label" | "none";
  severityLabel: string | null;
  fixedVersions: string[];
  activelyExploited: boolean;
  malicious?: boolean;
  url: string;
}
export interface PackageResult {
  name: string;
  version: string;
  state: "ok" | "vulnerable" | "failed" | "skipped";
  failureReasons: string[];
  vulns: Vuln[];
  activelyExploited: boolean;
  /** 악성 코드가 들어간 배포판 */
  malicious?: boolean;
  maxScore: number | null;
  deprecated: string | null;
  latest: string | null;
  recommended: string | null;
  recommendedKind: "fix_same_major" | "fix_major_change" | "same_major_latest" | "no_fix" | null;
  majorChange: boolean;
  noFixVulnIds: string[];
  /** lock 위치. 없으면 고치는 명령어를 만들 수 없다 (lockfileVersion 1, 이 기능 전에 저장한 결과) */
  via?: Placement | null;
  /** 권장 버전이 상위 패키지 범위에 모두 듦 (npm update 로 충분) */
  fitsParents?: boolean | null;
  /** 이 버전이 들어 있는 lock 파일 경로들 (레포 프로젝트) */
  sources?: string[];
  /** lock 파일별 위치·범위 판단 (고치는 명령어를 그 파일 폴더 기준으로) */
  viaBySource?: Record<string, Placement>;
  fitsBySource?: Record<string, boolean | null>;
  /** 고친 버전이 지금 버전보다 높은 Node 를 요구할 때 */
  nodeNeed?: { version: string; requires: string; min: string };
}
export interface FeedItem {
  id: number;
  type: "advisory" | "news";
  title: string;
  /** 보안 권고의 한글 제목. 만들 수 없으면 null (원문만 보여준다) */
  titleKo?: string | null;
  link: string;
  source: string;
  publishedAt: string | null;
  areas: string[];
  packages: string[];
  myProject: boolean;
}
export interface SourceInfo {
  id: string;
  name: string;
  type: string;
  official: boolean;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface LockFileState {
  path: string;
  format: string | null;
  sha: string | null;
  /** 이 파일의 패키지 수 */
  packages: number | null;
  error: string | null;
  /** 같은 폴더에 package.json 이 있는지. 모르면 null 이거나 없음 */
  manifest?: boolean | null;
}
/** 레포 하나 = 프로젝트 하나, 그 안의 lock 파일 여러 개 */
export interface ProjectRepo {
  /** App 설치가 해제되면 null (동기화 멈춤) */
  installationId: number | null;
  repoId: number;
  fullName: string;
  branch: string;
  files: LockFileState[];
  syncedAt: string | null;
  error: string | null;
}
export interface GithubStatus {
  enabled: boolean;
  installUrl: string | null;
  authorizeUrl: string | null;
  installations: { installationId: number; accountLogin: string; accountType: string }[];
}
export interface GithubRepo {
  installationId: number;
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

export type PackageFileKind = "npm" | "yarn" | "pnpm" | "bun" | "bun-binary" | "manifest";
export interface PackageFolder {
  /** 레포 안 폴더 ("" = 루트) */
  dir: string;
  files: { path: string; name: string; kind: PackageFileKind; supported: boolean; suggested: boolean }[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** 연결된 GitHub 레포 (없으면 직접 올린 프로젝트) */
  repo?: ProjectRepo | null;
  /** 알림 메일 (null 이면 알림 꺼짐) */
  notifyEmail: string | null;
  updatedAt: string;
}
export interface ReportList {
  /** 서버에 메일 발송 서비스가 설정돼 있는지 (false 면 기록만 남는다) */
  mailConfigured: boolean;
  reports: {
    id: number;
    packageName: string;
    version: string;
    vulnIds: string[];
    recommended: string | null;
    /** new: 변경 필요로 바뀜, advisory: 이미 변경 필요인데 새 취약점, kev: 실제 공격 중으로 바뀜 */
    reason: "new" | "advisory" | "kev";
    exploited: boolean;
    malicious: boolean;
    state: "pending" | "sent" | "failed" | "off";
    attempts: number;
    createdAt: string;
    sentAt: string | null;
  }[];
}
export interface ProjectSaveResponse {
  project: ProjectSummary;
  results: PackageResult[];
  statuses: { name: string; version: string; status: "none" | "change_required" | "resolved" }[];
  skipped?: Pkg[];
}
