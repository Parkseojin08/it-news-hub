import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import sourcesConfig from "../config/sources.json";
import { safeEqual, type Authenticator, type AuthUser } from "./auth";
import { Classifier } from "./classify";
import { runCollection } from "./collect";
import type { SourceConfig } from "./collectors";
import { sortAtOf, typeRank, type FeedCursor, type Repo, type StoredFeedItem } from "./db/repo";
import type { FetchLike } from "./http";
import { gunzipLimited } from "./gunzip";
import { GitHubApp, GitHubError, githubAppConfigFromEnv, githubErrorMessage, isLockPath, verifyWebhookSignature } from "./github";
import { parseLockfile, validatePackageList } from "./lockfile";
import { pushTouches, syncProjectRepo } from "./repoSync";
import { saveProjectLock } from "./projects";
import { MailError, type MailAdapter, type ReportPolicy } from "./report/interfaces";
import { testMail } from "./report/policy";
import { clientKey, RateLimiter, Semaphore } from "./rateLimit";
import type { CollectLock } from "./shutdown";
import { scanPackages } from "./scan";
import { advisoryTitleKo } from "./titleKo";
import * as R from "./api/routes";

/** 공개 응답용 오류 요약. 내부 주소·원문은 내보내지 않는다 (리뷰 LOW) */
export function publicError(msg: string | null): string | null {
  if (!msg) return null;
  const http = /HTTP (\d{3})/.exec(msg);
  if (http) return `HTTP ${http[1]}`;
  if (/시간 초과|abort/i.test(msg)) return "시간 초과";
  if (/환경 변수/.test(msg)) return "설정 없음";
  if (/형식/.test(msg)) return "응답 형식 오류";
  return "수집 실패";
}

export interface AppDeps {
  repo: Repo;
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  authenticate: Authenticator | null;
  classifier?: Classifier;
  mailAdapter?: MailAdapter | null;
  reportPolicy?: ReportPolicy | null;
  /** GitHub App. 주지 않으면 환경 변수로 만든다 (설정이 없으면 레포 연결이 꺼진다) */
  github?: GitHubApp | null;
  /** 지금 이 인스턴스가 하는 수집. 서버가 종료 신호를 받으면 끝나기를 기다리거나 임대를 푼다 (src/shutdown.ts) */
  collecting?: CollectLock;
  /** 응답 뒤에 이어서 할 일 (웹훅 처리). 테스트에서 기다릴 수 있게 바꿔 끼운다 */
  defer?: (task: Promise<unknown>) => void;
  /** 요청 하나를 처리할 수 있는 최대 시간. 지나면 플랫폼이 강제로 끈다 (Vercel). 없으면 제한이 없다 */
  maxRunMs?: number;
  /** 메일 발송 기록 저장을 다시 시도하는 간격 */
  reportRetryDelaysMs?: number[];
}

/** 받는 본문의 최대 크기. gzip 으로 보내면 푼 뒤의 크기다 */
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const TOO_BIG = { error: "파일이 너무 큽니다 (15MB 이하)" };

const VERSION_PREFIX = new Map((sourcesConfig.sources as SourceConfig[]).flatMap((s) => (s.versionTitlePrefix ? [[s.id, s.versionTitlePrefix] as const] : [])));

/** 버전 번호뿐인 제목("2.1.354")은 무엇의 버전인지 알 수 없어 이름을 붙인다. 저장된 원문은 바꾸지 않는다 */
function feedTitle(it: { source: string; title: string }): string {
  const prefix = VERSION_PREFIX.get(it.source);
  return prefix && /^v?\d+(\.\d+)+/.test(it.title) ? `${prefix} ${it.title}` : it.title;
}

type Vars = { Variables: { user: AuthUser | null } };

export function createApp(deps: AppDeps) {
  // RSSHub lib/api 처럼 OpenAPIHono + createRoute 로 라우트를 등록하고 문서를 함께 만든다.
  // 스키마 검증에 실패하면 다른 오류와 같은 형식 {error} 으로 400 을 준다.
  const app = new OpenAPIHono<Vars>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const first = result.error.issues[0];
        const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
        return c.json({ error: `요청 형식이 올바르지 않습니다 (${where}${first?.message ?? "invalid"})` }, 400);
      }
    },
  });
  // 처리하지 못한 오류·없는 경로도 같은 {error} 형식으로 답한다. 원문은 서버 로그에만 남긴다 (리뷰 M)
  app.onError((err, c) => {
    console.error(`[error] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: "서버 오류가 발생했습니다. 잠시 뒤에 다시 시도해 주세요" }, 500);
  });
  app.notFound((c) => c.json({ error: "없는 경로입니다" }, 404));

  // 상태 코드가 여러 개인 핸들러에서 응답 타입 추론을 맞추기 위한 도우미
  const send = (c: any, body: unknown, status = 200): never => c.json(body, status) as never;
  let inflight: Promise<unknown> | null = null;
  const classifier = deps.classifier ?? new Classifier();
  const origins = (deps.env.WEB_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  // WEB_ORIGIN 이 없으면 로컬 개발에서만 모든 출처를 허용한다. 운영(Vercel·Render·NODE_ENV=production)에서는 닫는다 (리뷰 LOW)
  const onVercel = !!deps.env.VERCEL;
  const production = deps.env.NODE_ENV === "production" || deps.env.RENDER === "true" || onVercel;
  if (production && origins.length === 0) console.warn("[warn] WEB_ORIGIN 이 없어 브라우저 교차 출처 요청을 모두 막습니다.");
  // 응답을 다른 사이트의 틀 안에 넣거나 종류를 추측해 실행하지 못하게 한다. 웹은 다른 출처에서 부르므로 CORP 는 켜지 않는다
  app.use("*", secureHeaders({ crossOriginResourcePolicy: false, xFrameOptions: "DENY" }));
  app.use("/api/*", cors({ origin: origins.length ? origins : production ? () => null : "*", allowHeaders: ["authorization", "content-type", "content-encoding"], maxAge: 600, allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] }));
  // 큰 프로젝트의 점검 결과는 수 MB 가 된다. Vercel 은 4.5MB 가 넘는 응답을 막으므로 압축해 흘려보낸다
  app.use("/api/*", compress());
  app.use("/api/*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json(TOO_BIG, 413) }));

  // 토큰 검증 결과를 짧게(60초) 캐시한다. 요청마다 Supabase Auth 를 부르지 않게 (리뷰 LOW)
  const authCache = new Map<string, { user: AuthUser | null; exp: number }>();
  const authCached = async (token: string): Promise<AuthUser | null> => {
    const now = Date.now();
    const hit = authCache.get(token);
    if (hit && hit.exp > now) return hit.user;
    const user = await deps.authenticate!(token).catch(() => null);
    if (authCache.size >= 1000) authCache.clear();
    authCache.set(token, { user, exp: now + 60_000 });
    return user;
  };

  // 접속 주소별 전체 요청 수 제한. 토큰 검증(Supabase Auth 호출)보다 먼저 센다:
  // 아무 토큰이나 바꿔 가며 보내면 요청마다 Supabase 를 불러 로그인 한도를 소진시킬 수 있었다.
  // 수집과 웹훅은 토큰·서명으로 따로 지키므로 세지 않는다.
  const apiRate = Number(deps.env.API_RATE_PER_MIN);
  const apiLimiter = new RateLimiter({ limit: Number.isFinite(apiRate) && apiRate > 0 ? apiRate : 300, windowMs: 60_000 });
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "OPTIONS" || c.req.path === "/api/collect" || c.req.path === "/api/github/webhook") return next();
    const retryAfter = apiLimiter.check(clientKey(c.req.raw.headers, { vercel: onVercel }));
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `요청이 너무 많습니다. ${retryAfter}초 뒤에 다시 시도해 주세요` }, 429);
    }
    await next();
  });

  // 로그인은 선택이다. 토큰이 있으면 사용자를 붙인다.
  app.use("/api/*", async (c, next) => {
    c.set("user", null);
    const h = c.req.header("authorization");
    if (h?.startsWith("Bearer ") && deps.authenticate) {
      c.set("user", await authCached(h.slice(7)));
    }
    await next();
  });

  // ── 점검 경로 보호 (H-2): 클라이언트별 분당 요청 수 + 서버 전체 동시 점검 수 ──
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const scanLimiter = new RateLimiter({ limit: num(deps.env.SCAN_RATE_PER_MIN, 10), windowMs: 60_000 });
  const scanSlots = new Semaphore(num(deps.env.SCAN_MAX_CONCURRENT, 2), num(deps.env.SCAN_MAX_QUEUE, 10));
  const isScanRequest = (method: string, path: string) =>
    (method === "POST" && (path === "/api/scan" || path === "/api/scan/lockfile" || path === "/api/projects")) ||
    (method === "PUT" && /^\/api\/projects\/[^/]+\/lockfile$/.test(path)) ||
    (method === "POST" && /^\/api\/projects\/[^/]+\/(recheck|sync)$/.test(path)) ||
    (method === "POST" && path === "/api/projects/from-repo") ||
    (method === "PUT" && /^\/api\/projects\/[^/]+\/repo$/.test(path));
  app.use("/api/*", async (c, next) => {
    if (!isScanRequest(c.req.method, c.req.path)) return next();
    const user = c.get("user");
    const key = user ? `user:${user.id}` : `ip:${clientKey(c.req.raw.headers, { vercel: onVercel })}`;
    const retryAfter = scanLimiter.check(key);
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `요청이 너무 많습니다. ${retryAfter}초 뒤에 다시 시도해 주세요` }, 429);
    }
    const release = await scanSlots.acquire();
    if (!release) {
      c.header("Retry-After", "30");
      return c.json({ error: "점검 요청이 몰려 있습니다. 잠시 뒤에 다시 시도해 주세요" }, 429);
    }
    try {
      await next();
    } finally {
      release();
    }
  });

  // 웹은 큰 lock 파일을 gzip 으로 보낸다 (Vercel 은 요청 본문을 4.5MB 까지만 받는다). 요청 수 제한을 지난 것만 푼다
  app.use("/api/*", async (c, next) => {
    const encoding = c.req.header("content-encoding")?.trim().toLowerCase();
    if (!encoding || encoding === "identity") return next();
    if (encoding !== "gzip") return c.json({ error: "gzip 이 아닌 압축은 받지 않습니다" }, 415);
    const body = await gunzipLimited(new Uint8Array(await c.req.raw.arrayBuffer()), MAX_BODY_BYTES);
    if (body === "too_big") return c.json(TOO_BIG, 413);
    if (body === "invalid") return c.json({ error: "압축된 요청을 풀지 못했습니다" }, 400);
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    c.req.raw = new Request(c.req.raw.url, { method: c.req.raw.method, headers, body });
    await next();
  });

  const scanDeps = { fetch: deps.fetch, kevLookup: (c: string[]) => deps.repo.kevLookup(c) };
  const ghCfg = githubAppConfigFromEnv(deps.env);
  const github: GitHubApp | null = deps.github !== undefined ? deps.github : ghCfg ? new GitHubApp(ghCfg, deps.fetch) : null;
  const defer = deps.defer ?? ((t: Promise<unknown>) => void t.catch((e) => console.error("[defer]", e)));

  app.openapi(R.healthRoute, (c) => c.json({ ok: true }, 200));

  // ── 버전 점검 (비회원·회원 공통). 아무것도 저장하지 않는다. ──
  app.openapi(R.scanLockfileRoute, async (c) => {
    const body = c.req.valid("json");
    const parsed = parseLockfile(body.content);
    if (!parsed.ok) return send(c, { error: parsed.message, code: parsed.code }, 422);
    const results = await scanPackages(parsed.packages, scanDeps);
    return send(c, { packages: parsed.packages, skipped: parsed.skipped, results });
  });

  // 브라우저에 저장한 의존성 목록 재점검, 또는 "확인 실패" 패키지 재시도
  app.openapi(R.scanRoute, async (c) => {
    const pkgs = validatePackageList(c.req.valid("json").packages);
    if (!pkgs) return send(c, { error: "packages 형식이 올바르지 않습니다 ([{name, version}], 정확한 semver)" }, 400);
    return send(c, { results: await scanPackages(pkgs, scanDeps) });
  });

  // ── 피드 (필터 바: 유형·영역) ──
  const encodeCursor = (c: FeedCursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
  const decodeCursor = (s: string): FeedCursor | null => {
    try {
      const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
      if (typeof v?.at !== "string" || Number.isNaN(Date.parse(v.at)) || !Number.isInteger(v.rank) || !Number.isInteger(v.id)) return null;
      return { at: new Date(v.at).toISOString(), rank: v.rank, id: v.id };
    } catch {
      return null;
    }
  };

  app.openapi(R.feedRoute, async (c) => {
    const q = c.req.valid("query");
    const type = q.type;
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200);
    const known = new Set(classifier.areas.map((a) => a.id));
    const areaFilter = (q.areas ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (areaFilter.some((a) => !known.has(a))) return send(c, { error: "알 수 없는 영역입니다" }, 400);
    let cursor: FeedCursor | undefined;
    if (q.cursor) {
      const d = decodeCursor(q.cursor);
      if (!d) return send(c, { error: "cursor 가 올바르지 않습니다" }, 400);
      cursor = d;
    }

    // 영역은 읽을 때 계산하므로, 영역 필터가 있으면 묶음 단위로 더 읽어 채운다 (최대 10묶음)
    const BATCH = areaFilter.length ? 200 : limit;
    const picked: { it: StoredFeedItem; areas: string[] }[] = [];
    let next: FeedCursor | null = null;
    for (let round = 0; round < 10; round++) {
      const batch = await deps.repo.listFeedItems({ type: type as any, limit: BATCH, cursor });
      for (const it of batch) {
        const areas = classifier.classify({ title: feedTitle(it), packages: it.advisory?.packages });
        cursor = { at: sortAtOf(it), rank: typeRank(it.type), id: it.id };
        if (!areaFilter.length || areas.some((a) => areaFilter.includes(a))) picked.push({ it, areas });
        if (picked.length === limit) break;
      }
      if (picked.length === limit) {
        next = cursor ?? null;
        break;
      }
      if (batch.length < BATCH) {
        next = null; // 끝까지 읽음
        break;
      }
      next = cursor ?? null; // 10묶음을 다 읽어도 덜 찼으면 이어서 읽을 위치를 준다
    }

    const user = c.get("user");
    const mine = user ? await deps.repo.listAdvisoryMatches(user.id) : new Set<number>();
    return send(c, {
      areas: classifier.areas,
      types: [
        { id: "advisory", label: "보안 권고" },
        { id: "news", label: "뉴스" },
      ],
      items: picked.map(({ it, areas }) => ({
        id: it.id,
        type: it.type,
        title: feedTitle(it),
        titleKo: advisoryTitleKo(it),
        link: it.link,
        source: it.source,
        publishedAt: it.publishedAt,
        areas,
        packages: it.advisory?.packages ?? [],
        myProject: it.type === "advisory" && mine.has(it.id),
      })),
      nextCursor: next ? encodeCursor(next) : null,
    });
  });

  app.openapi(R.sourcesRoute, async (c) => {
    const st = await deps.repo.getSourceStatuses();
    return send(c, {
      sources: sourcesConfig.sources.map((s) => ({
        id: s.id,
        name: s.name,
        type: s.type,
        official: s.official,
        intervalMinutes: s.intervalMinutes,
        lastSuccessAt: st.get(s.id)?.lastSuccessAt ?? null,
        lastAttemptAt: st.get(s.id)?.lastAttemptAt ?? null,
        lastError: publicError(st.get(s.id)?.lastError ?? null),
      })),
    });
  });

  // ── 수집 (GitHub Actions 예약 실행이 호출) ──
  app.openapi(R.collectRoute, async (c) => {
    const expected = deps.env.COLLECT_TOKEN;
    const got = c.req.header("x-collect-token") ?? "";
    if (!expected || !safeEqual(got, expected)) return send(c, { error: "unauthorized" }, 401);
    // 이미 수집 중이면 새로 시작하지 않고 그 결과를 기다린다.
    // (호출이 시간 초과로 끊긴 뒤 워크플로가 재시도하면 수집이 두 개 겹쳐 돌았다)
    // GitHub Actions 가 실행마다 주는 GITHUB_TOKEN(권한 없음, 실행 끝나면 만료)을 받으면 이번 수집의
    // GitHub Advisory 조회에만 쓴다. 저장하지 않는다. 비인증 한도(IP 당 60회/시간)는 Render 공용 IP 에서 403 이 났다 (Vercel 도 공용 IP 다).
    const ghToken = c.req.header("x-github-token")?.trim();
    const runEnv = !deps.env.GITHUB_API_TOKEN && ghToken ? { ...deps.env, GITHUB_API_TOKEN: ghToken } : deps.env;
    if (!inflight) {
      inflight = (async () => {
        // 인스턴스가 둘 이상이어도(무중단 배포 겹침 등) 수집은 하나만: DB 임대.
        // 끝나면 바로 풀고, 도중에 꺼지면 시간이 지나 풀린다. 강제로 끄는 시간이 정해진 곳에서는 그만큼만 잡는다
        const leaseSec = deps.maxRunMs ? Math.ceil(deps.maxRunMs / 1000) + 30 : 15 * 60;
        const lock = deps.collecting;
        const got = async () => {
          if (lock?.closing) return false;
          // 임대를 얻는 중에 종료 신호가 와도 놓치지 않게, 얻기 전에 표시하고 못 얻으면 되돌린다
          if (lock) lock.held = true;
          try {
            const ok = await deps.repo.acquireLease("collect", leaseSec);
            if (lock && !ok) lock.held = false;
            return ok;
          } catch (e) {
            if (lock) lock.held = false;
            throw e;
          }
        };
        if (!(await got())) {
          return { startedAt: new Date().toISOString(), skipped: "다른 인스턴스가 수집 중입니다", sources: [], matching: { error: "skipped" }, exploited: { error: "skipped" }, reports: { error: "skipped" } };
        }
        try {
          return await runCollection({
            repo: deps.repo,
            fetch: deps.fetch,
            env: runEnv,
            mailAdapter: deps.mailAdapter ?? null,
            reportPolicy: deps.reportPolicy ?? null,
            github,
            // 강제로 꺼지기 전에 메일 발송과 임대 풀기까지 마치도록 30초를 남긴다
            ...(deps.maxRunMs ? { budgetMs: deps.maxRunMs - 30_000 } : {}),
            reportRetryDelaysMs: deps.reportRetryDelaysMs,
          });
        } finally {
          await deps.repo.releaseLease("collect").catch(() => {});
          if (lock) lock.held = false;
        }
      })().finally(() => {
        inflight = null;
      });
    }
    const summary = await inflight;
    return send(c, summary);
  });

  // ── 회원: 프로젝트 ──
  const requireUser = (c: any): AuthUser | null => c.get("user");

  app.openapi(R.listProjectsRoute, async (c) => {
    const user = requireUser(c);
    if (!user) return send(c, { error: "로그인이 필요합니다" }, 401);
    return send(c, { projects: await deps.repo.listProjects(user.id) });
  });

  // 로그인 확인을 스키마 검증보다 먼저 한다 (비로그인은 본문과 상관없이 401)
  app.use("/api/projects", async (c, next) => {
    if (!c.get("user")) return c.json({ error: "로그인이 필요합니다" }, 401);
    await next();
  });
  app.use("/api/projects/*", async (c, next) => {
    if (!c.get("user")) return c.json({ error: "로그인이 필요합니다" }, 401);
    await next();
  });

  app.openapi(R.createProjectRoute, async (c) => {
    const user = requireUser(c)!;
    const body = c.req.valid("json");
    const name = body.name.trim();
    if (!name || name.length > 100) return send(c, { error: "프로젝트 이름(1~100자)이 필요합니다" }, 400);
    const parsed = parseLockfile(body.content);
    if (!parsed.ok) return send(c, { error: parsed.message, code: parsed.code }, 422);
    const project = await deps.repo.createProject({ userId: user.id, name, notifyEmail: user.email });
    try {
      const out = await saveProjectLock(deps.repo, project, parsed.packages, { fetch: deps.fetch }, { reupload: false });
      return send(c, { project, ...out, skipped: parsed.skipped }, 201);
    } catch (e) {
      // 저장 중 실패하면 의존성·결과 없는 빈 프로젝트를 남기지 않는다
      await deps.repo.deleteProject(project.id).catch(() => {});
      throw e;
    }
  });

  const ownProject = async (c: any) => {
    const user = requireUser(c);
    if (!user) return { err: c.json({ error: "로그인이 필요합니다" }, 401) };
    const p = await deps.repo.getProject(c.req.param("id"));
    if (!p || p.userId !== user.id) return { err: c.json({ error: "프로젝트를 찾을 수 없습니다" }, 404) };
    return { project: p };
  };

  app.openapi(R.getProjectRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    const rows = await deps.repo.getCheckResults(r.project!.id);
    return send(c, { project: r.project, checks: rows });
  });

  // lock 파일 재업로드 → 재점검 → 상태 전이 (변경 필요 → 해결됨 등)
  app.openapi(R.reuploadRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    // 올린 파일이 레포에서 읽은 의존성을 덮지 않게 한다. App 설치가 해제돼 멈춘 연결도 마찬가지다
    if (r.project!.repo) {
      return send(c, { error: "GitHub 레포와 연결된 프로젝트입니다. lock 파일을 직접 올리려면 먼저 레포 연결을 끊어 주세요" }, 409);
    }
    const parsed = parseLockfile(c.req.valid("json").content);
    if (!parsed.ok) return send(c, { error: parsed.message, code: parsed.code }, 422);
    const out = await saveProjectLock(deps.repo, r.project!, parsed.packages, { fetch: deps.fetch }, { reupload: true });
    return send(c, { project: r.project, ...out, skipped: parsed.skipped });
  });

  // 프로젝트 삭제 (의존성·점검 결과·보고 기록 포함). Q-02
  app.openapi(R.deleteProjectRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    await deps.repo.deleteProject(r.project!.id);
    return c.body(null, 204) as never;
  });

  // 이름 바꾸기, 메일 알림 켜기·끄기
  app.openapi(R.updateProjectRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    const body = c.req.valid("json");
    const patch: { name?: string; notifyEmail?: string | null } = {};
    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name || name.length > 100) return send(c, { error: "프로젝트 이름(1~100자)이 필요합니다" }, 400);
      patch.name = name;
    }
    if (body.notify !== undefined) {
      const email = requireUser(c)!.email;
      if (body.notify && !email) return send(c, { error: "GitHub 계정에서 메일 주소를 찾지 못해 알림을 켤 수 없습니다" }, 400);
      patch.notifyEmail = body.notify ? email : null;
    }
    if (!Object.keys(patch).length) return send(c, { error: "바꿀 값이 없습니다" }, 400);
    const project = await deps.repo.updateProject(r.project!.id, patch);
    if (!project) return send(c, { error: "프로젝트를 찾을 수 없습니다" }, 404);
    return send(c, { project });
  });

  // 테스트 메일: 알림을 받는 본인 주소로만 보낸다. 발송 한도를 쓰므로 사용자당 10분에 3통
  const testMailLimiter = new RateLimiter({ limit: 3, windowMs: 600_000 });
  app.openapi(R.testMailRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    if (!deps.mailAdapter) return send(c, { error: "서버에 메일 발송 서비스가 설정되지 않았습니다" }, 503);
    const to = r.project!.notifyEmail;
    if (!to) return send(c, { error: "메일 알림이 꺼져 있습니다. 먼저 알림을 켜세요" }, 400);
    const wait = testMailLimiter.check(requireUser(c)!.id);
    if (wait !== null) {
      c.header("Retry-After", String(wait));
      return send(c, { error: `테스트 메일은 10분에 3통까지 보낼 수 있습니다. ${Math.ceil(wait / 60)}분 뒤에 다시 시도해 주세요` }, 429);
    }
    try {
      await deps.mailAdapter.send(testMail(to, r.project!.name, deps.env.WEB_BASE_URL ?? null));
    } catch (e) {
      console.error("[test-mail]", (e as Error).message);
      return send(c, { error: e instanceof MailError ? e.message : "메일 서비스가 발송하지 못했습니다. 잠시 뒤에 다시 시도해 주세요" }, 502);
    }
    return send(c, { to });
  });

  // 메일 보고 기록 (알림을 끈 동안 생긴 기록은 보내지 않으므로 off 로 보여 준다)
  app.openapi(R.listReportsRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    const rows = await deps.repo.listReports(r.project!.id, 50);
    return send(c, {
      mailConfigured: !!deps.mailAdapter && !!deps.reportPolicy,
      reports: rows.map((x) => ({
        id: x.id,
        packageName: x.packageName,
        version: x.payload.version,
        vulnIds: x.payload.vulnIds,
        recommended: x.payload.recommended,
        reason: x.payload.reason ?? ("new" as const),
        exploited: !!x.payload.exploited,
        malicious: !!x.payload.malicious,
        // 알림을 끈 동안 생긴 기록과, 보내기 전에 알림을 끈 기록은 나가지 않는다
        state: x.state === "sent" || (x.toEmail && r.project!.notifyEmail) ? x.state : ("off" as const),
        attempts: x.attempts,
        createdAt: x.createdAt,
        sentAt: x.sentAt,
      })),
    });
  });

  // 회원 프로젝트에서 "확인 실패" 패키지만 다시 점검
  app.openapi(R.recheckRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    const deps2 = await deps.repo.getDependencies(r.project!.id);
    const out = await saveProjectLock(deps.repo, r.project!, deps2, { fetch: deps.fetch }, { reupload: false });
    return send(c, { project: r.project, ...out });
  });

  // ── GitHub 레포 연결 ──
  // 웹훅: GitHub 가 서명해 보낸다. 로그인 대상이 아니다
  app.post("/api/github/webhook", async (c) => {
    const secret = github?.cfg.webhookSecret;
    if (!github || !secret) return c.json({ error: "웹훅이 설정되지 않았습니다" }, 503);
    const body = await c.req.text();
    if (!verifyWebhookSignature(secret, body, c.req.header("x-hub-signature-256"))) {
      console.warn("[webhook] 서명이 맞지 않아 거부");
      return c.json({ error: "서명이 맞지 않습니다" }, 401);
    }
    const event = c.req.header("x-github-event") ?? "";
    let payload: any;
    try {
      payload = JSON.parse(body);
    } catch {
      return c.json({ error: "JSON 이 아닙니다" }, 400);
    }
    const installationId = Number(payload?.installation?.id);
    if (event === "installation" && payload.action === "deleted" && installationId) {
      await deps.repo.removeGithubInstallation(installationId, "GitHub App 설치가 해제되어 동기화를 멈췄습니다. 다시 연결하세요");
    } else if (event === "push" && installationId && Number.isInteger(payload?.repository?.id)) {
      const linked = await deps.repo.listLinkedProjects({ limit: 100, installationId, repoId: payload.repository.id });
      const targets = linked.filter((p) => pushTouches(p, payload));
      // GitHub 는 10초 안에 응답을 기다린다. 다시 점검은 응답 뒤에 한다 (놓쳐도 수집 때 sha 비교로 따라잡는다)
      if (targets.length) {
        defer(
          (async () => {
            for (const p of targets) await syncProjectRepo({ repo: deps.repo, github, fetch: deps.fetch }, p, { force: false, report: true });
          })(),
        );
      }
      console.log(`[webhook] push 받음, 다시 점검할 프로젝트 ${targets.length}개`);
      return c.json({ ok: true, queued: targets.length }, 202);
    }
    console.log(`[webhook] ${event || "이름 없는 이벤트"} 받음`);
    return c.json({ ok: true }, 202);
  });

  app.use("/api/github/*", async (c, next) => {
    if (c.req.path === "/api/github/webhook") return next();
    if (!c.get("user")) return c.json({ error: "로그인이 필요합니다" }, 401);
    await next();
  });
  app.use("/api/github", async (c, next) => {
    if (!c.get("user")) return c.json({ error: "로그인이 필요합니다" }, 401);
    await next();
  });
  const noGithub = (c: any) => send(c, { error: "서버에 GitHub App 설정이 없어 레포 연결을 쓸 수 없습니다" }, 503);
  const statusOf = async (userId: string) => ({
    enabled: !!github,
    installUrl: github?.installUrl ?? null,
    authorizeUrl: github?.authorizeUrl ?? null,
    installations: github ? await deps.repo.listGithubInstallations(userId) : [],
  });
  /** 이 회원이 GitHub 에서 확인한 설치인지 */
  const ownsInstallation = async (userId: string, installationId: number) =>
    (await deps.repo.listGithubInstallations(userId)).some((x) => x.installationId === installationId);

  app.openapi(R.githubStatusRoute, async (c) => send(c, await statusOf(requireUser(c)!.id)));

  app.openapi(R.githubLinkRoute, async (c) => {
    if (!github) return noGithub(c);
    const user = requireUser(c)!;
    if (!user.githubId) return send(c, { error: "GitHub 로 로그인한 계정만 레포를 연결할 수 있습니다" }, 403);
    let token: string;
    try {
      token = await github.exchangeCode(c.req.valid("json").code);
    } catch (e) {
      return send(c, { error: e instanceof GitHubError ? e.message : "GitHub 인증을 확인하지 못했습니다" }, 400);
    }
    try {
      // installation_id 는 주소에서 바꿔 넣을 수 있으므로 믿지 않는다.
      // GitHub 가 알려 준 사용자 id 가 로그인한 계정과 같을 때만, 그 사용자가 접근할 수 있는 설치를 저장한다
      const gh = await github.userOf(token);
      if (String(gh.id) !== user.githubId) {
        return send(c, { error: `로그인한 계정과 다른 GitHub 계정(${gh.login})으로 승인했습니다. 같은 계정으로 다시 연결하세요` }, 403);
      }
      const list = await github.userInstallations(token);
      await deps.repo.replaceGithubInstallations(user.id, list);
      return send(c, await statusOf(user.id));
    } catch (e) {
      return send(c, { error: githubErrorMessage(e) }, 400);
    } finally {
      await github.revokeUserToken(token);
    }
  });

  app.openapi(R.githubReposRoute, async (c) => {
    if (!github) return noGithub(c);
    const installs = await deps.repo.listGithubInstallations(requireUser(c)!.id);
    const repos: Awaited<ReturnType<GitHubApp["listRepos"]>> = [];
    const failed: string[] = [];
    for (const i of installs) {
      try {
        repos.push(...(await github.listRepos(i.installationId)));
      } catch {
        failed.push(i.accountLogin);
      }
    }
    repos.sort((a, b) => (a.fullName.toLowerCase() < b.fullName.toLowerCase() ? -1 : 1));
    return send(c, { repos, failed });
  });

  app.openapi(R.githubLockfilesRoute, async (c) => {
    if (!github) return noGithub(c);
    const q = c.req.valid("query");
    const installationId = Number(q.installationId);
    if (!(await ownsInstallation(requireUser(c)!.id, installationId))) return send(c, { error: "연결하지 않은 GitHub 설치입니다" }, 403);
    try {
      const repo = await github.getRepo(installationId, Number(q.repoId));
      const found = await github.findPackageFiles(installationId, repo.id, repo.defaultBranch);
      return send(c, { repo, ...found });
    } catch (e) {
      return send(c, { error: githubErrorMessage(e) }, 404);
    }
  });

  /** 지금 가져오는 중인 "회원|레포" */
  const importing = new Set<string>();
  app.openapi(R.createFromRepoRoute, async (c) => {
    if (!github) return noGithub(c);
    const user = requireUser(c)!;
    const body = c.req.valid("json");
    const paths = [...new Set(body.paths)].sort();
    const bad = paths.find((p) => !isLockPath(p));
    if (bad !== undefined) {
      return send(c, { error: `점검할 수 있는 lock 파일 경로가 아닙니다: ${bad.slice(0, 100)} (package-lock.json, npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml, bun.lock)` }, 400);
    }
    if (!(await ownsInstallation(user.id, body.installationId))) return send(c, { error: "연결하지 않은 GitHub 설치입니다" }, 403);
    let repoInfo;
    try {
      repoInfo = await github.getRepo(body.installationId, body.repoId);
    } catch (e) {
      const status = e instanceof GitHubError ? e.status : (e as { status?: number }).status;
      return send(c, { error: githubErrorMessage(e) }, status === 404 ? 404 : 502);
    }
    // 레포 하나 = 프로젝트 하나. 두 번 눌러 동시에 들어온 요청도 하나만 처리한다 (인스턴스 안)
    const importKey = `${user.id}|${repoInfo.id}`;
    if (importing.has(importKey)) return send(c, { error: "이 레포를 이미 가져오는 중입니다. 잠시 뒤 목록을 확인하세요" }, 422);
    importing.add(importKey);
    let created: { id: string } | null = null;
    try {
      const link = { installationId: body.installationId, repoId: repoInfo.id, fullName: repoInfo.fullName, branch: repoInfo.defaultBranch, paths };
      const existing = (await deps.repo.listProjects(user.id)).find((p) => p.repo?.repoId === repoInfo.id);
      if (existing) {
        // 이미 저장한 레포면 새로 만들지 않고 그 프로젝트의 묶을 파일을 바꿔 다시 점검한다 (이름·알림 설정은 그대로)
        const before = existing.repo!.files.map((f) => f.path);
        await deps.repo.setProjectRepo(existing.id, link);
        const outcome = await syncProjectRepo({ repo: deps.repo, github, fetch: deps.fetch }, (await deps.repo.getProject(existing.id))!, { force: true });
        if (outcome.kind !== "updated") {
          // 고른 파일을 읽지 못했으면 전에 묶여 있던 파일로 되돌린다
          await deps.repo.setProjectRepo(existing.id, { ...link, paths: before });
          return send(c, { error: outcome.kind === "error" ? outcome.error : "다른 요청이 이 프로젝트를 처리 중입니다" }, 422);
        }
        return send(c, { project: await deps.repo.getProject(existing.id), ...outcome.out, skipped: outcome.skipped }, 200);
      }
      const name = (body.name?.trim() || repoInfo.fullName.split("/")[1] || repoInfo.fullName).slice(0, 100);
      created = await deps.repo.createProject({ userId: user.id, name, notifyEmail: user.email });
      await deps.repo.setProjectRepo(created.id, link);
      const linked = (await deps.repo.getProject(created.id))!;
      const outcome = await syncProjectRepo({ repo: deps.repo, github, fetch: deps.fetch }, linked, { force: true });
      if (outcome.kind !== "updated") {
        // 고른 lock 파일을 하나도 읽지 못했으면 빈 프로젝트를 남기지 않는다
        await deps.repo.deleteProject(created.id).catch(() => {});
        const error = outcome.kind === "error" ? outcome.error : "다른 요청이 이 프로젝트를 처리 중입니다";
        return send(c, { error }, 422);
      }
      const project = await deps.repo.getProject(created.id);
      return send(c, { project, ...outcome.out, skipped: outcome.skipped }, 201);
    } catch (e) {
      if (created) await deps.repo.deleteProject(created.id).catch(() => {});
      // 다른 인스턴스가 같은 레포를 먼저 저장했다 (유일 인덱스 projects_user_repo_uidx)
      if ((e as { code?: string })?.code === "23505") return send(c, { error: "이미 저장한 레포입니다. 프로젝트 목록을 새로 고쳐 확인하세요" }, 422);
      throw e;
    } finally {
      importing.delete(importKey);
    }
  });

  app.openapi(R.syncProjectRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    if (!r.project!.repo) return send(c, { error: "연결된 레포가 없습니다" }, 400);
    if (!github) return noGithub(c);
    const outcome = await syncProjectRepo({ repo: deps.repo, github, fetch: deps.fetch }, r.project!, { force: true });
    const project = await deps.repo.getProject(r.project!.id);
    return send(c, { project, outcome: outcome.kind, error: outcome.kind === "error" ? outcome.error : null });
  });

  app.openapi(R.updateRepoFilesRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    if (!github) return noGithub(c);
    const link = r.project!.repo;
    if (!link) return send(c, { error: "연결된 레포가 없습니다" }, 400);
    if (link.installationId === null) return send(c, { error: link.error ?? "GitHub App 설치가 해제되어 동기화를 멈췄습니다. 다시 연결하세요" }, 400);
    if (!(await ownsInstallation(requireUser(c)!.id, link.installationId))) return send(c, { error: "연결하지 않은 GitHub 설치입니다" }, 403);
    const paths = [...new Set(c.req.valid("json").paths)].sort();
    const bad = paths.find((p) => !isLockPath(p));
    if (bad !== undefined) return send(c, { error: `점검할 수 있는 lock 파일 경로가 아닙니다: ${bad.slice(0, 100)}` }, 400);
    await deps.repo.setProjectRepo(r.project!.id, { installationId: link.installationId, repoId: link.repoId, fullName: link.fullName, branch: link.branch, paths });
    const linked = (await deps.repo.getProject(r.project!.id))!;
    const outcome = await syncProjectRepo({ repo: deps.repo, github, fetch: deps.fetch }, linked, { force: true });
    return send(c, { project: await deps.repo.getProject(r.project!.id), outcome: outcome.kind, error: outcome.kind === "error" ? outcome.error : null });
  });

  app.openapi(R.unlinkRepoRoute, async (c) => {
    const r = await ownProject(c);
    if (r.err) return r.err as never;
    await deps.repo.setProjectRepo(r.project!.id, null);
    return send(c, { project: await deps.repo.getProject(r.project!.id) });
  });

  // ── API 문서 (RSSHub 와 같은 구성: /openapi.json + Scalar /reference) ──
  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description: "Supabase Auth(GitHub 로그인) access token",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "collectToken", {
    type: "apiKey",
    in: "header",
    name: "x-collect-token",
    description: "수집 엔드포인트 비밀 토큰 (서버 COLLECT_TOKEN)",
  });
  app.doc31("/api/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "IT News Hub API",
      version: "0.1.0",
      description:
        "package-lock.json 버전 점검과 보안 권고·개발 뉴스 피드. LLM 을 쓰지 않으며 같은 입력에는 같은 결과가 나온다. 취약점 설명은 OSV 영어 원문 그대로다.",
    },
    tags: [
      { name: "Scan", description: "버전 점검 (비회원 가능, 저장하지 않음)" },
      { name: "Feed", description: "보안 권고·뉴스" },
      { name: "Projects", description: "회원 프로젝트 (GitHub 로그인)" },
      { name: "GitHub", description: "GitHub App 레포 연결 (Contents·Metadata 읽기 권한만)" },
      { name: "System", description: "상태 확인·수집" },
    ],
  });
  app.get("/api/reference", Scalar({ url: "/api/openapi.json", pageTitle: "IT News Hub API Reference" }));

  return app;
}
