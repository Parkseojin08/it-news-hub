# 확인 결과 (미검증 항목)

2026-12-15 기준 (같은 날 2차 확인 반영). 공식 문서를 직접 읽거나 실제로 호출해 확인했다. 확인하지 못한 값은 "미검증"으로 두고 코드에서는 설정값으로 분리했다.
같은 내용이 Notion `PROJECT / IT News Hub / 확인 결과 (미검증 항목)`에 있다.

| 항목 | 결과 | 상태 | 근거 |
| --- | --- | --- | --- |
| Render 무료 웹 서비스 메모리 | 512MB, 0.1 CPU. 15분 무요청 시 잠듦, 깨우는 데 약 1분. 아웃바운드 SMTP 포트 25·465·587 차단 (메일은 HTTP API 로) | 확인 | https://render.com/docs/free |
| Render 무료에서 Docker 이미지 | 무료 플랜 문서·Docker 문서·이미지 배포 문서·요금표 어디에도 Free 인스턴스의 Docker(Dockerfile·사전 빌드 이미지) 허용·금지 문구가 없다. 요금표는 "Docker builds"를 Hobby 항목에 표시한다. 대시보드에서 Free 를 고를 수 있는지 직접 확인해야 한다 | **확인 (실제 배포, 2026-12-15)**: 커넥터로 `plan=free`, `runtime=docker` 서비스(`it-news-hub-rsshub`)를 만들어 live. 문서에는 여전히 명시 없음 | https://render.com/docs/free , https://render.com/docs/docker , https://render.com/docs/deploying-an-image , https://render.com/pricing |
| Render 에서 Bun 실행 (실제 배포) | 2026-12-15 Render 무료 Node 런타임에 `bun install` / `bun src/index.ts` 로 배포해 live. `/api/health`, `/api/openapi.json`, `/api/reference`, `/api/scan/lockfile` 응답 확인 | 확인 (실제 배포) | https://it-news-hub-api.onrender.com/api/health |
| Render 에서 Bun 실행 | 네이티브 런타임이 Node.js 와 Bun 을 모두 지원. 버전은 `BUN_VERSION` 환경 변수(우선) 또는 루트 `.bun-version` 파일로 고정. 버전을 정했거나 루트에 `bun.lock` 이 있을 때 Bun 이 포함된다. 현재 기본 1.4.5. 저장소에 `.bun-version`(1.4.5)과 `bun.lock` 을 두었다 | 확인 | https://render.com/docs/native-runtimes , https://render.com/docs/bun-version |
| Supabase 무료 500MB | 프로젝트당 500MB | 확인 | https://supabase.com/pricing |
| Supabase 활동 인정 기준 | 7일간 "user database activity"가 부족하면 일시 중지. 대시보드 방문, API 요청, 연결된 앱의 요청이 활동으로 명시. 직접 Postgres 연결(DATABASE_URL) 쓰기가 활동인지는 문서에 없다 (troubleshooting 경로는 404) | 확인 (직접 연결은 **미검증**) | https://supabase.com/docs/guides/platform/free-project-pausing |
| GitHub 공개 저장소 표준 러너 | 무료. 예약 실행 최소 5분, 부하 시 지연, 60일 활동 없으면 자동 비활성화 | 확인 | https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions , https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows |
| Vercel Hobby 이용 조건 | 개인·비상업적 용도만. "상업적"의 정의는 약관·Hobby 문서·fair use 문서에 없다(fair use 예시 부분은 동적 렌더링이라 읽지 못함). Hobby 한도를 넘기면 팀이 일시 정지될 수 있다 | 확인 (정의는 **미검증**) | https://vercel.com/legal/terms , https://vercel.com/docs/plans/hobby , https://vercel.com/docs/limits/fair-use-guidelines |
| GeekNews 이용 조건 | 약관 제6조: 과도한 부하의 자동화 접근·크롤링 금지, 무단 복제·전재 금지. RSS 재사용 조항은 약관·소개 페이지에 없다. 공식 연동은 GeekBots(Slack 등). 이 서비스는 30분마다 공식 피드 1회만 읽고 제목·링크만 저장하므로 크롤링·전재에 해당하지 않는다고 판단 | 확인 (RSS 재사용 조항은 문서에 없음) | https://news.hada.io/terms , https://news.hada.io/about |
| Hacker News API 주소·한도 | `https://hacker-news.firebaseio.com/v0/`, "현재 요청 한도 없음" | 확인 | https://github.com/HackerNews/API |
| OSV 인증 | 인증 없이 querybatch·vulns 가 200 (실제 호출). 문서에 "API 한도 없음" | 확인 (실제 응답) | https://google.github.io/osv.dev/api/ |
| OSV 배치 크기 | 1000 통과, 1001 은 `400 {"code":3,"message":"too many queries"}`. 문서에는 없음. 코드는 `OSV_BATCH_SIZE`(기본 1000) | 확인 (실제 응답) | tests/fixtures/osv-querybatch-too-many.json |
| OSV 페이지 | 쿼리별 `next_page_token`. 실제로 Linux Kernel 5.10.0 쿼리에서 두 페이지 연속 토큰 확인 | 확인 (문서 + 실제 응답) | https://google.github.io/osv.dev/post-v1-querybatch/ , tests/fixtures/osv-querybatch-page1.json |
| GitHub Advisory 요청 한도 | 비인증 시간당 60회(IP), PAT 5000회. `per_page` 최대 100, 커서는 Link 헤더. 실제 응답 `X-RateLimit-Limit: 60` | 확인 | https://docs.github.com/en/rest/security-advisories/global-advisories , https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api |
| Resend 메일 API | `POST https://api.resend.com/emails`, `Authorization: Bearer <키>`, 필수 from·to·subject, text 선택, 성공 응답 `{"id": ...}`. 무료 하루 100통·월 3,000통. `resend.dev` 발신은 계정 본인 메일로만 가능해 인증한 도메인의 `MAIL_FROM` 이 필요 | 확인 (문서. 실제 발송은 키가 없어 안 함) | https://resend.com/docs/api-reference/emails/send-email , https://resend.com/pricing , https://resend.com/docs/knowledge-base/403-error-resend-dev-domain |
| CISA KEV JSON 주소 | `https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json` | 확인 | https://www.cisa.gov/known-exploited-vulnerabilities-catalog |
| RSSHub 라이선스 | AGPL-3.0. 수정하지 않고 별도 서비스로 내부 수집용으로만 쓴다. 이 저장소는 RSSHub 코드를 포함하지 않는다 | 확인 | https://github.com/DIYgod/RSSHub |
| RSSHub 메모리 (실제) | Render 무료 512MB 에서 공식 이미지가 떠서 `/anthropic/news`·`/research`·`/engineering` 이 200 (2026-12-15). 장기 안정성은 지켜봐야 한다 | 확인 (첫 배포 기준) | https://it-news-hub-rsshub.onrender.com |
| RSSHub Anthropic 응답 형식 (실제) | 직접 띄운 RSSHub 에서 세 라우트 모두 RSS 2.0 (news 10건, research·engineering 20건). description 에 본문 HTML 이 길게 들어 있어 XML 엔티티 한도(1000)를 넘겼다 → 해석 전에 본문 요소를 잘라내도록 수정. fixture `tests/fixtures/anthropic-*.rsshub.xml` | 확인 (실제 응답) | https://it-news-hub-rsshub.onrender.com/anthropic/news |
| RSSHub API reference (rsshub.app/api/reference) | 페이지·`/api/openapi.json` 모두 403. 같은 내용을 만드는 소스 `lib/api/index.ts` 를 읽었다: OpenAPIHono + createRoute, `/openapi.json`, Scalar `/reference`, 라우트 `/namespace`, `/namespace/{namespace}`, `/radar/rules`, `/radar/rules/{domain}`, `/route/status` 등 (모두 GET, 인증 없음) | 확인 (소스. 페이지는 **미검증**) | https://github.com/DIYgod/RSSHub/blob/master/lib/api/index.ts |

## Vercel 이전 확인 (실제 배포, 2026-12-24)

- 피드 50건이 Render 서버와 같음. 응답 0.09~0.36초 (Render 0.98초).
- 실제 사이트에서 4.87MB lock 파일을 압축해 올려 1.6초에 점검. 6.5MB 요청을 압축하지 않으면 Vercel 이 413, 압축하면 200.
- 압축을 풀면 15MB 가 넘는 본문은 413. 접속 주소 헤더를 위조해도 요청 제한에 걸림.
- pg_cron 과 GitHub Actions 에서 부른 수집 모두 200, 연결된 레포 1개 확인, 메일 설정 인식.
- 00:47 UTC 예약 수집에서 GitHub Advisory·Hacker News·GeekNews 성공. Anthropic News 는 RSSHub 가 늦게 깨어 실패했고 (D-26 에 기다리는 시간을 늘림), 00:50 에 다시 불러 성공.
- GitHub push 웹훅이 새 주소에 도착하고 서명 확인을 통과함 (00:58 UTC, 커밋 d054215 의 push). lock 파일이 바뀌지 않은 push 라 다시 점검한 프로젝트는 0개.
- lock 파일이 바뀐 push 뒤의 자동 점검 (01:04 UTC, 커밋 0f7b9a6): 웹훅이 도착하고 약 5초 뒤 `web/bun.lock` 의 새 버전이 저장되고 다시 점검됨.
- 비밀값 11개가 Production 과 Preview 에 함께 들어가 있어 Production 만 남김. Preview 배포는 만들어진 적이 없어 쓰인 적은 없다.
- 메일: 전용 계정에서 보낸 시험 메일이 도착함 (사용자 확인).
- 보안 점검 (01:58~ UTC): 공개 키로 DB 표를 읽으면 빈 결과, 로그인 없는 API·토큰 없는 수집·서명 없는 웹훅은 401, 다른 출처의 CORS 는 거부, 의존성 감사(bun audit) 0건, git 기록에 비밀값 없음. 보완: 공개 역할(anon, authenticated)의 표 권한 회수 (migrations/0010), API 와 웹에 보안 헤더 추가 (웹은 CSP 포함, 페이지 안 스크립트는 파일로 옮김).
- 접속 주소별 전체 API 요청 수 제한(분당 300, `API_RATE_PER_MIN`)을 토큰 검증 앞에 둠. 토큰을 바꿔 가며 보내 Supabase 로그인 한도를 소진시키는 것을 막는다. 인스턴스마다 따로 세므로 대량 분산 요청은 Vercel 의 기본 방어에 맡긴다.
- **미검증**: 로그인한 화면, 새 서버가 보내는 실제 취약점 알림 메일 (아직 알릴 새 취약점이 없어 발송 기록 0건).

## 실제 호출 기록 (로컬, 2026-12-15)

- 수집 1회: 8개 공식 출처 성공 (GitHub Advisory 98, HN 30, GeekNews 20, KEV 1826, KNVD 10, OpenAI News 1464, Release Notes 584, Claude Code 15건). RSSHub 3개는 `RSSHUB_BASE_URL` 없음으로 실패 기록. 약 6.9초.
- 점검 1회: lodash 4.17.15, minimist 1.2.0, request 2.88.2, react 19.0.0 → 약 1.1초.
