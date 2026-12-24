import { z } from "@hono/zod-openapi";
import { MAX_PACKAGES } from "../lockfile";
import { MAX_PARENTS } from "../placement";

// OpenAPI 문서와 요청 검증에 함께 쓰는 스키마.
// RSSHub lib/api 처럼 라우트마다 createRoute 로 정의하고 /api/openapi.json 으로 문서를 만든다.

export const ErrorSchema = z
  .object({
    error: z.string().openapi({ example: "로그인이 필요합니다" }),
    code: z.enum(["not_json", "package_json", "not_lockfile", "too_many"]).optional().openapi({ description: "lock 파일 거부 이유 (422)" }),
  })
  .openapi("Error");

export const PlacementSchema = z
  .object({
    direct: z
      .array(z.object({ workspace: z.string().max(300), kind: z.enum(["prod", "dev", "optional", "peer"]) }))
      .max(200)
      .openapi({ description: "루트(\"\")나 워크스페이스가 직접 선언한 자리" }),
    parents: z.array(z.string().max(214)).max(MAX_PARENTS).openapi({ description: "이 설치본을 쓰는 상위 패키지" }),
    parentsAll: z.boolean().optional().openapi({ description: "상위 패키지가 5개 이상일 때 빠진 것이 없다는 표시" }),
    ranges: z.array(z.string().max(300)).max(50).openapi({ description: "상위 패키지들이 선언한 범위" }),
    roots: z.array(z.string().max(214)).max(20).openapi({ description: "이 설치본에 닿는 직접 의존성 이름" }),
    devOnly: z.boolean(),
    alias: z.string().max(214).nullable(),
    pm: z.enum(["npm", "bun", "yarn", "yarn-berry", "pnpm"]).optional().openapi({ description: "이 위치를 읽은 lock 의 패키지 관리자 (없으면 npm)" }),
  })
  .openapi("Placement");

export const PackageRefSchema = z
  .object({
    name: z.string().openapi({ example: "lodash" }),
    version: z.string().openapi({ example: "4.17.15" }),
    via: PlacementSchema.optional().openapi({ description: "lock 파일에서 읽은 위치 (lockfileVersion 2 이상). 재점검 때 돌려보내면 고치는 명령어를 계속 만들 수 있다" }),
  })
  .openapi("PackageRef");

export const VulnSchema = z
  .object({
    id: z.string().openapi({ example: "GHSA-35jh-r3h4-6jhm" }),
    aliases: z.array(z.string()),
    summary: z.string().openapi({ description: "OSV 영어 원문" }),
    details: z.string().openapi({ description: "OSV 영어 원문" }),
    score: z.number().nullable(),
    scoreSource: z.enum(["cvss_v3", "severity_label", "none"]),
    severityLabel: z.string().nullable(),
    vector: z.string().nullable(),
    fixedVersions: z.array(z.string()),
    activelyExploited: z.boolean().openapi({ description: "CVE 가 CISA KEV 사본에 있음" }),
    malicious: z.boolean().optional().openapi({ description: "악성 코드가 들어간 배포판 (OSV MAL- 기록, CWE-506)" }),
    url: z.string(),
  })
  .openapi("Vuln");

export const PackageResultSchema = z
  .object({
    name: z.string(),
    version: z.string(),
    state: z.enum(["ok", "vulnerable", "failed", "skipped"]),
    failureReasons: z.array(z.string()),
    vulns: z.array(VulnSchema),
    activelyExploited: z.boolean(),
    malicious: z.boolean().optional(),
    maxScore: z.number().nullable(),
    deprecated: z.string().nullable(),
    latest: z.string().nullable(),
    recommended: z.string().nullable(),
    recommendedKind: z.enum(["fix_same_major", "fix_major_change", "same_major_latest", "no_fix"]).nullable(),
    majorChange: z.boolean(),
    noFixVulnIds: z.array(z.string()),
    via: PlacementSchema.nullable().optional().openapi({ description: "lock 위치. 모르면 null (lockfileVersion 1, 예전 저장 결과)" }),
    fitsParents: z.boolean().nullable().optional().openapi({ description: "권장 버전이 상위 패키지 범위에 모두 듦 (npm update 로 충분)" }),
    sources: z.array(z.string()).optional().openapi({ description: "이 버전이 들어 있는 lock 파일 경로들 (레포 프로젝트)" }),
    viaBySource: z.record(z.string(), PlacementSchema).optional().openapi({ description: "lock 파일별 위치" }),
    fitsBySource: z.record(z.string(), z.boolean().nullable()).optional(),
    nodeNeed: z
      .object({ version: z.string(), requires: z.string(), min: z.string() })
      .optional()
      .openapi({ description: "고친 버전이 지금 버전보다 높은 Node 를 요구할 때 (engines.node)" }),
  })
  .openapi("PackageResult");

export const LockfileBodySchema = z
  .object({ content: z.string().openapi({ description: "package-lock.json 파일 내용" }) })
  .openapi("LockfileBody");

export const ScanLockfileResponseSchema = z
  .object({ packages: z.array(PackageRefSchema), skipped: z.array(PackageRefSchema), results: z.array(PackageResultSchema) })
  .openapi("ScanLockfileResponse");

export const ScanBodySchema = z
  .object({ packages: z.array(PackageRefSchema).max(MAX_PACKAGES).openapi({ description: "정확한 semver 버전만" }) })
  .openapi("ScanBody");

export const ScanResponseSchema = z.object({ results: z.array(PackageResultSchema) }).openapi("ScanResponse");

export const FeedQuerySchema = z.object({
  type: z.enum(["advisory", "news"]).optional().openapi({ param: { name: "type", in: "query" }, description: "없으면 둘 다" }),
  areas: z.string().optional().openapi({ param: { name: "areas", in: "query" }, example: "frontend,database", description: "영역 id 쉼표 구분. 하나라도 맞으면 포함" }),
  limit: z.string().optional().openapi({ param: { name: "limit", in: "query" }, example: "50", description: "1~200, 기본 50" }),
  cursor: z.string().optional().openapi({ param: { name: "cursor", in: "query" }, description: "이전 응답의 nextCursor" }),
});

export const FeedItemSchema = z
  .object({
    id: z.number(),
    type: z.enum(["advisory", "news"]),
    title: z.string().openapi({ description: "출처의 원문 제목. 버전 번호뿐인 제목에는 이름을 붙인다 (Claude Code 2.1.354)" }),
    titleKo: z.string().nullable().openapi({ description: "보안 권고의 한글 제목 (제품·패키지 이름과 취약점 종류로 규칙에 따라 만든다). 만들 수 없으면 null" }),
    link: z.string(),
    source: z.string(),
    publishedAt: z.string().nullable(),
    areas: z.array(z.string()),
    packages: z.array(z.string()),
    myProject: z.boolean().openapi({ description: "로그인한 회원의 \"내 프로젝트 해당\"" }),
  })
  .openapi("FeedItem");

const LabelSchema = z.object({ id: z.string(), label: z.string() });
export const FeedResponseSchema = z
  .object({ areas: z.array(LabelSchema), types: z.array(LabelSchema), items: z.array(FeedItemSchema), nextCursor: z.string().nullable() })
  .openapi("FeedResponse");

export const SourcesResponseSchema = z
  .object({
    sources: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        type: z.string(),
        official: z.boolean(),
        intervalMinutes: z.number(),
        lastSuccessAt: z.string().nullable(),
        lastAttemptAt: z.string().nullable(),
        lastError: z.string().nullable(),
      }),
    ),
  })
  .openapi("SourcesResponse");

export const CollectResponseSchema = z
  .object({
    startedAt: z.string(),
    sources: z.array(z.object({ sourceId: z.string(), status: z.enum(["ok", "failed", "skipped_not_due", "skipped_no_token", "skipped_no_time"]), inserted: z.number().optional(), error: z.string().optional() })),
    matching: z.any(),
    reports: z.any(),
    exploited: z.any().openapi({ description: "저장된 결과 중 새로 KEV 에 오른 것 {flagged, reportsCreated}" }),
    repos: z.any().optional().openapi({ description: "연결된 레포 동기화 요약 {checked, updated, failed}" }),
  })
  .openapi("CollectResponse");

export const LockFileStateSchema = z
  .object({
    path: z.string().openapi({ example: "web/bun.lock" }),
    format: z.string().nullable().openapi({ example: "bun" }),
    sha: z.string().nullable().openapi({ description: "마지막으로 읽은 blob sha" }),
    packages: z.number().nullable().openapi({ description: "이 파일의 패키지 수" }),
    error: z.string().nullable(),
    manifest: z.boolean().nullable().optional().openapi({ description: "같은 폴더에 package.json 이 있는지. 모르면 null 이거나 없음" }),
  })
  .openapi("LockFileState");
export const ProjectRepoSchema = z
  .object({
    installationId: z.number().nullable().openapi({ description: "App 설치가 해제되면 null (동기화 멈춤)" }),
    repoId: z.number(),
    fullName: z.string().openapi({ example: "owner/app" }),
    branch: z.string(),
    files: z.array(LockFileStateSchema).openapi({ description: "묶인 lock 파일들" }),
    syncedAt: z.string().nullable(),
    error: z.string().nullable(),
  })
  .openapi("ProjectRepo");

export const ProjectSchema = z
  .object({
    id: z.string(),
    userId: z.string(),
    name: z.string(),
    notifyEmail: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    repo: ProjectRepoSchema.nullable().openapi({ description: "연결된 GitHub 레포. 없으면 lock 파일을 직접 올린 프로젝트" }),
  })
  .openapi("Project");

export const GithubInstallationSchema = z.object({ installationId: z.number(), accountLogin: z.string(), accountType: z.string() }).openapi("GithubInstallation");
export const GithubStatusResponseSchema = z
  .object({
    enabled: z.boolean().openapi({ description: "서버에 GitHub App 설정이 있는지" }),
    installUrl: z.string().nullable(),
    authorizeUrl: z.string().nullable().openapi({ description: "이미 설치했을 때 연결만 다시 확인하는 주소" }),
    installations: z.array(GithubInstallationSchema),
  })
  .openapi("GithubStatus");
export const GithubLinkBodySchema = z.object({ code: z.string().min(1).max(200).openapi({ description: "GitHub 콜백의 code" }) }).openapi("GithubLinkBody");
export const GithubRepoSchema = z
  .object({ installationId: z.number(), id: z.number(), fullName: z.string(), private: z.boolean(), defaultBranch: z.string() })
  .openapi("GithubRepo");
export const GithubReposResponseSchema = z
  .object({ repos: z.array(GithubRepoSchema), failed: z.array(z.string()).openapi({ description: "목록을 읽지 못한 설치(계정 이름)" }) })
  .openapi("GithubRepos");
export const GithubLockfilesQuerySchema = z.object({
  installationId: z.string().regex(/^\d{1,15}$/).openapi({ param: { name: "installationId", in: "query" } }),
  repoId: z.string().regex(/^\d{1,15}$/).openapi({ param: { name: "repoId", in: "query" } }),
});
export const PackageFolderSchema = z
  .object({
    dir: z.string().openapi({ description: "레포 안 폴더 (\"\" = 루트)", example: "client" }),
    files: z.array(
      z.object({
        path: z.string(),
        name: z.string().openapi({ example: "package-lock.json" }),
        kind: z.enum(["npm", "yarn", "pnpm", "bun", "bun-binary", "manifest"]),
        supported: z.boolean().openapi({ description: "점검할 수 있는 lock 파일인지 (package.json·bun.lockb 는 false)" }),
        suggested: z.boolean().openapi({ description: "기본 선택 여부 (테스트·예시 폴더의 lock 은 false)" }),
      }),
    ),
  })
  .openapi("PackageFolder");
export const GithubLockfilesResponseSchema = z
  .object({ repo: GithubRepoSchema, folders: z.array(PackageFolderSchema), truncated: z.boolean() })
  .openapi("GithubLockfiles");
export const CreateFromRepoBodySchema = z
  .object({
    installationId: z.number().int().positive(),
    repoId: z.number().int().positive(),
    paths: z
      .array(z.string().min(1).max(400))
      .min(1)
      .max(20)
      .openapi({ example: ["bun.lock", "web/bun.lock"], description: "묶을 lock 파일 경로 (package-lock.json·npm-shrinkwrap.json·yarn.lock·pnpm-lock.yaml·bun.lock)" }),
    name: z.string().max(100).optional().openapi({ description: "없으면 레포 이름" }),
  })
  .openapi("CreateFromRepoBody");
export const UpdateRepoFilesBodySchema = z
  .object({ paths: z.array(z.string().min(1).max(400)).min(1).max(20).openapi({ example: ["bun.lock", "web/bun.lock"] }) })
  .openapi("UpdateRepoFilesBody");
export const RepoSyncResponseSchema = z
  .object({ project: ProjectSchema, outcome: z.enum(["updated", "unchanged", "busy", "error"]), error: z.string().nullable() })
  .openapi("RepoSyncResponse");

export const CreateProjectBodySchema = z
  .object({ name: z.string().openapi({ description: "1~100자" }), content: z.string().openapi({ description: "package-lock.json 파일 내용" }) })
  .openapi("CreateProjectBody");

const StatusRowSchema = z.object({ name: z.string(), version: z.string(), status: z.enum(["none", "change_required", "resolved"]) });
export const ProjectSaveResponseSchema = z
  .object({ project: ProjectSchema, results: z.array(PackageResultSchema), statuses: z.array(StatusRowSchema), skipped: z.array(PackageRefSchema).optional() })
  .openapi("ProjectSaveResponse");

export const ProjectDetailResponseSchema = z
  .object({
    project: ProjectSchema,
    checks: z.array(
      z.object({
        projectId: z.string(),
        packageName: z.string(),
        installedVersion: z.string(),
        status: z.enum(["none", "change_required", "resolved"]),
        requiredVersion: z.string().nullable(),
        result: PackageResultSchema,
        checkedAt: z.string(),
      }),
    ),
  })
  .openapi("ProjectDetailResponse");

export const UpdateProjectBodySchema = z
  .object({
    name: z.string().optional().openapi({ description: "새 이름 (1~100자)" }),
    notify: z.boolean().optional().openapi({ description: "true 면 GitHub 계정 메일로 알림, false 면 알림 끔" }),
  })
  .openapi("UpdateProjectBody");

export const ReportListResponseSchema = z
  .object({
    mailConfigured: z.boolean().openapi({ description: "서버에 메일 발송 서비스가 설정돼 있는지. false 면 기록만 남고 메일은 나가지 않는다" }),
    reports: z.array(
      z.object({
        id: z.number(),
        packageName: z.string(),
        version: z.string(),
        vulnIds: z.array(z.string()),
        recommended: z.string().nullable(),
        reason: z.enum(["new", "advisory", "kev"]).openapi({ description: "new: 변경 필요로 바뀜, advisory: 이미 변경 필요인데 새 취약점, kev: 알던 취약점이 실제 공격 중으로 바뀜" }),
        exploited: z.boolean().openapi({ description: "알린 취약점 가운데 실제 공격 중인 것이 있다" }),
        malicious: z.boolean(),
        state: z.enum(["pending", "sent", "failed", "off"]).openapi({ description: "off: 알림을 끈 동안 생겼거나 보내기 전에 알림을 꺼서 나가지 않는 기록" }),
        attempts: z.number(),
        createdAt: z.string(),
        sentAt: z.string().nullable(),
      }),
    ),
  })
  .openapi("ReportListResponse");

export const ProjectIdParamSchema = z.object({
  id: z.string().uuid().openapi({ param: { name: "id", in: "path" }, example: "3f0e1c2a-0000-4000-8000-000000000000" }),
});
