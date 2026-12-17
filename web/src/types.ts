// API 응답 타입 (서버 src/api/schemas.ts 와 같은 모양)
export interface Pkg {
  name: string;
  version: string;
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
  url: string;
}
export interface PackageResult {
  name: string;
  version: string;
  state: "ok" | "vulnerable" | "failed" | "skipped";
  failureReasons: string[];
  vulns: Vuln[];
  activelyExploited: boolean;
  maxScore: number | null;
  deprecated: string | null;
  latest: string | null;
  recommended: string | null;
  recommendedKind: "fix_same_major" | "fix_major_change" | "same_major_latest" | "no_fix" | null;
  majorChange: boolean;
  noFixVulnIds: string[];
}
export interface FeedItem {
  id: number;
  type: "advisory" | "news";
  title: string;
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

export interface ProjectSummary {
  id: string;
  name: string;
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
