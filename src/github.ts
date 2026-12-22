import { createHmac, createSign } from "node:crypto";
import { safeEqual } from "./auth";
import { fetchWithTimeout, HttpError, type FetchLike } from "./http";
import { LOCK_FILE_NAMES } from "./lockfile";

/**
 * GitHub App 연동 (레포에서 package-lock.json 가져오기).
 *
 * 권한: Contents 읽기, Metadata 읽기만. 사용자가 설치할 레포를 고른다.
 * 비밀 값(개인 키·클라이언트 시크릿·웹훅 시크릿)은 환경 변수에서만 읽고, 설치 토큰은 메모리에만 1시간 이내로 둔다.
 * 사용자 토큰은 설치 확인에 한 번 쓰고 바로 폐기한다 (저장하지 않음).
 */
export interface GitHubAppConfig {
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string | null;
}

export function githubAppConfigFromEnv(env: Record<string, string | undefined>): GitHubAppConfig | null {
  const slug = env.GITHUB_APP_SLUG?.trim();
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  // Render 에 여러 줄 그대로 넣어도, \n 으로 이어 넣어도 읽는다
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  if (!slug || !clientId || !clientSecret || !privateKey) return null;
  return { slug, clientId, clientSecret, privateKey, webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET?.trim() || null };
}

export interface GhInstallation {
  installationId: number;
  accountLogin: string;
  accountType: string;
}
export interface GhRepo {
  installationId: number;
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

/** 사용자에게 보여 줄 수 있는 오류 (내부 주소·토큰 없음) */
export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const API = "https://api.github.com";
/** 서버가 받는 lock 파일 상한 (업로드 상한과 같다) */
export const MAX_LOCK_BYTES = 15 * 1024 * 1024;
/** 레포 이름 (owner/name). 표시·검증용 */
export const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/** 레포에서 찾는 패키지 파일 종류. manifest(package.json)와 bun-binary(bun.lockb)는 고를 수 없고 안내만 한다 */
export type PackageFileKind = "npm" | "yarn" | "pnpm" | "bun" | "bun-binary" | "manifest";
const FILE_KIND: Record<string, PackageFileKind> = {
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "yarn.lock": "yarn",
  "pnpm-lock.yaml": "pnpm",
  "bun.lock": "bun",
  "bun.lockb": "bun-binary",
  "package.json": "manifest",
};
export interface PackageFolder {
  /** 레포 안 폴더 ("" = 루트) */
  dir: string;
  files: { path: string; name: string; kind: PackageFileKind; supported: boolean; suggested: boolean }[];
}

/** 테스트·예시용 폴더의 lock 은 실제 의존성이 아니다 (일부러 취약한 버전을 넣기도 한다). 기본 선택에서 뺀다 */
const SAMPLE_DIR = /(^|\/)(tests?|__tests__|spec|specs|fixtures?|__fixtures__|examples?|samples?|e2e|demo|docs?)(\/|$)/i;

/** lock 파일 경로 검증: 상대 경로, .. 없음, node_modules 밖, 점검할 수 있는 lock 파일 이름 */
export function isLockPath(p: string): boolean {
  if (p.length > 400 || p.startsWith("/") || p.includes("\\")) return false;
  const parts = p.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return false;
  if (parts.includes("node_modules")) return false;
  return (LOCK_FILE_NAMES as readonly string[]).includes(parts[parts.length - 1]!);
}

/** 트리의 파일 경로들 → 패키지 파일이 있는 폴더별 묶음 (루트 먼저, 얕은 폴더부터) */
export function groupPackageFiles(paths: string[]): PackageFolder[] {
  const byDir = new Map<string, PackageFolder>();
  for (const path of paths) {
    const parts = path.split("/");
    if (parts.includes("node_modules") || parts.some((x) => x.startsWith(".") && x !== ".")) continue;
    const name = parts[parts.length - 1]!;
    const kind = FILE_KIND[name];
    if (!kind) continue;
    const dir = parts.slice(0, -1).join("/");
    const f = byDir.get(dir) ?? { dir, files: [] };
    const supported = kind !== "manifest" && kind !== "bun-binary";
    f.files.push({ path, name, kind, supported, suggested: supported && !SAMPLE_DIR.test(dir) });
    byDir.set(dir, f);
  }
  const order = Object.keys(FILE_KIND);
  return [...byDir.values()]
    .map((f) => ({ ...f, files: f.files.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)) }))
    .sort((a, b) => (a.dir === "" ? -1 : b.dir === "" ? 1 : a.dir.split("/").length - b.dir.split("/").length || (a.dir < b.dir ? -1 : 1)));
}

/** GitHub 웹훅 서명 확인 (X-Hub-Signature-256: sha256=<hex>) */
export function verifyWebhookSignature(secret: string, body: string, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return safeEqual(header, expected);
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export class GitHubApp {
  private tokens = new Map<number, { token: string; exp: number }>();

  constructor(
    readonly cfg: GitHubAppConfig,
    private fetchFn: FetchLike,
    private now: () => number = Date.now,
  ) {}

  get installUrl() {
    return `https://github.com/apps/${encodeURIComponent(this.cfg.slug)}/installations/new`;
  }
  /** 이미 설치한 사람이 연결만 다시 확인할 때 (같은 콜백으로 code 가 온다) */
  get authorizeUrl() {
    return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(this.cfg.clientId)}`;
  }

  /** App 인증 JWT (RS256, iss = Client ID, 유효 9분) */
  appJwt(): string {
    const iat = Math.floor(this.now() / 1000) - 60;
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify({ iat, exp: iat + 600 - 60, iss: this.cfg.clientId }));
    const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(this.cfg.privateKey);
    return `${header}.${payload}.${b64url(sig)}`;
  }

  private async req(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
    const res = await fetchWithTimeout(this.fetchFn, url, {
      timeoutMs: 20000,
      ...init,
      headers: { "user-agent": "it-news-hub", "x-github-api-version": "2022-11-28", accept: "application/vnd.github+json", ...(init.headers as Record<string, string>) },
    });
    return res;
  }

  private async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await this.req(url, init);
    if (!res.ok) throw new HttpError(res.status, url.replace(/\?.*$/, ""));
    return (await res.json()) as T;
  }

  /** 설치 토큰 (만료 5분 전까지 메모리에서 다시 쓴다) */
  async installationToken(installationId: number): Promise<string> {
    const hit = this.tokens.get(installationId);
    if (hit && hit.exp - 5 * 60_000 > this.now()) return hit.token;
    const j = await this.json<{ token: string; expires_at: string }>(`${API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.appJwt()}` },
    });
    this.tokens.set(installationId, { token: j.token, exp: Date.parse(j.expires_at) });
    return j.token;
  }

  private async asInstallation<T>(installationId: number, url: string, accept?: string): Promise<T> {
    const token = await this.installationToken(installationId);
    return this.json<T>(url, { headers: { authorization: `Bearer ${token}`, ...(accept ? { accept } : {}) } });
  }

  // ── 설치 확인 (사용자 토큰) ──

  /** 콜백 code → 사용자 토큰 */
  async exchangeCode(code: string): Promise<string> {
    const body = new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, code });
    const res = await this.req("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!res.ok || !j.access_token) throw new GitHubError(400, "GitHub 인증 코드가 만료됐거나 이미 쓰였습니다. 다시 연결해 주세요");
    return j.access_token;
  }

  async userOf(userToken: string): Promise<{ id: number; login: string }> {
    return this.json(`${API}/user`, { headers: { authorization: `Bearer ${userToken}` } });
  }

  /** 이 사용자가 접근할 수 있는 이 App 의 설치 목록 */
  async userInstallations(userToken: string): Promise<GhInstallation[]> {
    const out: GhInstallation[] = [];
    for (let page = 1; page <= 10; page++) {
      const j = await this.json<{ installations: { id: number; account: { login: string; type: string } | null }[] }>(
        `${API}/user/installations?per_page=100&page=${page}`,
        { headers: { authorization: `Bearer ${userToken}` } },
      );
      for (const i of j.installations) out.push({ installationId: i.id, accountLogin: i.account?.login ?? "", accountType: i.account?.type ?? "" });
      if (j.installations.length < 100) break;
    }
    return out;
  }

  /** 다 쓴 사용자 토큰 폐기 (실패해도 8시간 뒤 만료된다) */
  async revokeUserToken(userToken: string): Promise<void> {
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString("base64");
    await this.req(`${API}/applications/${encodeURIComponent(this.cfg.clientId)}/token`, {
      method: "DELETE",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
      body: JSON.stringify({ access_token: userToken }),
    }).catch(() => {});
  }

  // ── 레포 읽기 (설치 토큰) ──

  async listRepos(installationId: number): Promise<GhRepo[]> {
    const out: GhRepo[] = [];
    for (let page = 1; page <= 5; page++) {
      const j = await this.asInstallation<{ repositories: any[] }>(installationId, `${API}/installation/repositories?per_page=100&page=${page}`);
      for (const r of j.repositories) out.push({ installationId, id: r.id, fullName: r.full_name, private: !!r.private, defaultBranch: r.default_branch });
      if (j.repositories.length < 100) break;
    }
    return out;
  }

  async getRepo(installationId: number, repoId: number): Promise<GhRepo> {
    const r = await this.asInstallation<any>(installationId, `${API}/repositories/${repoId}`);
    return { installationId, id: r.id, fullName: r.full_name, private: !!r.private, defaultBranch: r.default_branch };
  }

  /**
   * 브랜치의 모든 파일과 blob sha·크기 (호출 한 번으로 lock 파일들이 바뀌었는지 안다).
   * 파일 10만 개나 응답 7MB 를 넘으면 GitHub 가 목록을 잘라 준다(truncated). 그때는 루트 폴더만 따로 읽어 합친다.
   * 나머지 폴더는 빠졌을 수 있으니 필요한 파일은 fileInfo 로 경로를 직접 조회한다.
   */
  async treeBlobs(installationId: number, repoId: number, branch: string): Promise<{ blobs: Map<string, { sha: string; size: number }>; truncated: boolean }> {
    type Tree = { tree: { path: string; type: string; sha: string; size?: number }[]; truncated: boolean };
    const url = `${API}/repositories/${repoId}/git/trees/${encodeURIComponent(branch)}`;
    const j = await this.asInstallation<Tree>(installationId, `${url}?recursive=1`);
    const root = j.truncated ? (await this.asInstallation<Tree>(installationId, url)).tree : [];
    const blobs = new Map<string, { sha: string; size: number }>();
    for (const t of [...j.tree, ...root]) if (t.type === "blob") blobs.set(t.path, { sha: t.sha, size: t.size ?? 0 });
    return { blobs, truncated: j.truncated };
  }

  /** 브랜치 안의 패키지 파일(lock 파일·package.json)을 폴더별로 (node_modules·숨김 폴더 제외, 최대 100개 폴더) */
  async findPackageFiles(installationId: number, repoId: number, branch: string): Promise<{ folders: PackageFolder[]; truncated: boolean }> {
    const t = await this.treeBlobs(installationId, repoId, branch);
    const folders = groupPackageFiles([...t.blobs.keys()]);
    return { folders: folders.slice(0, 100), truncated: t.truncated || folders.length > 100 };
  }

  private contentsUrl(repoId: number, path: string, ref: string) {
    return `${API}/repositories/${repoId}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
  }

  /** 파일 하나의 blob sha·크기를 경로로 직접 조회한다. 파일이 없으면 null (object 형식이라 1MB 넘는 파일도 크기를 준다) */
  async fileInfo(installationId: number, repoId: number, path: string, ref: string): Promise<{ sha: string; size: number } | null> {
    try {
      const j = await this.asInstallation<{ type?: string; sha: string; size?: number }>(
        installationId,
        this.contentsUrl(repoId, path, ref),
        "application/vnd.github.object+json",
      );
      return j.type === "file" ? { sha: j.sha, size: j.size ?? 0 } : null;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
  }

  /** 파일 내용 (raw, 최대 15MB) */
  async lockText(installationId: number, repoId: number, path: string, ref: string, size: number): Promise<string> {
    if (size > MAX_LOCK_BYTES) throw new GitHubError(413, "lock 파일이 너무 큽니다 (15MB 이하)");
    const token = await this.installationToken(installationId);
    const res = await this.req(this.contentsUrl(repoId, path, ref), {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw+json" },
      timeoutMs: 60000,
    });
    if (!res.ok) throw new HttpError(res.status, "contents");
    return res.text();
  }
}

/** GitHub 호출 오류를 화면에 보일 문장으로 */
export function githubErrorMessage(e: unknown): string {
  if (e instanceof GitHubError) return e.message;
  const status = e instanceof HttpError ? e.status : null;
  if (status === 404) return "레포나 lock 파일을 찾지 못했습니다. GitHub App 의 레포 선택에서 빠졌거나 파일이 옮겨졌을 수 있습니다";
  if (status === 401 || status === 403) return "GitHub 가 접근을 거부했습니다. App 설치가 해제됐거나 권한이 바뀌었을 수 있습니다";
  if (status === 429) return "GitHub 요청 한도에 걸렸습니다. 잠시 뒤 다시 시도합니다";
  if (status && status >= 500) return "GitHub 가 잠시 응답하지 않습니다";
  if (/시간 초과|abort/i.test((e as Error)?.message ?? "")) return "GitHub 응답 시간 초과";
  return "GitHub 에서 가져오지 못했습니다";
}
