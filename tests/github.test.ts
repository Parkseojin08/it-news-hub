import { describe, expect, test } from "bun:test";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import { GitHubApp, groupPackageFiles, isLockPath, verifyWebhookSignature } from "../src/github";
import { MAX_PACKAGES } from "../src/lockfile";
import { fakeVuln, json, mockFetch, npmDoc, npmRoute, osvRoute, type Route } from "./helpers";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const WEBHOOK_SECRET = "hook-secret";
const USER = "11111111-1111-1111-1111-111111111111";

const lockText = (deps: Record<string, string>) =>
  JSON.stringify({
    name: "app",
    lockfileVersion: 3,
    packages: {
      "": { name: "app", dependencies: Object.fromEntries(Object.keys(deps).map((n) => [n, "^1.0.0"])) },
      ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v }])),
    },
  });

const yarnText = (deps: Record<string, string>) =>
  "# yarn lockfile v1\n\n" +
  Object.entries(deps)
    .map(([n, v]) => `${n}@^${v}:\n  version "${v}"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-${v}.tgz"\n`)
    .join("\n");

/** 가짜 GitHub. 레포 me/app = 루트 package-lock.json + client/yarn.lock + 테스트 예시 lock. setFile 로 내용·sha 를 바꾼다 */
function fakeGithub() {
  const state = {
    manifests: ["package.json", "client/package.json", "server/package.json"],
    truncated: false,
    /** 잘린 목록에서 빠지는 경로 (truncated 일 때만. 직접 조회하면 나온다) */
    hidden: [] as string[],
    /** 직접 조회가 500 으로 실패하는 경로 */
    failing: [] as string[],
    /** 경로로 직접 조회한 기록 */
    lookups: [] as string[],
    defaultBranch: "main",
    fullName: "me/app",
    files: {
      "package-lock.json": { text: lockText({ a: "1.0.0" }), sha: "s1" },
      "client/yarn.lock": { text: yarnText({ a: "1.0.0", b: "2.0.0" }), sha: "y1" },
      "tests/fixtures/package-lock.json": { text: lockText({ a: "1.0.0" }), sha: "t1" },
    } as Record<string, { text: string; sha: string }>,
    revoked: [] as string[],
    rawReads: 0,
    ghUserId: 42,
  };
  const route: Route = (url, init) => {
    const method = init?.method ?? "GET";
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
    const accept = (init?.headers as Record<string, string> | undefined)?.accept ?? "";
    if (url === "https://github.com/login/oauth/access_token") {
      const code = new URLSearchParams(String(init?.body)).get("code");
      return code === "good" ? json({ access_token: "ghu_user", token_type: "bearer" }) : json({ error: "bad_verification_code" });
    }
    if (!url.startsWith("https://api.github.com/")) return undefined;
    const path = url.slice("https://api.github.com".length);
    if (path === "/user") return auth === "Bearer ghu_user" ? json({ id: state.ghUserId, login: "me" }) : json({}, 401);
    if (path.startsWith("/user/installations")) return json({ total_count: 1, installations: [{ id: 7, account: { login: "me", type: "User" } }] });
    if (method === "DELETE" && path.startsWith("/applications/")) {
      state.revoked.push(JSON.parse(String(init?.body)).access_token);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/app/installations/7/access_tokens") {
      if (!auth.startsWith("Bearer ey")) return json({}, 401);
      return json({ token: "ghs_inst", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (method === "POST" && path.startsWith("/app/installations/")) return json({ message: "Not Found" }, 404);
    if (auth !== "Bearer ghs_inst") return json({}, 401);
    const info = { id: 100, full_name: state.fullName, private: true, default_branch: state.defaultBranch };
    if (path.startsWith("/installation/repositories")) return json({ repositories: [info] });
    if (path === "/repositories/100") return json(info);
    const blobs = [
      ...Object.entries(state.files).map(([p, f]) => ({ path: p, type: "blob", sha: f.sha, size: f.text.length })),
      ...state.manifests.map((p, i) => ({ path: p, type: "blob", sha: `m${i}`, size: 10 })),
      { path: "node_modules/x/package-lock.json", type: "blob", sha: "n1", size: 10 },
      { path: "README.md", type: "blob", sha: "r1", size: 10 },
    ];
    // 기본 브랜치가 아닌 이름으로 물으면 404 (예전 브랜치가 지워진 레포)
    const tree = `/repositories/100/git/trees/${state.defaultBranch}`;
    if (path === `${tree}?recursive=1`) {
      return json({ truncated: state.truncated, tree: state.truncated ? blobs.filter((b) => !state.hidden.includes(b.path)) : blobs });
    }
    if (path === tree) return json({ truncated: false, tree: [...blobs.filter((b) => !b.path.includes("/")), { path: "client", type: "tree", sha: "d1" }] });
    const [file, ref] = path.startsWith("/repositories/100/contents/") ? path.slice("/repositories/100/contents/".length).split("?ref=") : [];
    if (file && ref === state.defaultBranch && accept === "application/vnd.github.object+json") {
      const p = decodeURIComponent(file);
      state.lookups.push(p);
      if (state.failing.includes(p)) return json({ message: "Server Error" }, 500);
      const b = blobs.find((x) => x.path === p);
      return b ? json({ type: "file", path: p, sha: b.sha, size: b.size, content: "" }) : json({ message: "Not Found" }, 404);
    }
    if (file && ref === state.defaultBranch && accept === "application/vnd.github.raw+json") {
      const f = state.files[decodeURIComponent(file)];
      if (!f) return json({ message: "Not Found" }, 404);
      state.rawReads++;
      return new Response(f.text, { status: 200 });
    }
    if (path.startsWith("/repositories/")) return json({ message: "Not Found" }, 404);
    return undefined;
  };
  return { state, route };
}

function setup(opts: { githubId?: string | null } = {}) {
  const repo = new MemoryRepo();
  const gh = fakeGithub();
  const fetch = mockFetch(
    gh.route,
    osvRoute({ "a@1.0.0": ["GHSA-a"] }, { "GHSA-a": fakeVuln("GHSA-a", "a", ["1.0.1"], { label: "HIGH" }) }),
    npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1"), b: npmDoc(["2.0.0"], "2.0.0") }),
  );
  const github = new GitHubApp({ slug: "it-news-hub", clientId: "Iv1.test", clientSecret: "cs", privateKey: PEM, webhookSecret: WEBHOOK_SECRET }, fetch);
  const tasks: Promise<unknown>[] = [];
  const app = createApp({
    repo,
    fetch,
    github,
    defer: (t) => tasks.push(t),
    env: { COLLECT_TOKEN: "secret-token" },
    authenticate: async (t) =>
      t === "good" ? { id: USER, email: "dev@example.com", githubId: opts.githubId === undefined ? "42" : opts.githubId } : null,
  });
  return { repo, app, gh, tasks, fetch };
}

const auth = { authorization: "Bearer good" };
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) =>
  new Request(`http://local${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const signed = (event: string, payload: unknown) => {
  const body = JSON.stringify(payload);
  return new Request("http://local/api/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex"),
    },
    body,
  });
};

async function linkAndCreate(s: ReturnType<typeof setup>) {
  expect((await s.app.fetch(call("POST", "/api/github/link", { code: "good" }))).status).toBe(200);
  const r = await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json", "client/yarn.lock"] }));
  expect(r.status).toBe(201);
  return ((await r.json()) as any).project;
}

describe("GitHub App 기본 도구", () => {
  test("App JWT: RS256, iss = Client ID, 만료 10분 안", () => {
    const app = new GitHubApp({ slug: "s", clientId: "Iv1.test", clientSecret: "x", privateKey: PEM, webhookSecret: null }, mockFetch(), () => 1_800_000_000_000);
    const [h, p, sig] = app.appJwt().split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims.iss).toBe("Iv1.test");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(claims.iat).toBeLessThan(1_800_000_000);
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  test("웹훅 서명 확인", () => {
    const body = '{"a":1}';
    const good = "sha256=" + createHmac("sha256", "k").update(body).digest("hex");
    expect(verifyWebhookSignature("k", body, good)).toBe(true);
    expect(verifyWebhookSignature("k", body + " ", good)).toBe(false);
    expect(verifyWebhookSignature("other", body, good)).toBe(false);
    expect(verifyWebhookSignature("k", body, undefined)).toBe(false);
  });

  test("lock 파일 경로 검증", () => {
    expect(isLockPath("package-lock.json")).toBe(true);
    expect(isLockPath("packages/web/package-lock.json")).toBe(true);
    for (const ok of ["client/yarn.lock", "server/pnpm-lock.yaml", "bun.lock", "a/npm-shrinkwrap.json"]) expect(isLockPath(ok)).toBe(true);
    for (const no of ["package.json", "bun.lockb", "client/node_modules/x/yarn.lock"]) expect(isLockPath(no)).toBe(false);
    for (const bad of ["../package-lock.json", "/package-lock.json", "a//package-lock.json", "node_modules/x/package-lock.json", "package.json", "a\\package-lock.json", "./package-lock.json"]) {
      expect(isLockPath(bad)).toBe(false);
    }
  });
});

test("패키지 파일 폴더별 묶음: 루트 먼저, 숨김 폴더·node_modules 제외, bun.lockb 는 고를 수 없음", () => {
  const g = groupPackageFiles(["web/bun.lock", "bun.lockb", "package.json", ".github/package.json", "a/b/package.json", "a/node_modules/c/package.json", "web/package.json"]);
  expect(g.map((f) => [f.dir, f.files.map((x) => `${x.name}:${x.supported}`)])).toEqual([
    ["", ["bun.lockb:false", "package.json:false"]],
    ["web", ["bun.lock:true", "package.json:false"]],
    ["a/b", ["package.json:false"]],
  ]);
});

describe("설치 확인 (installation_id 를 믿지 않는다)", () => {
  test("로그인한 계정과 다른 GitHub 계정으로 승인하면 저장하지 않고, 사용자 토큰은 폐기한다", async () => {
    const s = setup();
    s.gh.state.ghUserId = 999;
    const r = await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    expect(r.status).toBe(403);
    expect(await s.repo.listGithubInstallations(USER)).toEqual([]);
    expect(s.gh.state.revoked).toEqual(["ghu_user"]);
  });

  test("같은 계정이면 접근 가능한 설치를 저장하고 토큰은 폐기한다", async () => {
    const s = setup();
    const r = await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.installations).toEqual([{ installationId: 7, accountLogin: "me", accountType: "User" }]);
    expect(j.installUrl).toBe("https://github.com/apps/it-news-hub/installations/new");
    expect(s.gh.state.revoked).toEqual(["ghu_user"]);
  });

  test("만료된 code, GitHub 로그인이 아닌 계정, 로그인 없음", async () => {
    expect((await setup().app.fetch(call("POST", "/api/github/link", { code: "old" }))).status).toBe(400);
    expect((await setup({ githubId: null }).app.fetch(call("POST", "/api/github/link", { code: "good" }))).status).toBe(403);
    expect((await setup().app.fetch(call("GET", "/api/github/repos", undefined, {}))).status).toBe(401);
  });

  test("확인하지 않은 설치로는 레포를 읽거나 프로젝트를 만들 수 없다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    expect((await s.app.fetch(call("GET", "/api/github/lockfiles?installationId=8&repoId=100"))).status).toBe(403);
    expect((await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 8, repoId: 100, paths: ["package-lock.json"] }))).status).toBe(403);
  });
});

const collect = async (s: ReturnType<typeof setup>) =>
  ((await (await s.app.fetch(call("POST", "/api/collect", undefined, { "x-collect-token": "secret-token" }))).json()) as any).repos;
const rowsOf = async (s: ReturnType<typeof setup>, id: string) =>
  (await s.repo.getCheckResults(id)).map((x) => [`${x.packageName}@${x.installedVersion}`, x.status, (x.result.sources ?? []).join(",")]).sort();

describe("레포 하나 = 프로젝트 하나, 그 안의 lock 파일 여러 개", () => {
  test("레포 목록과 폴더별 패키지 파일 (node_modules 제외, 테스트 예시 폴더는 기본 선택 아님)", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    const repos = (await (await s.app.fetch(call("GET", "/api/github/repos"))).json()) as any;
    expect(repos.repos.map((r: any) => r.fullName)).toEqual(["me/app"]);
    const lf = (await (await s.app.fetch(call("GET", "/api/github/lockfiles?installationId=7&repoId=100"))).json()) as any;
    expect(lf.folders.map((f: any) => [f.dir, f.files.map((x: any) => `${x.name}:${x.kind}:${x.supported}:${x.suggested}`)])).toEqual([
      ["", ["package-lock.json:npm:true:true", "package.json:manifest:false:false"]],
      ["client", ["yarn.lock:yarn:true:true", "package.json:manifest:false:false"]],
      ["server", ["package.json:manifest:false:false"]],
      ["tests/fixtures", ["package-lock.json:npm:true:false"]],
    ]);
    expect(lf.repo.defaultBranch).toBe("main");
  });

  test("여러 lock 을 묶어 만들면 같은 버전은 한 번만 점검하고 어느 파일에 있는지 남긴다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    expect((await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["../package-lock.json"] }))).status).toBe(400);
    expect((await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package.json"] }))).status).toBe(400);
    const r = await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json", "client/yarn.lock"] }));
    expect(r.status).toBe(201);
    const j = (await r.json()) as any;
    expect(j.project.name).toBe("app");
    expect(j.project.repo.files).toEqual([
      { path: "client/yarn.lock", format: "yarn", sha: "y1", packages: 2, error: null, manifest: true },
      { path: "package-lock.json", format: "npm", sha: "s1", packages: 1, error: null, manifest: true },
    ]);
    expect(await rowsOf(s, j.project.id)).toEqual([
      ["a@1.0.0", "change_required", "client/yarn.lock,package-lock.json"],
      ["b@2.0.0", "none", "client/yarn.lock"],
    ]);
    // 위치 정보는 파일별로, 그 파일의 패키지 관리자와 함께 남는다 (고치는 명령어를 그 폴더·도구 기준으로)
    const a = (await s.repo.getCheckResults(j.project.id)).find((x) => x.packageName === "a")!;
    expect(Object.fromEntries(Object.entries(a.result.viaBySource ?? {}).map(([k, v]) => [k, v.pm]))).toEqual({ "client/yarn.lock": "yarn", "package-lock.json": undefined });
  });

  test("같은 레포를 다시 가져와도 프로젝트는 하나다 (묶을 파일만 바뀌고 이름은 그대로)", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const again = await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json"], name: "다른 이름" }));
    expect(again.status).toBe(200);
    const j = (await again.json()) as any;
    expect([j.project.id, j.project.name]).toEqual([p.id, p.name]);
    expect(j.project.repo.files.map((f: any) => f.path)).toEqual(["package-lock.json"]);
    expect((await s.repo.listProjects(USER)).length).toBe(1);

    // 읽지 못하는 파일을 고르면 전에 묶은 파일로 되돌리고 프로젝트는 남긴다
    s.gh.state.files["broken/package-lock.json"] = { text: "not a lock", sha: "x1" };
    expect((await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["broken/package-lock.json"] }))).status).toBe(422);
    expect((await s.repo.listProjects(USER)).map((x) => x.repo!.files.map((f) => f.path))).toEqual([["package-lock.json"]]);
    expect((await rowsOf(s, p.id)).length).toBeGreaterThan(0);
  });

  test("두 번 눌러 동시에 가져와도 하나만 만든다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    const go = () => s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json"] }));
    const statuses = (await Promise.all([go(), go()])).map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect((await s.repo.listProjects(USER)).length).toBe(1);
  });

  test("고른 파일을 하나도 읽지 못하면 프로젝트를 남기지 않는다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    s.gh.state.files["broken/package-lock.json"] = { text: "not a lock", sha: "x1" };
    const r = await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["broken/package-lock.json"] }));
    expect(r.status).toBe(422);
    expect(await s.repo.listProjects(USER)).toEqual([]);
  });

  test("수집 때: 어느 파일도 바뀌지 않으면 내용을 받지 않고, 바뀌면 묶음 전체를 다시 점검한다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const reads = s.gh.state.rawReads;
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 0 });
    expect(s.gh.state.rawReads).toBe(reads);

    // 루트만 고쳐도 client 에 a@1.0.0 이 남아 있으면 여전히 변경 필요
    s.gh.state.files["package-lock.json"] = { text: lockText({ a: "1.0.1" }), sha: "s2" };
    expect(await collect(s)).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(await rowsOf(s, p.id)).toEqual([
      ["a@1.0.0", "change_required", "client/yarn.lock"],
      ["a@1.0.1", "none", "package-lock.json"],
      ["b@2.0.0", "none", "client/yarn.lock"],
    ]);
    // client 까지 고치면 해결됨
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ a: "1.0.1", b: "2.0.0" }), sha: "y2" };
    await collect(s);
    expect(await rowsOf(s, p.id)).toEqual([
      ["a@1.0.1", "resolved", "client/yarn.lock,package-lock.json"],
      ["b@2.0.0", "none", "client/yarn.lock"],
    ]);
    expect((await s.repo.getProject(p.id))!.repo!.files.map((f) => f.sha)).toEqual(["y2", "s2"]);
  });

  test("lock 옆에 package.json 이 있는지 남긴다: lock 이 그대로여도 따라가고, 확인하지 못했으면 없다고 하지 않는다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const manifests = async () => Object.fromEntries((await s.repo.getProject(p.id))!.repo!.files.map((f) => [f.path, f.manifest]));
    expect(await manifests()).toEqual({ "client/yarn.lock": true, "package-lock.json": true });

    const reads = s.gh.state.rawReads;
    s.gh.state.manifests = ["package.json"];
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 0 });
    expect(await manifests()).toEqual({ "client/yarn.lock": false, "package-lock.json": true });
    expect(s.gh.state.rawReads).toBe(reads); // lock 내용은 다시 받지 않는다

    // 목록이 잘렸으면 직접 조회한다. 그 조회가 실패하면 모름(null), 404 면 없음(false)
    s.gh.state.truncated = true;
    s.gh.state.failing = ["client/package.json"];
    await collect(s);
    expect(await manifests()).toEqual({ "client/yarn.lock": null, "package-lock.json": true });
    s.gh.state.failing = [];
    await collect(s);
    expect(await manifests()).toEqual({ "client/yarn.lock": false, "package-lock.json": true });

    // 이 칸이 없던 예전 기록도 다음 확인 때 채워진다
    const old = (await s.repo.getProject(p.id))!.repo!.files.map(({ manifest: _m, ...f }) => f);
    await s.repo.recordRepoSync(p.id, { at: "2026-12-21T00:00:00.000Z", error: null, files: old });
    s.gh.state.truncated = false;
    await collect(s);
    expect(await manifests()).toEqual({ "client/yarn.lock": false, "package-lock.json": true });
    // 화면이 읽는 응답에도 들어 있다
    const j = (await (await s.app.fetch(call("GET", `/api/projects/${p.id}`))).json()) as any;
    expect(j.project.repo.files.map((f: any) => f.manifest).sort()).toEqual([false, true]);
  });

  test("한 파일이 사라지면 그 파일만 오류로 두고 지난 결과를 이어받는다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    delete s.gh.state.files["client/yarn.lock"];
    s.gh.state.files["package-lock.json"] = { text: lockText({ a: "1.0.1" }), sha: "s2" };
    await collect(s);
    const proj = (await s.repo.getProject(p.id))!;
    expect(proj.repo!.error).toBe("lock 파일 1개를 읽지 못했습니다");
    expect(proj.repo!.files.find((f) => f.path === "client/yarn.lock")!.error).toContain("찾지 못했습니다");
    expect((await rowsOf(s, p.id)).map((r) => r[0])).toEqual(["a@1.0.0", "a@1.0.1", "b@2.0.0"]);
  });

  test("묶을 파일 바꾸기: 예시 lock 을 빼면 그 파일에만 있던 패키지가 빠지고 바로 다시 점검한다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    const created = (await (
      await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json", "tests/fixtures/package-lock.json"] }))
    ).json()) as any;
    s.gh.state.files["package-lock.json"] = { text: lockText({ a: "1.0.1" }), sha: "s2" };
    const id = created.project.id;
    expect((await s.app.fetch(call("PUT", `/api/projects/${id}/repo`, { paths: ["../x/package-lock.json"] }))).status).toBe(400);
    const r = (await (await s.app.fetch(call("PUT", `/api/projects/${id}/repo`, { paths: ["package-lock.json"] }))).json()) as any;
    expect(r.outcome).toBe("updated");
    expect(r.project.repo.files.map((f: any) => f.path)).toEqual(["package-lock.json"]);
    expect(await rowsOf(s, id)).toEqual([["a@1.0.1", "resolved", "package-lock.json"]]);
  });

  test("지금 다시 가져오기, 레포 오류 기록, 연결 끊기", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const ok = (await (await s.app.fetch(call("POST", `/api/projects/${p.id}/sync`))).json()) as any;
    expect(ok.outcome).toBe("updated");

    s.repo.projects.get(p.id)!.repo!.repoId = 101; // 레포가 App 선택에서 빠진 경우
    const bad = (await (await s.app.fetch(call("POST", `/api/projects/${p.id}/sync`))).json()) as any;
    expect(bad.outcome).toBe("error");
    expect(bad.project.repo.error).toContain("찾지 못했습니다");

    const un = (await (await s.app.fetch(call("DELETE", `/api/projects/${p.id}/repo`))).json()) as any;
    expect(un.project.repo).toBeNull();
    expect((await s.app.fetch(call("POST", `/api/projects/${p.id}/sync`))).status).toBe(400);
  });
});

describe("레포가 바뀌었거나 클 때", () => {
  test("B-15: 기본 브랜치와 레포 이름이 바뀌면 따라가고 연결에도 기록한다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    s.gh.state.defaultBranch = "develop";
    s.gh.state.fullName = "me/app-renamed";
    const reads = s.gh.state.rawReads;
    // 내용이 같으면 다시 점검하지 않지만 브랜치·이름은 고친다
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 0 });
    expect(s.gh.state.rawReads).toBe(reads);
    expect((await s.repo.getProject(p.id))!.repo).toMatchObject({ branch: "develop", fullName: "me/app-renamed", error: null });

    // 새 브랜치의 내용을 읽는다
    s.gh.state.files["package-lock.json"] = { text: lockText({ a: "1.0.1" }), sha: "s2" };
    expect(await collect(s)).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect((await rowsOf(s, p.id)).map((r) => r[0])).toContain("a@1.0.1");
  });

  test("B-15: 연결에 예전 브랜치가 남아 있어도 웹훅이 알려 준 기본 브랜치의 push 를 받는다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    s.gh.state.defaultBranch = "develop";
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ a: "1.0.1", b: "2.0.0" }), sha: "y2" };
    const push = async (ref: string) => {
      const r = await s.app.fetch(
        signed("push", { ref, installation: { id: 7 }, repository: { id: 100, default_branch: "develop" }, commits: [{ modified: ["client/yarn.lock"] }] }),
      );
      return ((await r.json()) as any).queued;
    };
    expect(await push("refs/heads/main")).toBe(0);
    expect(await push("refs/heads/develop")).toBe(1);
    await Promise.all(s.tasks);
    const repo = (await s.repo.getProject(p.id))!.repo!;
    expect([repo.branch, repo.files.find((f) => f.path === "client/yarn.lock")!.sha]).toEqual(["develop", "y2"]);
  });

  test("B-18: 파일마다는 상한 안이어도 합쳐서 넘으면 저장하지 않고, 지난 결과를 두고 다음에 다시 확인한다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const before = await rowsOf(s, p.id);
    const many = (prefix: string, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, "1.0.0"]));
    const half = MAX_PACKAGES / 2 + 1;
    s.gh.state.files["package-lock.json"] = { text: lockText(many("x", half)), sha: "s2" };
    s.gh.state.files["client/yarn.lock"] = { text: yarnText(many("y", half)), sha: "y2" };
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 1 });
    const repo = (await s.repo.getProject(p.id))!.repo!;
    expect(repo.error).toContain(`${half * 2}개`);
    expect(repo.error).toContain(`${MAX_PACKAGES}개`);
    expect(repo.files.map((f) => [f.sha, f.packages])).toEqual([[null, half], [null, half]]);
    expect(await rowsOf(s, p.id)).toEqual(before);

    // 파일이 그대로여도 "바뀌지 않음" 으로 오류를 지우지 않는다. 줄어들면 정상으로 돌아온다
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 1 });
    s.gh.state.files["package-lock.json"] = { text: lockText({ a: "1.0.1" }), sha: "s3" };
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ b: "2.0.0" }), sha: "y3" };
    expect(await collect(s)).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect((await s.repo.getProject(p.id))!.repo!.error).toBeNull();
  });

  test("B-19: 목록이 잘려 lock 파일이 빠져도 경로로 직접 조회한다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    s.gh.state.truncated = true;
    s.gh.state.hidden = ["client/yarn.lock", "client/package.json", "package-lock.json", "package.json"];
    // 바뀌지 않았으면 그대로. 루트 파일은 루트 목록에서 찾으므로 따로 조회하지 않는다
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 0 });
    expect(s.gh.state.lookups.sort()).toEqual(["client/package.json", "client/yarn.lock"]);
    // 바뀌었으면 내용까지 읽는다
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ a: "1.0.1", b: "2.0.0" }), sha: "y2" };
    expect(await collect(s)).toEqual({ checked: 1, updated: 1, failed: 0 });
    const repo = (await s.repo.getProject(p.id))!.repo!;
    expect(repo.files.map((f) => [f.path, f.sha, f.error, f.manifest])).toEqual([
      ["client/yarn.lock", "y2", null, true],
      ["package-lock.json", "s1", null, true],
    ]);

    // 직접 조회가 실패하면 전체를 오류로 두고 지난 결과를 지킨다
    const before = await rowsOf(s, p.id);
    s.gh.state.failing = ["client/yarn.lock"];
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 1 });
    expect(await rowsOf(s, p.id)).toEqual(before);
    // 정말 지워졌으면 그 파일만 오류
    s.gh.state.failing = [];
    delete s.gh.state.files["client/yarn.lock"];
    await collect(s);
    expect((await s.repo.getProject(p.id))!.repo!.files.find((f) => f.path === "client/yarn.lock")!.error).toContain("찾지 못했습니다");
  });

  test("B-19: 잘린 목록에서도 루트의 패키지 파일은 고를 수 있다", async () => {
    const s = setup();
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    s.gh.state.truncated = true;
    s.gh.state.hidden = ["package-lock.json", "package.json"];
    const lf = (await (await s.app.fetch(call("GET", "/api/github/lockfiles?installationId=7&repoId=100"))).json()) as any;
    expect(lf.truncated).toBe(true);
    expect(lf.folders[0].files.map((f: any) => f.name)).toEqual(["package-lock.json", "package.json"]);
  });
});

describe("레포 연결 지키기", () => {
  test("B-14: 레포와 연결된 프로젝트에는 lock 파일을 직접 올릴 수 없다. 연결을 끊으면 된다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    const before = await rowsOf(s, p.id);
    const upload = () => s.app.fetch(call("PUT", `/api/projects/${p.id}/lockfile`, { content: lockText({ b: "2.0.0" }) }));
    const no = await upload();
    expect(no.status).toBe(409);
    expect(((await no.json()) as any).error).toContain("연결을 끊어");
    // App 설치가 해제돼 멈춘 연결도 마찬가지
    await s.repo.removeGithubInstallation(7, "해제됨");
    expect((await upload()).status).toBe(409);
    expect(await rowsOf(s, p.id)).toEqual(before);

    await s.app.fetch(call("DELETE", `/api/projects/${p.id}/repo`));
    expect((await upload()).status).toBe(200);
    expect((await rowsOf(s, p.id)).map((r) => r[0])).toEqual(["b@2.0.0"]);
  });

  test("B-08: 설치를 해제했다가 다시 연결해 같은 레포를 가져오면 그 프로젝트를 잇는다 (이름·알림 메일 그대로)", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    await s.repo.updateProject(p.id, { name: "내 이름", notifyEmail: "other@example.com" });
    await s.app.fetch(signed("installation", { action: "deleted", installation: { id: 7 } }));
    expect((await s.repo.getProject(p.id))!.repo!.installationId).toBeNull();

    const again = () => s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json"], name: "새 이름" }));
    expect((await again()).status).toBe(403); // 설치를 다시 확인하기 전
    await s.app.fetch(call("POST", "/api/github/link", { code: "good" }));
    const r = await again();
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).project.id).toBe(p.id);
    const all = await s.repo.listProjects(USER);
    expect(all.length).toBe(1);
    expect(all[0]).toMatchObject({ id: p.id, name: "내 이름", notifyEmail: "other@example.com", repo: { installationId: 7, error: null } });
    expect(await collect(s)).toEqual({ checked: 1, updated: 0, failed: 0 });
  });

  test("다른 인스턴스가 같은 레포를 먼저 저장했으면 422 로 답하고 빈 프로젝트를 남기지 않는다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    // 목록을 읽은 뒤에 저장된 것처럼: 이미 있는 프로젝트가 목록에 보이지 않는다
    const list = s.repo.listProjects.bind(s.repo);
    s.repo.listProjects = async () => [];
    const r = await s.app.fetch(call("POST", "/api/projects/from-repo", { installationId: 7, repoId: 100, paths: ["package-lock.json"] }));
    s.repo.listProjects = list;
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).error).toContain("이미 저장한 레포");
    expect((await s.repo.listProjects(USER)).map((x) => x.id)).toEqual([p.id]);
  });
});

describe("웹훅", () => {
  test("서명이 틀리면 401, 설정이 없으면 503", async () => {
    const s = setup();
    const req = new Request("http://local/api/github/webhook", { method: "POST", headers: { "x-github-event": "push", "x-hub-signature-256": "sha256=00" }, body: "{}" });
    expect((await s.app.fetch(req)).status).toBe(401);
    const noHook = createApp({ repo: new MemoryRepo(), fetch: mockFetch(), github: null, env: {}, authenticate: null });
    expect((await noHook.fetch(signed("ping", {}))).status).toBe(503);
  });

  test("push 가 lock 파일을 바꾸면 응답 뒤에 다시 점검한다. 다른 파일·브랜치면 하지 않는다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ a: "1.0.1", b: "2.0.0" }), sha: "y2" };
    const other = await s.app.fetch(signed("push", { ref: "refs/heads/main", installation: { id: 7 }, repository: { id: 100 }, commits: [{ modified: ["README.md"] }] }));
    expect(((await other.json()) as any).queued).toBe(0);
    const branch = await s.app.fetch(signed("push", { ref: "refs/heads/dev", installation: { id: 7 }, repository: { id: 100 }, commits: [{ modified: ["package-lock.json"] }] }));
    expect(((await branch.json()) as any).queued).toBe(0);

    const r = await s.app.fetch(signed("push", { ref: "refs/heads/main", installation: { id: 7 }, repository: { id: 100 }, commits: [{ modified: ["client/yarn.lock"] }] }));
    expect(r.status).toBe(202);
    expect(((await r.json()) as any).queued).toBe(1);
    await Promise.all(s.tasks);
    expect((await s.repo.getProject(p.id))!.repo!.files.find((f) => f.path === "client/yarn.lock")!.sha).toBe("y2");
  });

  test("App 설치를 해제하면 동기화를 멈추고 이유를 남긴다", async () => {
    const s = setup();
    const p = await linkAndCreate(s);
    await s.app.fetch(signed("installation", { action: "deleted", installation: { id: 7 } }));
    const after = (await s.repo.getProject(p.id))!;
    expect(after.repo!.installationId).toBeNull();
    expect(after.repo!.error).toContain("해제");
    expect(await s.repo.listGithubInstallations(USER)).toEqual([]);
    expect(await s.repo.listLinkedProjects({ limit: 10 })).toEqual([]);
  });
});

describe("레포 동기화로 새로 생긴 문제를 알린다 (B-11)", () => {
  const push = async (s: ReturnType<typeof setup>, files: string[]) => {
    await s.app.fetch(signed("push", { ref: "refs/heads/main", installation: { id: 7 }, repository: { id: 100, default_branch: "main" }, commits: [{ modified: files }] }));
    await Promise.all(s.tasks);
  };
  const setLock = (s: ReturnType<typeof setup>, deps: Record<string, string>, sha: string) => (s.gh.state.files["package-lock.json"] = { text: lockText(deps), sha });

  async function clean() {
    const s = setup();
    setLock(s, { b: "2.0.0" }, "s0");
    s.gh.state.files["client/yarn.lock"] = { text: yarnText({ b: "2.0.0" }), sha: "y0" };
    const project = await linkAndCreate(s);
    return { s, project };
  }

  test("처음 가져올 때는 알리지 않고, push 로 들어온 취약한 패키지는 한 번만 알린다", async () => {
    const first = setup();
    await linkAndCreate(first); // 처음부터 a@1.0.0 이 취약
    expect(first.repo.reports).toEqual([]);

    const { s } = await clean();
    setLock(s, { a: "1.0.0", b: "2.0.0" }, "s1");
    await push(s, ["package-lock.json"]);
    await push(s, ["package-lock.json"]);
    expect(s.repo.reports.map((r) => [r.packageName, r.payload.version, r.payload.reason, r.payload.vulnIds, r.payload.recommended])).toEqual([["a", "1.0.0", "new", ["GHSA-a"], "1.0.1"]]);
  });

  test("회원이 화면에서 다시 가져온 것은 알리지 않는다", async () => {
    const { s, project } = await clean();
    setLock(s, { a: "1.0.0", b: "2.0.0" }, "s1");
    expect((await s.app.fetch(call("POST", `/api/projects/${project.id}/sync`))).status).toBe(200);
    expect((await s.repo.getCheckResults(project.id)).find((r) => r.packageName === "a")!.status).toBe("change_required");
    expect(s.repo.reports).toEqual([]);
  });

  test("고친 뒤 같은 lock 으로 되돌리면 다시 알린다", async () => {
    const { s, project } = await clean();
    const at = (n: number) => {
      // 결과 시각이 같은 밀리초에 겹치지 않게
      for (const [k, r] of s.repo.results) if (r.projectId === project.id) s.repo.results.set(k, { ...r, checkedAt: `2026-12-2${n}T00:00:00.000Z` });
    };
    at(1);
    setLock(s, { a: "1.0.0", b: "2.0.0" }, "s1");
    await push(s, ["package-lock.json"]);
    at(2);
    setLock(s, { a: "1.0.1", b: "2.0.0" }, "s2");
    await push(s, ["package-lock.json"]);
    expect(s.repo.reports).toHaveLength(1);
    at(3);
    setLock(s, { a: "1.0.0", b: "2.0.0" }, "s1");
    await push(s, ["package-lock.json"]);
    expect(s.repo.reports.map((r) => r.payload.reason)).toEqual(["new", "new"]);
  });
});
