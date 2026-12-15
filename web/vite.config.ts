import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 정적 파일로 빌드한다 (dist/). API 주소는 VITE_API_BASE_URL 로 받는다.
export default defineConfig({ plugins: [react()] });
