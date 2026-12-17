// 프로젝트 이름 바꾸기, 메일 알림 켜기·끄기, 보고 기록 (프런트 높음 5번)
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { MemoryRepo } from "../src/db/memoryRepo";
import { mockFetch, npmDoc, npmRoute, osvRoute } from "./helpers";

const lock = JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/b": { version: "2.0.0" } } });
const USER = "11111111-1111-1111-1111-111111111111";

function setup(opts: { email?: string | null; mail?: boolean } = {}) {
  const repo = new MemoryRepo();
  const app = createApp({
    repo,
    fetch: mockFetch(osvRoute({}, {}), npmRoute({ b: npmDoc(["2.0.0"], "2.0.0") })),
    env: {},
    authenticate: async (t) =>
      t === "good" ? { id: USER, email: opts.email === undefined ? "dev@example.com" : opts.email } : t === "other" ? { id: "22222222-2222-2222-2222-222222222222", email: "o@example.com" } : null,
    mailAdapter: opts.mail ? { send: async () => {} } : null,
    reportPolicy: opts.mail ? { plan: () => [] } : null,
  });
  const call = (method: string, path: string, body?: unknown, token = "good") =>
    app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  return { repo, call };
}

async function make(s: ReturnType<typeof setup>) {
  const r = await s.call("POST", "/api/projects", { name: "웹", content: lock });
  expect(r.status).toBe(201);
  return ((await r.json()) as { project: { id: string } }).project.id;
}

describe("PATCH /api/projects/{id}", () => {
  test("이름을 바꾸고 알림을 끄고 다시 켠다", async () => {
    const s = setup();
    const id = await make(s);
    let r = await s.call("PATCH", `/api/projects/${id}`, { name: "  관리자 웹 ", notify: false });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).project).toMatchObject({ name: "관리자 웹", notifyEmail: null });
    r = await s.call("PATCH", `/api/projects/${id}`, { notify: true });
    expect(((await r.json()) as any).project.notifyEmail).toBe("dev@example.com");
  });

  test("빈 이름·바꿀 값 없음은 400, 남의 프로젝트는 404, 로그인 없으면 401", async () => {
    const s = setup();
    const id = await make(s);
    expect((await s.call("PATCH", `/api/projects/${id}`, { name: "  " })).status).toBe(400);
    expect((await s.call("PATCH", `/api/projects/${id}`, {})).status).toBe(400);
    expect((await s.call("PATCH", `/api/projects/${id}`, { notify: false }, "other")).status).toBe(404);
    expect((await s.call("PATCH", `/api/projects/${id}`, { notify: false }, "bad")).status).toBe(401);
  });

  test("계정에 메일이 없으면 알림을 켤 수 없다", async () => {
    const s = setup({ email: null });
    const id = await make(s);
    const r = await s.call("PATCH", `/api/projects/${id}`, { notify: true });
    expect(r.status).toBe(400);
  });
});

describe("GET /api/projects/{id}/reports", () => {
  test("최근 것부터, 알림을 끈 동안의 기록은 off, 메일 설정 여부를 함께 준다", async () => {
    const s = setup({ mail: true });
    const id = await make(s);
    const payload = (v: string) => ({ projectName: "웹", packageName: "b", version: v, vulnIds: ["GHSA-x"], recommended: "2.0.1" });
    await s.repo.createReport({ projectId: id, packageName: "b", dedupKey: "k1", toEmail: "dev@example.com", payload: payload("2.0.0") });
    await s.repo.createReport({ projectId: id, packageName: "b", dedupKey: "k2", toEmail: null, payload: payload("2.0.1") });
    const r = await s.call("GET", `/api/projects/${id}/reports`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.mailConfigured).toBe(true);
    expect(body.reports.map((x: any) => [x.version, x.state])).toEqual([
      ["2.0.1", "off"],
      ["2.0.0", "pending"],
    ]);
    expect((await s.call("GET", `/api/projects/${id}/reports`, undefined, "other")).status).toBe(404);
  });

  test("메일 서비스가 없으면 mailConfigured 는 false", async () => {
    const s = setup();
    const id = await make(s);
    const body = (await (await s.call("GET", `/api/projects/${id}/reports`)).json()) as any;
    expect(body).toEqual({ mailConfigured: false, reports: [] });
  });
});
