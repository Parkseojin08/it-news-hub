import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// 정적 파일로 빌드한다 (dist/). API 주소는 VITE_API_BASE_URL 로 받는다.
// 개발 서버에서만: DEV_API_PROXY 를 주면 /api 를 그 주소로 넘긴다 (배포된 API 로 화면을 확인할 때)
export default defineConfig(({ mode }) => {
  const proxy = loadEnv(mode, process.cwd(), "").DEV_API_PROXY;
  return {
    plugins: [react()],
    server: proxy ? { proxy: { "/api": { target: proxy, changeOrigin: true } } } : undefined,
  };
});
