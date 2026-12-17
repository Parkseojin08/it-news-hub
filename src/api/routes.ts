import { createRoute, z } from "@hono/zod-openapi";
import {
  CollectResponseSchema,
  CreateProjectBodySchema,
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
  description: "lock 파일 재업로드 → 재점검 → 상태 전이 (변경 필요 → 해결됨)",
  request: { params: ProjectIdParamSchema, body: { content: { "application/json": { schema: LockfileBodySchema } }, required: true } },
  responses: {
    200: json(ProjectSaveResponseSchema, "점검 결과"),
    400: err("본문 오류"),
    401: err("로그인 필요"),
    404: err("없거나 남의 프로젝트"),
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
