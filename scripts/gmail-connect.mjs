// Gmail 연결 도우미. 메일 전용 계정의 주인이 자기 컴퓨터에서 직접 실행한다.
//   node scripts/gmail-connect.mjs <Google 에서 내려받은 client_secret_….json 경로>
// 브라우저에서 "메일 보내기" 권한만 허용하면, Vercel 에 붙여 넣을 환경 변수를 클립보드에 넣는다.
// 비밀값은 화면에 찍지 않고 파일로도 남기지 않는다.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const SEND = "https://www.googleapis.com/auth/gmail.send";
const fail = (msg) => {
  console.error(`\n[실패] ${msg}`);
  process.exit(1);
};

/** 브라우저에 안내가 뜬 뒤에 끝낸다 */
const failLater = (msg) => void setTimeout(() => fail(msg), 300);

const path = process.argv.slice(2).join(" ").trim().replace(/^"|"$/g, "");
if (!path) fail("내려받은 JSON 파일 경로를 뒤에 붙여 주세요.\n  node scripts/gmail-connect.mjs C:\\Users\\…\\Downloads\\client_secret_….json");
let client;
try {
  client = JSON.parse(readFileSync(path, "utf8")).installed;
} catch {
  fail(`JSON 파일을 읽지 못했습니다: ${path}`);
}
if (!client?.client_id) fail('"데스크톱 앱" 유형의 OAuth 클라이언트 JSON 이 아닙니다. 유형을 확인하고 다시 내려받으세요.');

const b64url = (buf) => buf.toString("base64url");
const verifier = b64url(randomBytes(48));
const state = b64url(randomBytes(24));

function toClipboard(text) {
  const [cmd, args] =
    process.platform === "win32" ? ["clip", []] : process.platform === "darwin" ? ["pbcopy", []] : ["xclip", ["-selection", "clipboard"]];
  return spawnSync(cmd, args, { input: text }).status === 0;
}

function openBrowser(url) {
  // Windows 의 start 는 주소의 & 를 명령 구분자로 읽으므로 rundll32 로 연다
  const [cmd, args] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function exchange(code, redirectUri) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret } : {}),
      redirect_uri: redirectUri,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google 이 연결을 거절했습니다 (${j.error ?? r.status})`);
  if (!String(j.scope ?? "").split(" ").includes(SEND)) throw new Error('"메일 보내기" 권한이 체크되지 않았습니다. 다시 실행해 권한을 체크하세요');
  if (!j.refresh_token) throw new Error("갱신 토큰을 받지 못했습니다. 다시 실행하세요");
  // id_token 은 방금 Google 에서 HTTPS 로 직접 받은 것이라 주소만 읽는다
  const email = JSON.parse(Buffer.from(String(j.id_token).split(".")[1], "base64url").toString("utf8")).email;
  return { refreshToken: j.refresh_token, email };
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  const code = u.searchParams.get("code");
  const error = u.searchParams.get("error");
  const reply = (status, text) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(text);
  };
  if (!code && !error) return reply(404, "");
  if (u.searchParams.get("state") !== state) return reply(400, "이 실행에서 시작한 요청이 아닙니다.");
  if (error) {
    reply(200, "취소됐습니다. 이 창을 닫고 터미널을 확인하세요.");
    return failLater(`권한을 허용하지 않았습니다 (${error})`);
  }
  try {
    const { refreshToken, email } = await exchange(code, `http://127.0.0.1:${server.address().port}`);
    const block = [
      `GMAIL_CLIENT_ID=${client.client_id}`,
      ...(client.client_secret ? [`GMAIL_CLIENT_SECRET=${client.client_secret}`] : []),
      `GMAIL_REFRESH_TOKEN=${refreshToken}`,
      `MAIL_FROM=${email}`,
      "",
    ].join("\n");
    if (!toClipboard(block)) throw new Error("클립보드에 넣지 못했습니다");
    reply(200, "연결됐습니다. 이 창을 닫고 터미널의 안내를 따라 주세요.");
    console.log(`\n[완료] ${email} 계정으로 연결했습니다.`);
    console.log("환경 변수가 클립보드에 있습니다. 다른 것을 복사하기 전에 바로 붙여 넣으세요.");
    console.log("  Vercel → it-news-hub-api → Settings → Environment Variables → 추가 창의 Key 칸에 붙여 넣기 → Production → 저장 → 재배포 (이미 있는 이름은 먼저 지우거나 하나씩 수정)");
    console.log("끝나면 내려받은 JSON 파일을 지우세요. 메일 전용 계정이 아니라면 붙여 넣지 말고 다시 실행하세요.");
    server.close();
    setTimeout(() => process.exit(0), 300);
  } catch (e) {
    reply(500, "연결하지 못했습니다. 터미널을 확인하세요.");
    failLater(e.message);
  }
});

server.listen(0, "127.0.0.1", () => {
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: `http://127.0.0.1:${server.address().port}`,
    response_type: "code",
    scope: `openid email ${SEND}`,
    access_type: "offline",
    prompt: "consent select_account",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    state,
  })}`;
  console.log("브라우저를 엽니다. 메일 전용 계정으로 로그인하고 메일 보내기 권한을 허용하세요.");
  console.log(`열리지 않으면 이 주소를 직접 여세요:\n${url}`);
  openBrowser(url);
});
setTimeout(() => fail("10분 안에 끝나지 않아 멈췄습니다. 다시 실행하세요."), 600_000).unref();
