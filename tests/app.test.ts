import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import { fakeVuln, mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const lock = (deps: Record<string, string>) =>
  JSON.stringify({
    name: "app",
    lockfileVersion: 3,
    packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v }])) },
  });

function setup() {
  const repo = new MemoryRepo();
  const fetch = mockFetch(
    osvRoute({ "a@1.0.0": ["GHSA-a"] }, { "GHSA-a": fakeVuln("GHSA-a", "a", ["1.0.1"], { label: "HIGH" }) }),
    npmRoute({ a: npmDoc(["1.0.0", "1.0.1"], "1.0.1"), b: npmDoc(["2.0.0"], "2.0.0") }),
  );
  const app = createApp({
    repo,
    fetch,
    env: { COLLECT_TOKEN: "secret-token" },
    authenticate: async (t) => (t === "good" ? { id: "11111111-1111-1111-1111-111111111111", email: "dev@example.com" } : null),
  });
  return { repo, app };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://local${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("비회원 데이터는 서버에 저장되지 않는다 (T-21)", () => {
  test("/api/scan/lockfile 과 /api/scan 은 DB 쓰기를 하지 않는다", async () => {
    const { app, repo } = setup();
    const r1 = await app.fetch(post("/api/scan/lockfile", { content: lock({ a: "1.0.0", b: "2.0.0" }) }));
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as any;
    expect(j1.packages.map((p: any) => ({ name: p.name, version: p.version }))).toEqual([{ name: "a", version: "1.0.0" }, { name: "b", version: "2.0.0" }]);
    expect(j1.results[0].name).toBe("a");
    expect(j1.results[0].recommended).toBe("1.0.1");
    const r2 = await app.fetch(post("/api/scan", { packages: j1.packages }));
    expect(r2.status).toBe(200);
    expect(repo.writes).toEqual([]);
    expect(repo.projects.size + repo.deps.size + repo.results.size).toBe(0);
  });

  test("package.json 업로드는 422 와 안내", async () => {
    const { app } = setup();
    const r = await app.fetch(post("/api/scan/lockfile", { content: JSON.stringify({ name: "x", dependencies: { a: "^1" } }) }));
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).code).toBe("package_json");
  });
});

describe("수집 엔드포인트 토큰 (T-20)", () => {
  test("토큰 없거나 틀리면 401", async () => {
    const { app } = setup();
    expect((await app.fetch(post("/api/collect", {}))).status).toBe(401);
    expect((await app.fetch(post("/api/collect", {}, { "x-collect-token": "wrong" }))).status).toBe(401);
  });
});

describe("회원 프로젝트", () => {
  test("로그인 없이 401, 저장·재업로드로 해결됨", async () => {
    const { app, repo } = setup();
    expect((await app.fetch(new Request("http://local/api/projects"))).status).toBe(401);
    const auth = { authorization: "Bearer good" };
    const c = await app.fetch(post("/api/projects", { name: "my", content: lock({ a: "1.0.0" }) }, auth));
    expect(c.status).toBe(201);
    const { project } = (await c.json()) as any;
    expect(repo.deps.get(project.id)).toEqual([{ name: "a", version: "1.0.0" }]);
    const rows1 = await repo.getCheckResults(project.id);
    expect(rows1[0]!.status).toBe("change_required");
    const u = await app.fetch(
      new Request(`http://local/api/projects/${project.id}/lockfile`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ content: lock({ a: "1.0.1" }) }),
      }),
    );
    expect(u.status).toBe(200);
    const rows2 = await repo.getCheckResults(project.id);
    expect(rows2.map((r) => [r.installedVersion, r.status])).toEqual([["1.0.1", "resolved"]]);
    // 남의 프로젝트는 404
    const other = await app.fetch(new Request(`http://local/api/projects/${project.id}`, { headers: { authorization: "Bearer bad" } }));
    expect(other.status).toBe(401);
  });
});
