// 상주 서버 진입점 (로컬 개발, Render). Vercel 은 server.ts 를 쓴다
import { buildServer } from "./bootstrap";
import { shutdown, type CollectLock } from "./shutdown";

const env = process.env;
const collecting: CollectLock = { held: false, closing: false };
const { app, repo } = buildServer(env, { app: { collecting } });

const port = Number(env.PORT ?? 8787);
console.log(`IT News Hub API listening on :${port}`);

// 배포·재시작 때 Render 는 SIGTERM 을 보내고 30초 뒤 강제로 끈다. 수집 임대를 남기면 다음 수집이 최대 15분 막힌다
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`${sig}: 종료합니다${collecting.held ? " (수집이 끝나기를 잠시 기다립니다)" : ""}`);
    void shutdown(collecting, repo).finally(() => process.exit(0));
  });
}

export default {
  port,
  fetch: app.fetch,
  // 수집 요청은 오래 걸릴 수 있다 (Bun 기본 10초 → 최대 255초)
  idleTimeout: 255,
};
