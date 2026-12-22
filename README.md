# IT News Hub

`package-lock.json` 을 올리면 패키지별 취약점, 권장 버전, 지원 중단 여부를 보여주고, 내 스택과 관련된 보안 권고와 개발 뉴스를 모아 보여준다. LLM 을 쓰지 않는다. 같은 입력에는 항상 같은 결과가 나온다.

- 웹: https://it-news-hub-pi.vercel.app
- API 문서: https://it-news-hub-api.onrender.com/api/reference

## 구성

| 디렉터리 | 내용 |
| --- | --- |
| `src/` | API·수집기 (Bun, TypeScript, Hono + `@hono/zod-openapi`) |
| `src/api/` | 라우트·스키마 정의 (OpenAPI 문서 자동 생성) |
| `src/db/` | 저장소 인터페이스, PostgreSQL 구현(`pgRepo`), 메모리 구현(`memoryRepo`) |
| `src/collectors/` | 출처별 수집기 (GitHub Advisory, HN, GeekNews, CISA KEV, KISA KNVD, OpenAI, Claude Code, RSSHub Anthropic) |
| `src/report/` | 보고 방식(받는 사람별 묶음)과 메일 어댑터(Gmail API, Resend) |
| `web/` | 웹 (React 19, Vite, TypeScript) |
| `config/` | 출처 목록·주기(`sources.json`), 영역 분류(`classification.json`) |
| `migrations/` | PostgreSQL 마이그레이션 |
| `rsshub/` | RSSHub 서비스용 Dockerfile (공식 이미지, 다이제스트 고정) |
| `tests/` | 테스트와 실제 응답 fixture |
| `docs/` | 스키마, 배포, 확인 결과, 결정 기록 |

## 로컬 실행

Bun 1.4.5 (`.bun-version`) 이 필요하다.

```sh
bun install
bun run dev            # API: http://localhost:8787 (DATABASE_URL 이 없으면 메모리 저장소)
cd web && bun install && bun run dev   # 웹: http://localhost:5173
```

웹이 로컬 API 를 쓰게 하려면 `web/.env` 에 `VITE_API_BASE_URL=http://localhost:8787` 을 넣는다. 환경 변수 이름은 `.env.example`, `web/.env.example` 에 있다. 값은 저장소에 넣지 않는다.

## 테스트

```sh
bun test               # 서버 단위·통합 테스트. PgRepo 는 PGlite(프로세스 안 PostgreSQL)로 실제 SQL 을 검증한다
bun run typecheck
cd web && bun run build    # tsc + vite build
```

외부 API 는 호출하지 않는다. `tests/fixtures/` 의 실제 응답을 가짜 fetch 로 돌려준다. 같은 검사가 GitHub Actions `ci` 에서 푸시·PR 마다 돈다.

## 문서

- [docs/deploy.md](docs/deploy.md): 현재 배포 상태와 설정
- [docs/schema.md](docs/schema.md): DB 스키마
- [docs/verification.md](docs/verification.md): 외부 서비스·API 확인 결과
- [docs/issues.md](docs/issues.md): 명세와 다르게 판단한 곳과 결정 기록

## 라이선스 참고

RSSHub(AGPL-3.0)는 수정하지 않은 공식 이미지를 별도 서비스로 띄워 내부 수집에만 쓴다. 이 저장소는 RSSHub 코드를 포함하지 않는다.
