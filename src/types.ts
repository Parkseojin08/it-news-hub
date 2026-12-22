// 공통 타입. 저장하는 피드 항목은 제목, 링크, 출처, 게시 시각만 가진다 (본문 없음).

export type ItemType = "advisory" | "news";

/**
 * lock 파일에서 읽은 이 설치본의 위치. 고치는 명령어(직접 설치 / npm update / overrides)를 고르는 데 쓴다.
 * lockfileVersion 2 이상에서만 만든다.
 */
export interface Placement {
  /** 루트나 워크스페이스가 직접 선언한 의존성이면 그 자리 (workspace "" = 루트) */
  direct: { workspace: string; kind: "prod" | "dev" | "optional" | "peer" }[];
  /** 이 설치본을 쓰는 상위 패키지 이름 (최대 500개). 버전을 강제할 때 상위 패키지마다 키를 만든다 */
  parents: string[];
  /** 상위 패키지가 5개 이상일 때 하나도 빠지지 않았다는 표시. 없으면 5개에서 잘린 예전 기록일 수 있다 */
  parentsAll?: boolean;
  /** 상위 패키지들이 선언한 버전 범위 (중복 제거, 최대 50개) */
  ranges: string[];
  /** 이 설치본에 닿는 직접 의존성 이름 (자기가 직접 의존성이면 자기 포함, 최대 20개). 직접 의존성을 올리면 함께 바뀔 수 있다 */
  roots: string[];
  /** 개발용 의존성에서만 쓰임 (lock 의 dev: true) */
  devOnly: boolean;
  /** 별칭 설치("x": "npm:y@1")면 폴더 이름. 명령어를 만들지 않는다 */
  alias: string | null;
  /** 이 위치를 읽은 lock 의 패키지 관리자 (고치는 명령어 종류). 없으면 npm */
  pm?: "npm" | "bun" | "yarn" | "yarn-berry" | "pnpm";
}

export interface PackageRef {
  name: string;
  version: string;
  via?: Placement;
  /** 레포의 lock 파일 여러 개를 묶은 프로젝트: 이 버전이 들어 있는 lock 파일 경로들 */
  sources?: string[];
  /** lock 파일별 위치 (고치는 명령어를 그 파일 폴더 기준으로 만든다) */
  viaBySource?: Record<string, Placement>;
}

export interface AdvisoryRange {
  packageName: string;
  vulnerableRange: string;
}

export interface FeedItem {
  title: string;
  link: string;
  source: string; // config/sources.json 의 id
  publishedAt: string | null; // ISO 8601
  type: ItemType;
  /** 보안 권고만: 분류와 "내 프로젝트 해당" 대조용 식별 정보 (본문 아님) */
  advisory?: {
    advisoryId: string | null; // GHSA-..., KEV 는 CVE
    cveIds: string[];
    packages: string[]; // npm 패키지 이름
    /** GitHub 권고의 영향 범위 (">= 1.0.0, < 1.2.3"). 회원 프로젝트 대조 재시도에 쓴다 (D-21) */
    ranges?: AdvisoryRange[];
    /** 취약점 종류 번호 (CWE-79 등). 한글 제목에 쓴다 */
    cwes?: string[];
    /** CISA KEV 의 제조사·제품 이름. npm 권고는 packages 를 쓴다 */
    product?: string | null;
  };
}

export interface KevEntry {
  cveId: string;
  vendorProject: string;
  product: string;
  vulnerabilityName: string;
  dateAdded: string;
}

export interface VulnSummary {
  id: string;
  aliases: string[];
  summary: string; // 영어 원문 그대로
  details: string; // 영어 원문 그대로
  /** CVSS 점수. 계산할 수 없으면 null */
  score: number | null;
  /** score 가 어디서 왔는지 */
  scoreSource: "cvss_v3" | "severity_label" | "none";
  severityLabel: string | null;
  vector: string | null;
  /** 이 패키지에 대한 수정 버전들 */
  fixedVersions: string[];
  activelyExploited: boolean;
  /** 악성 코드가 들어간 배포판 (OSV MAL- 기록이나 CWE-506). 아니면 없다 */
  malicious?: boolean;
  url: string;
}

export type CheckState =
  | "ok" // 점검 완료, 취약점 없음
  | "vulnerable" // 점검 완료, 취약점 있음
  | "failed" // OSV 또는 npm 조회 실패. "문제 없음"으로 보지 않는다
  | "skipped"; // 레지스트리 정확 버전이 아님 (git, file, link 등)

/** 고치는 명령어로 설치될 버전이 지금 버전보다 높은 Node 를 요구할 때 */
export interface NodeNeed {
  /** 설치될 버전 */
  version: string;
  /** 그 버전의 engines.node 원문 */
  requires: string;
  /** 허용하는 가장 낮은 Node 버전 */
  min: string;
}

/** 이미 알고 있는 취약점의 번호와 별칭 */
export interface KnownVulns {
  ids: string[];
  /** 그중 "실제 공격 중"으로 알던 것 */
  kev: string[];
}

export interface PackageResult {
  name: string;
  version: string;
  state: CheckState;
  failureReasons: string[];
  vulns: VulnSummary[];
  activelyExploited: boolean;
  /** 악성 배포판이면 true (아니면 없다) */
  malicious?: boolean;
  maxScore: number | null;
  deprecated: string | null; // deprecated 메시지 (원문)
  latest: string | null;
  recommended: string | null;
  recommendedKind:
    | "fix_same_major"
    | "fix_major_change"
    | "same_major_latest"
    | "no_fix"
    | null;
  majorChange: boolean;
  /** 수정 버전이 없는 취약점 ID */
  noFixVulnIds: string[];
  /** lock 파일에서 읽은 위치. 모르면 null, 이 기능 전에 저장한 결과에는 없다 */
  via?: Placement | null;
  /** 권장 버전이 상위 패키지들의 선언 범위에 모두 드는지. 그러면 npm update 로 충분하다. 모르면 null */
  fitsParents?: boolean | null;
  /** 이 버전이 들어 있는 lock 파일 경로들 (레포 프로젝트) */
  sources?: string[];
  viaBySource?: Record<string, Placement>;
  /** lock 파일별 fitsParents */
  fitsBySource?: Record<string, boolean | null>;
  /** 확인 실패일 때만: 마지막으로 성공한 점검이 알던 취약점. 다음 점검에서 새로 나온 것만 알리려고 이어 둔다 */
  known?: KnownVulns;
  /** 취약점이 있고 고친 버전이 더 높은 Node 를 요구할 때만 있다 */
  nodeNeed?: NodeNeed;
}

export type ResultStatus = "none" | "change_required" | "resolved";
