// 공통 타입. 저장하는 피드 항목은 제목, 링크, 출처, 게시 시각만 가진다 (본문 없음).

export type ItemType = "advisory" | "news";

export interface PackageRef {
  name: string;
  version: string;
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
  url: string;
}

export type CheckState =
  | "ok" // 점검 완료, 취약점 없음
  | "vulnerable" // 점검 완료, 취약점 있음
  | "failed" // OSV 또는 npm 조회 실패. "문제 없음"으로 보지 않는다
  | "skipped"; // 레지스트리 정확 버전이 아님 (git, file, link 등)

export interface PackageResult {
  name: string;
  version: string;
  state: CheckState;
  failureReasons: string[];
  vulns: VulnSummary[];
  activelyExploited: boolean;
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
}

export type ResultStatus = "none" | "change_required" | "resolved";
