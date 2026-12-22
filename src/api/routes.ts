import { createRoute, z } from "@hono/zod-openapi";
import {
  CollectResponseSchema,
  CreateFromRepoBodySchema,
  CreateProjectBodySchema,
  GithubLinkBodySchema,
  GithubLockfilesQuerySchema,
  GithubLockfilesResponseSchema,
  GithubReposResponseSchema,
  GithubStatusResponseSchema,
  RepoSyncResponseSchema,
  UpdateRepoFilesBodySchema,
  ErrorSchema,
  FeedQuerySchema,
  FeedResponseSchema,
  LockfileBodySchema,
  ProjectDetailResponseSchema,
  ProjectIdParamSchema,
  ProjectSaveResponseSchema,
  ProjectSchema,
  ReportListResponseSchema,
  ScanBodySchema,
  ScanLockfileResponseSchema,
  ScanResponseSchema,
  SourcesResponseSchema,
  UpdateProjectBodySchema,
} from "./schemas";

// RSSHub lib/api 와 같은 방식: 라우트마다 createRoute({method, path, tags, request, responses}) 로 정의한다.

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });
const err = (description: string) => json(ErrorSchema, description);
const bearer = [{ bearerAuth: [] }];

export const healthRoute = createRoute({
  method: "get",
  path: "/api/health",
  tags: ["System"],
  description: "상태 확인",
  responses: { 200: json(z.object({ ok: z.boolean() }), "정상") },
});

export const scanLockfileRoute = createRoute({
  method: "post",
  path: "/api/scan/lockfile",
  tags: ["Scan"],
  description: "package-lock.json 을 점검한다. 아무것도 저장하지 않는다 (비회원 가능).",
  request: { body: { content: { "application/json": { schema: LockfileBodySchema } }, required: true } },
  responses: {
    200: json(ScanLockfileResponseSchema, "점검 결과. 실제 공격 중 → 심각도 → deprecated → 확인 실패 → 나머지 순"),
    400: err("본문 형식 오류"),
    422: err("lock 파일이 아님 (package.json 이면 code=package_json, 패키지 수 초과면 code=too_many)"),
    429: err("요청 제한 초과 (클라이언트별 분당 요청 수 또는 동시 점검 수). Retry-After 헤더 참고"),
  },
});

export const scanRoute = createRoute({
  method: "post",
  path: "/api/scan",
  tags: ["Scan"],
  description: "브라우저에 저장한 의존성 목록 재점검, 또는 확인 실패 패키지 재시도. 저장하지 않는다.",
  request: { body: { content: { "application/json": { schema: ScanBodySchema } }, required: true } },
  responses: { 200: json(ScanResponseSchema, "점검 결과"), 400: err("packages 형식 오류"), 429: err("요청 제한 초과 (클라이언트별 분당 요청 수 또는 동시 점검 수). Retry-After 헤더 참고"), },
});

export const feedRoute = createRoute({
  method: "get",
  path: "/api/feed",
  tags: ["Feed"],
  description: "보안 권고·뉴스 피드. 필터 바(유형·영역)와 커서 페이지. 로그인하면 \"내 프로젝트 해당\" 표시.",
  request: { query: FeedQuerySchema },
  security: [{ bearerAuth: [] }, {}] as { [k: string]: string[] }[],
  responses: { 200: json(FeedResponseSchema, "최신순 목록"), 400: err("type·areas·cursor 값 오류") },
});

export const sourcesRoute = createRoute({
  method: "get",
  path: "/api/sources",
  tags: ["Feed"],
  description: "출처별 주기와 마지막 성공·시도 시각, 최근 실패 이유",
  responses: { 200: json(SourcesResponseSchema, "출처 상태") },
});

export const collectRoute = createRoute({
  method: "post",
  path: "/api/collect",
  tags: ["System"],
  description: "수집 실행. GitHub Actions 예약 실행이 x-collect-token 헤더로 호출한다.",
  security: [{ collectToken: [] }],
  responses: { 200: json(CollectResponseSchema, "출처별 결과, 대조, 보고"), 401: err("토큰 없음·불일치") },
});

export const listProjectsRoute = createRoute({
  method: "get",
  path: "/api/projects",
  tags: ["Projects"],
  security: bearer,
  description: "내 프로젝트 목록",
  responses: { 200: json(z.object({ projects: z.array(ProjectSchema) }), "목록"), 401: err("로그인 필요") },
});

export const createProjectRoute = createRoute({
  method: "post",
  path: "/api/projects",
  tags: ["Projects"],
  security: bearer,
  description: "프로젝트 만들기 (이름 + lock 파일). GitHub 계정 메일을 보고 받을 곳으로 저장한다.",
  request: { body: { content: { "application/json": { schema: CreateProjectBodySchema } }, required: true } },
  responses: {
    201: json(ProjectSaveResponseSchema, "저장과 점검 결과"),
    400: err("이름·본문 오류"),
    401: err("로그인 필요"),
    422: err("lock 파일이 아님"),
    429: err("요청 제한 초과 (클라이언트별 분당 요청 수 또는 동시 점검 수). Retry-After 헤더 참고"),
  },
});

export const getProjectRoute = createRoute({
  method: "get",
  path: "/api/projects/{id}",
  tags: ["Projects"],
  security: bearer,
  description: "프로젝트와 저장된 점검 결과·상태",
  request: { params: ProjectIdParamSchema },
  responses: { 200: json(ProjectDetailResponseSchema, "프로젝트"), 400: err("id 형식 오류 (uuid)"), 401: err("로그인 필요"), 404: err("없거나 남의 프로젝트") },
});

export const reuploadRoute = createRoute({
  method: "put",
  path: "/api/projects/{id}/lockfile",
  tags: ["Projects"],
  security: bearer,
  description: "lock 파일 재업로드 → 재점검 → 상태 전이 (변경 필요 → 해결됨). 레포와 연결된 프로젝트는 받지 않는다",
  request: { params: ProjectIdParamSchema, body: { content: { "application/json": { schema: LockfileBodySchema } }, required: true } },
  responses: {
    200: json(ProjectSaveResponseSchema, "점검 결과"),
    400: err("본문 오류"),
    401: err("로그인 필요"),
    404: err("없거나 남의 프로젝트"),
    409: err("GitHub 레포와 연결된 프로젝트 (먼저 연결을 끊어야 한다)"),
    422: err("lock 파일이 아님"),
    429: err("요청 제한 초과 (클라이언트별 분당 요청 수 또는 동시 점검 수). Retry-After 헤더 참고"),
  },
});

export const deleteProjectRoute = createRoute({
  method: "delete",
  path: "/api/projects/{id}",
  tags: ["Projects"],
  security: bearer,
  description: "프로젝트와 의존성·점검 결과·해당 표시·보고 기록 삭제",
  request: { params: ProjectIdParamSchema },
  responses: { 204: { description: "삭제됨" }, 400: err("id 형식 오류 (uuid)"), 401: err("로그인 필요"), 404: err("없거나 남의 프로젝트") },
});

export const updateProjectRoute = createRoute({
  method: "patch",
  path: "/api/projects/{id}",
  tags: ["Projects"],
  security: bearer,
  description: "프로젝트 이름 바꾸기, 메일 알림 켜기·끄기 (켜면 GitHub 계정 메일로 보낸다)",
  request: { params: ProjectIdParamSchema, body: { content: { "application/json": { schema: UpdateProjectBodySchema } }, required: true } },
  responses: {
    200: json(z.object({ project: ProjectSchema }), "바뀐 프로젝트"),
    400: err("이름 오류, 바꿀 값 없음, 계정에 메일이 없음"),
    401: err("로그인 필요"),
    404: err("없거나 남의 프로젝트"),
  },
});

export const testMailRoute = createRoute({
  method: "post",
  path: "/api/projects/{id}/test-mail",
  tags: ["Projects"],
  security: bearer,
  description: "알림을 받는 본인 주소로 테스트 메일을 보낸다 (사용자당 10분에 3통)",
  request: { params: ProjectIdParamSchema },
  responses: {
    200: json(z.object({ to: z.string() }), "보낸 주소"),
    400: err("알림이 꺼져 있음, id 형식 오류"),
    401: err("로그인 필요"),
    404: err("없거나 남의 프로젝트"),
    429: err("10분에 3통 초과. Retry-After 헤더 참고"),
    502: err("메일 서비스가 발송하지 못함 (이유를 문장으로 준다)"),
    503: err("메일 발송 서비스가 설정되지 않음"),
  },
});

export const listReportsRoute = createRoute({
  method: "get",
  path: "/api/projects/{id}/reports",
  tags: ["Projects"],
  security: bearer,
  description: "프로젝트의 메일 보고 기록 (최근 50건)",
  request: { params: ProjectIdParamSchema },
  responses: { 200: json(ReportListResponseSchema, "보고 기록"), 400: err("id 형식 오류 (uuid)"), 401: err("로그인 필요"), 404: err("없거나 남의 프로젝트") },
});

export const recheckRoute = createRoute({
  method: "post",
  path: "/api/projects/{id}/recheck",
  tags: ["Projects"],
  security: bearer,
  description: "저장된 의존성으로 다시 점검 (확인 실패 재시도)",
  request: { params: ProjectIdParamSchema },
  responses: { 200: json(ProjectSaveResponseSchema.omit({ skipped: true }), "점검 결과"), 400: err("id 형식 오류 (uuid)"), 401: err("로그인 필요"), 404: err("없거나 남의 프로젝트"), 429: err("요청 제한 초과 (클라이언트별 분당 요청 수 또는 동시 점검 수). Retry-After 헤더 참고"), },
});

// ── GitHub 레포 연결 (GitHub App, 읽기 권한만) ──

export const githubStatusRoute = createRoute({
  method: "get",
  path: "/api/github",
  tags: ["GitHub"],
  security: bearer,
  description: "레포 연결 사용 가능 여부, App 설치 주소, 이 회원이 확인한 설치 목록",
  responses: { 200: json(GithubStatusResponseSchema, "상태"), 401: err("로그인 필요") },
});

export const githubLinkRoute = createRoute({
  method: "post",
  path: "/api/github/link",
  tags: ["GitHub"],
  security: bearer,
  description:
    "App 설치(또는 연결 확인) 뒤 콜백의 code 로 설치를 확인한다. code → 사용자 토큰 → GitHub 사용자 id 가 로그인한 계정과 같을 때만 그 사용자가 접근할 수 있는 설치를 저장한다. 사용자 토큰은 바로 폐기한다.",
  request: { body: { content: { "application/json": { schema: GithubLinkBodySchema } }, required: true } },
  responses: {
    200: json(GithubStatusResponseSchema, "확인된 설치"),
    400: err("code 만료·사용됨"),
    401: err("로그인 필요"),
    403: err("로그인한 GitHub 계정과 설치한 계정이 다름"),
    503: err("서버에 GitHub App 설정 없음"),
  },
});

export const githubReposRoute = createRoute({
  method: "get",
  path: "/api/github/repos",
  tags: ["GitHub"],
  security: bearer,
  description: "확인된 설치에서 고를 수 있는 레포 목록",
  responses: { 200: json(GithubReposResponseSchema, "레포"), 401: err("로그인 필요"), 503: err("서버에 GitHub App 설정 없음") },
});

export const githubLockfilesRoute = createRoute({
  method: "get",
  path: "/api/github/lockfiles",
  tags: ["GitHub"],
  security: bearer,
  description: "레포 기본 브랜치에서 패키지 파일(lock 파일·package.json)을 폴더별로 찾기 (node_modules·숨김 폴더 제외)",
  request: { query: GithubLockfilesQuerySchema },
  responses: {
    200: json(GithubLockfilesResponseSchema, "경로"),
    400: err("형식 오류"),
    401: err("로그인 필요"),
    403: err("이 회원이 확인하지 않은 설치"),
    404: err("레포 없음"),
    503: err("서버에 GitHub App 설정 없음"),
  },
});

export const createFromRepoRoute = createRoute({
  method: "post",
  path: "/api/projects/from-repo",
  tags: ["Projects", "GitHub"],
  security: bearer,
  description: "레포의 lock 파일로 프로젝트 만들기 (이미 저장한 레포면 그 프로젝트의 묶을 파일을 바꾼다). 이후 push(웹훅)와 수집 때마다 lock 파일이 바뀌었으면 다시 점검한다.",
  request: { body: { content: { "application/json": { schema: CreateFromRepoBodySchema } }, required: true } },
  responses: {
    200: json(ProjectSaveResponseSchema, "이미 저장한 레포: 그 프로젝트를 바꾸고 다시 점검한 결과"),
    201: json(ProjectSaveResponseSchema, "저장과 점검 결과"),
    400: err("형식 오류"),
    401: err("로그인 필요"),
    403: err("이 회원이 확인하지 않은 설치"),
    404: err("레포·파일 없음"),
    422: err("lock 파일이 아니거나, 이미 가져오는 중이거나, 다른 요청이 먼저 저장한 레포"),
    429: err("요청 제한 초과"),
    502: err("GitHub 에서 가져오지 못함"),
    503: err("서버에 GitHub App 설정 없음"),
  },
});

export const syncProjectRoute = createRoute({
  method: "post",
  path: "/api/projects/{id}/sync",
  tags: ["Projects", "GitHub"],
  security: bearer,
  description: "연결된 레포에서 lock 파일을 지금 다시 가져와 점검 (바뀌지 않았어도 다시 점검)",
  request: { params: ProjectIdParamSchema },
  responses: {
    200: json(RepoSyncResponseSchema, "결과"),
    400: err("연결된 레포 없음"),
    401: err("로그인 필요"),
    404: err("없거나 남의 프로젝트"),
    429: err("요청 제한 초과"),
    503: err("서버에 GitHub App 설정 없음"),
  },
});

export const unlinkRepoRoute = createRoute({
  method: "delete",
  path: "/api/projects/{id}/repo",
  tags: ["Projects", "GitHub"],
  security: bearer,
  description: "레포 연결 끊기. 프로젝트와 점검 결과는 남고, 이후에는 lock 파일을 직접 올려야 한다.",
  request: { params: ProjectIdParamSchema },
  responses: { 200: json(z.object({ project: ProjectSchema }), "바뀐 프로젝트"), 401: err("로그인 필요"), 404: err("없거나 남의 프로젝트") },
});

export const updateRepoFilesRoute = createRoute({
  method: "put",
  path: "/api/projects/{id}/repo",
  tags: ["Projects", "GitHub"],
  security: bearer,
  description: "레포 프로젝트에 묶을 lock 파일 바꾸기. 바꾼 뒤 바로 다시 가져와 점검한다.",
  request: { params: ProjectIdParamSchema, body: { content: { "application/json": { schema: UpdateRepoFilesBodySchema } }, required: true } },
  responses: {
    200: json(RepoSyncResponseSchema, "결과"),
    400: err("경로 오류, 연결된 레포 없음"),
    401: err("로그인 필요"),
    403: err("이 회원이 확인하지 않은 설치"),
    404: err("없거나 남의 프로젝트"),
    429: err("요청 제한 초과"),
    503: err("서버에 GitHub App 설정 없음"),
  },
});
