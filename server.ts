// Vercel 함수 진입점. 루트의 이 파일을 Vercel 이 찾아 모든 경로를 맡긴다 (vercel.json).
// 로컬 개발과 상주 서버는 src/index.ts 를 쓴다.
import { waitUntil } from "@vercel/functions";
import { Hono } from "hono";
import { buildServer } from "./src/bootstrap";

/** 쓰지 않는 DB 연결을 닫기까지 */
const DB_IDLE_SEC = 5;

const { app } = buildServer({ ...process.env, VERCEL: "1" }, {
  // 함수는 여러 개가 동시에 뜰 수 있어 하나가 쓰는 연결 수를 줄인다
  pg: { max: 3, idleTimeoutSec: DB_IDLE_SEC, connectTimeoutSec: 10 },
  app: {
    defer: (task) => waitUntil(task.catch((e) => console.error("[defer]", e))),
    // Vercel 무료 플랜은 함수를 300초에 강제로 끈다
    maxRunMs: 300_000,
    // 다음 수집 때는 다른 인스턴스라 "보냈지만 기록 못 한 메일"을 기억하지 못한다. 이번에 기록을 오래 시도한다
    reportRetryDelaysMs: [500, 2000, 5000, 15_000, 20_000],
  },
});

const server = new Hono();
server.all("*", async (c) => {
  const res = await app.fetch(c.req.raw);
  // 응답 뒤 함수가 멈추면 타이머도 멈춰 놀고 있는 DB 연결이 닫히지 않는다. 닫힐 때까지만 깨워 둔다
  waitUntil(new Promise((r) => setTimeout(r, DB_IDLE_SEC * 1000 + 500)));
  return res;
});

export default server;
