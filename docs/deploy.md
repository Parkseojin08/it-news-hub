# 배포 권장 설정

## 0. 현재 배포 상태 (2026-12-24)

| 구성 | 위치 | 상태 |
| --- | --- | --- |
| 저장소 | https://github.com/Parkseojin08/it-news-hub (공개) | main |
| 백엔드 API | Vercel `it-news-hub-api` (Hobby, 서울 icn1, Bun 1.4) https://it-news-hub-api.vercel.app | READY. main 푸시 시 자동 배포. 빌드에서 타입 검사와 테스트를 통과해야 배포된다 (D-49) |
| 이전 API | Render `it-news-hub-api` (무료, 싱가포르) https://it-news-hub-api.onrender.com | 되돌릴 때를 위해 켜 둔다. 사이트와 예약 수집은 더 이상 쓰지 않는다 |
| API 문서 | https://it-news-hub-api.vercel.app/api/reference | 동작 |
| 웹 | Vercel `it-news-hub` https://it-news-hub-pi.vercel.app | READY. 2026-12-17 저장소 연결(Settings → Git). main 푸시 시 자동 배포, 루트 디렉터리 `web` |
| DB | Supabase `it-news-hub` (ap-northeast-2) | 마이그레이션 0001~0009 적용. API 가 `DATABASE_URL` 로 접속 |
| RSSHub | Render `it-news-hub-rsshub` (무료 Docker, 싱가포르) https://it-news-hub-rsshub.onrender.com | live. 공식 이미지를 다이제스트로 고정 (`rsshub/Dockerfile`) |
| 예약 수집 ① | GitHub Actions `collect` (매시 7·37분 UTC) | 켜짐. 실제로는 늦거나 빠진다 (켠 뒤 21시간에 2회) |
| 예약 수집 ② | Supabase pg_cron `it-news-hub-collect` (매시 17·47분 UTC) | 동작. Vault `collect_token` 등록, 2026-12-17 호출 200 확인. 서버에 `GITHUB_API_TOKEN`(권한 없는 fine-grained 토큰)을 넣어 이 경로에서도 GitHub Advisory 를 받는다 |
| CI | GitHub Actions `ci` | 푸시·PR 마다 서버 테스트·타입 검사, 웹 린트·테스트·빌드 |

넣어 둔 값:

- Vercel API (`it-news-hub-api`, Production): `DATABASE_URL`, `COLLECT_TOKEN`, `GITHUB_API_TOKEN`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET`(비밀값), `MAIL_FROM`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`(publishable 키), `WEB_ORIGIN`, `WEB_BASE_URL`, `RSSHUB_BASE_URL`
- Render RSSHub: `NODE_ENV=production`, `CACHE_TYPE=memory`
- GitHub Secrets: `COLLECT_URL`, `COLLECT_TOKEN`
- Supabase Vault: `collect_url`, `collect_token`
- Vercel 웹 (`it-news-hub`): `VITE_API_BASE_URL`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`

빠진 값은 없다 (2026-12-24 새 서버에서 DB·수집·레포 확인·메일 설정 인식까지 확인). `GITHUB_API_TOKEN` 은 만료일(발급 후 약 1년)에 사용자가 다시 발급해 바꾼다.

GitHub 로그인 (2026-12-17 설정): GitHub OAuth App "IT News Hub"(콜백 `https://nznqkaxpbmpmfyjxqcih.supabase.co/auth/v1/callback`), Supabase GitHub 공급자 켬, Site URL `https://it-news-hub-pi.vercel.app`, Redirect URL `https://it-news-hub-pi.vercel.app/**`. `/auth/v1/authorize?provider=github` 가 GitHub 로 302 이동하는 것까지 확인.

## 1. 백엔드 API·수집기 (Vercel 함수)

| 항목 | 값 |
| --- | --- |
| 프로젝트 | `it-news-hub-api` (웹과 다른 프로젝트라 서버 비밀값이 웹 빌드에 들어가지 않는다) |
| 루트 디렉터리 | 저장소 루트. 설정은 `vercel.json`, 진입점은 `server.ts` |
| 런타임 | Bun 1.4 (`bunVersion`), 지역 icn1 (DB 와 같은 서울) |
| 빌드 명령 | `bun run typecheck && bun test` (실패하면 배포되지 않는다) |
| 환경 변수 | `.env.example` 의 이름. Production 에만 넣는다 (추가할 때 Preview 가 함께 선택되어 있으면 뺀다). 비밀값은 Type 을 Secret 으로 고른다. Config 로 저장하면 "Needs Attention" 표시가 붙고 팀 구성원이 값을 볼 수 있다. 바꾸면 재배포해야 적용된다 |

- 함수는 최대 300초다. 수집은 270초 안에 끝나게 나누고, 못 한 출처는 다음 수집에 맡긴다.
- 요청·응답 본문은 4.5MB 까지다. 웹이 1MB 넘는 lock 파일을 gzip 으로 보내고, 서버는 15MB 까지만 푼다. 응답은 압축해 흘려보낸다.
- 요청 제한과 동시 점검 수는 인스턴스마다 따로 센다.
- 웹 프로젝트는 `web/vercel.json` 을 쓴다. 이 파일이 없으면 Vercel 이 루트의 서버용 설정을 읽어 웹 빌드가 실패한다.
- 서버 안에 스케줄러는 없다.
- API 문서: 배포 주소의 `/api/openapi.json`(OpenAPI 3.1), `/api/reference`(Scalar 화면).

**Render 로 되돌리기**: `src/index.ts` 가 그대로 상주 서버로 돈다 (빌드 `bun install`, 시작 `bun src/index.ts`, Bun 버전은 `.bun-version`). 웹 `VITE_API_BASE_URL`(재배포), GitHub Secret `COLLECT_URL`, Vault `collect_url`, GitHub App Webhook URL 네 곳을 https://it-news-hub-api.onrender.com 로 바꾼다. 무료 서비스는 15분 동안 요청이 없으면 잠든다.

## 2. RSSHub (별도 서비스)

- 공식 Docker 이미지 `diygod/rsshub` (또는 `ghcr.io/diygod/rsshub`)를 별도 서비스로 띄운다. 수정하지 않는다 (AGPL-3.0).
- 띄운 주소를 백엔드의 `RSSHUB_BASE_URL` 로 넣는다.
- Render 무료 플랜에서 Docker 서비스로 떠서 512MB 로 동작하는 것을 2026-12-15 실제 배포로 확인했다 (docs/verification.md). 장기 안정성은 지켜본다.
- RSSHub 가 꺼져 있거나 실패해도 다른 출처 수집은 계속된다.

## 3. 웹 (정적 파일)

| 항목 | 값 |
| --- | --- |
| 디렉터리 | `web/` |
| 빌드 | `bun install && bun run build` (결과 `web/dist/`) |
| 환경 변수 | `VITE_API_BASE_URL`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (`web/.env.example`) |

- 설계서는 Vercel Hobby 를 쓴다. Hobby 는 개인·비상업적 용도만 허용한다 (docs/verification.md).

## 4. DB (Supabase)

- `migrations/0001_init.sql` 을 SQL 편집기에서 실행한다. 이 저장소는 원격 DB 에 적용하지 않았다.
- 무료 500MB. 7일 동안 활동이 적으면 일시 중지된다. 직접 연결 쓰기가 활동으로 인정되는지는 **확인 필요**.

## 5. GitHub 로그인 (Supabase Auth)

- Supabase 대시보드 → Authentication → Providers → GitHub 를 켜고 GitHub OAuth App 의 Client ID/Secret 을 넣는다 (사용자가 직접).
- 웹은 `signInWithOAuth({ provider: "github" })` 만 호출하고 추가 범위(repo)는 요청하지 않는다.
- Redirect URL 에 웹 주소를 추가한다.

## 6. 주기 실행 (GitHub Actions)

- `.github/workflows/collect.yml`: 매시 7분, 37분(UTC).
- 저장소 Secrets: `COLLECT_URL`(백엔드 주소), `COLLECT_TOKEN`(서버와 같은 값).
- 먼저 서버가 응답하는지 최대 5분 확인하고, 실패하면 1회 재시도한다. 다른 수집이 돌고 있어 건너뛰면 최대 17분 동안 1분마다 다시 부른다 (D-44).
- 공개 저장소에서 60일 동안 활동이 없으면 예약 실행이 자동으로 꺼진다.

## 7. 메일 보고

- SMTP 대신 HTTPS API 로 보낸다 (Render 무료는 SMTP 포트가 막혀 있어 이렇게 정했고, 그대로 쓴다). **메일 전용 Gmail 계정 + Gmail API** 를 쓴다 (D-40). `GMAIL_*` 값이 없고 `RESEND_API_KEY` 가 있으면 Resend 로 보낸다.
- 설정이 없으면 메일을 보내지 않고 `report_log` 에 pending 으로만 남긴다. 설정한 뒤에는 7일 이내 기록만 보낸다.
- 보고 방식: 수집할 때마다 받는 사람별로 한 통에 묶어 보낸다 (`src/report/policy.ts`). 실패하면 다음 수집 때 한 번 더 보낸다. 연결 끊김·한도 초과처럼 설정 쪽 오류는 시도 횟수를 쓰지 않고 풀릴 때까지 남겨 둔다.
- 확인: 내 프로젝트 → 메일 알림 → "테스트 메일 보내기" (본인 주소로만, 10분에 3통).

**사용자가 할 일** (비밀값은 본인만 다룬다)

1. 메일 전용 Google 계정을 만들고 2단계 인증을 켠다.
2. 그 계정으로 [Google Cloud](https://console.cloud.google.com/) 에서 프로젝트를 **새로** 만들고 Gmail API 를 켠다.
3. [개인 모드 설정 화면](https://console.cloud.google.com/auth/overview/personal?clientType=desktop)을 그 프로젝트로 열어 "데스크톱 앱" OAuth 클라이언트를 만들고 JSON 을 내려받는다.
4. `node scripts/gmail-connect.mjs <JSON 경로>` 를 실행하고 전용 계정으로 허용한다. 동의 화면에서 **"메일 보내기" 상자를 꼭 선택한다** (빠뜨리면 메일을 보낼 수 없다). 환경 변수 4개가 클립보드에 들어간다 (화면에는 찍지 않는다).
5. Vercel → `it-news-hub-api` → Settings → Environment Variables 의 추가 창에서 Key 칸에 붙여 넣고 Production 으로 저장한 뒤 재배포한다. 이미 있는 이름이 섞이면 저장되지 않으니 먼저 지우거나 하나씩 고친다. 내려받은 JSON 은 지운다.

**개인 모드를 쓰는 이유**

- 앱 게시와 Google 검증이 필요 없고, 갱신 토큰이 7일 뒤에 끊기지 않는다.
- "외부" 앱은 "테스트" 상태면 갱신 토큰이 7일 뒤에 끊기고, 게시하려면 브랜딩에 홈페이지와 개인정보처리방침 주소를 넣어야 한다.
- 이미 "외부"로 만든 프로젝트는 개인 모드로 바꿀 수 없다. 새 프로젝트를 만든다.

연결은 전용 계정의 비밀번호를 바꾸거나, 권한을 취소하거나, 6개월 동안 쓰지 않으면 끊긴다. 끊기면 4번부터 다시 한다. 개인 Gmail 의 하루 발송 한도는 500통이다.

## 8. GitHub 레포 연결 (GitHub App)

내 프로젝트를 레포의 lock 파일(`package-lock.json`·`npm-shrinkwrap.json`·`yarn.lock`·`pnpm-lock.yaml`·`bun.lock`)과 이어 두면 push 할 때마다(웹훅) 다시 점검한다. 웹훅을 놓쳐도 수집 때마다 blob sha 를 비교해 따라잡는다.

**App 설정** (GitHub → Settings → Developer settings → GitHub Apps)

- Callback URL: `https://it-news-hub-pi.vercel.app/github-callback.html`
- "Request user authorization (OAuth) during installation": 켬. 설치가 끝나면 콜백으로 `code` 가 온다
- Webhook URL: `https://it-news-hub-api.vercel.app/api/github/webhook`, Webhook secret 설정. 도착했는지는 Vercel 의 `it-news-hub-api` 로그에서 `[webhook]` 으로 찾는다 (무료 플랜은 최근 1시간만 남는다)
- 권한: Repository → Contents: Read-only, Metadata: Read-only. 그 밖에는 없음
- 이벤트 구독: Push
- 설치 가능 범위: Any account

**서버 환경 변수**: `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID` (비밀 아님), `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET` (비밀, 사용자가 넣는다). 앞의 넷 중 하나라도 없으면 레포 연결은 꺼지고 화면에도 나오지 않는다.

**보안 설계**

- 설치 확인: 돌아올 때 주소의 `installation_id` 는 바꿔 넣을 수 있어 쓰지 않는다. `code` 를 사용자 토큰으로 바꾸고 `GET /user` 의 id 가 로그인한 Supabase 계정의 GitHub id(`identities.identity_data.provider_id`)와 같을 때만, `GET /user/installations` 결과를 그 회원의 설치로 저장한다. 사용자 토큰은 확인 직후 폐기한다.
- 레포 API 는 저장한 설치에 대해서만 부른다. 설치 토큰(1시간)은 메모리에만 둔다.
- 콜백은 앱 밖의 정적 페이지(`web/public/github-callback.html`)가 받는다. `?code=` 를 Supabase 로그인 응답으로 오해하지 않게 하기 위해서다.
- 저장하는 것: 설치 id·계정 이름, 레포 id·이름·브랜치·경로, 마지막 blob sha. lock 파일 내용은 저장하지 않는다 (의존성 이름·버전만, 기존과 같다).
- 레포를 고르면 기본 브랜치의 패키지 파일을 폴더별로 보여 준다(client·server 처럼 나뉜 레포). lock 없이 package.json 만 있는 폴더와 bun.lockb(바이너리)는 고를 수 없고 이유를 보여 준다.
- 웹훅은 `X-Hub-Signature-256` 을 확인한다. 설치 해제(`installation.deleted`)를 받으면 연결된 프로젝트의 동기화를 멈추고 이유를 남긴다.
