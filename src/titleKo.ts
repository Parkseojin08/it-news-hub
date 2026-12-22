import cweKo from "../config/cwe.ko.json";
import type { FeedItem } from "./types";

/**
 * 보안 권고의 한글 제목을 규칙으로 만든다. LLM 을 쓰지 않으므로 같은 입력이면 항상 같은 제목이 나온다.
 *   "<제품 또는 패키지> · <영향>, <취약점 종류>"
 * 읽을 때 만들고 저장하지 않는다. 이름 표(config/cwe.ko.json)를 고치면 이미 저장된 권고에도 적용된다.
 * 표에 없는 종류는 억지로 옮기지 않고 null 을 준다 (화면은 영어 원문만 보여준다).
 */
const NAMES = cweKo.names as Record<string, string>;
const BROAD = new Set<string>(cweKo.broad);
const MAX_KINDS = 2;

/** CISA KEV 제목은 "<제품> <종류> Vulnerability" 형식이라 문구로 영향을 읽을 수 있다 */
const IMPACTS: [RegExp, string][] = [
  [/remote code execution/i, "원격 코드 실행"],
  [/privilege escalation|elevation of privilege/i, "권한 상승"],
  [/authentication bypass/i, "인증 우회"],
  [/security feature bypass/i, "보안 기능 우회"],
  [/information disclosure/i, "정보 노출"],
  [/denial[- ]of[- ]service/i, "서비스 거부"],
];
/** CWE 번호가 없거나 뜻이 넓은 번호뿐인 KEV 항목에만 쓴다 (제목이 더 구체적이다) */
const PHRASES: [RegExp, string][] = [
  [/sql injection/i, "SQL 주입"],
  [/command injection/i, "명령 주입"],
  [/code injection/i, "코드 주입"],
  [/cross-site scripting/i, "크로스 사이트 스크립팅(XSS)"],
  [/server-side request forgery/i, "서버 측 요청 위조(SSRF)"],
  [/(path|directory) traversal/i, "경로 조작(Path Traversal)"],
  [/use[- ]after[- ]free/i, "해제된 메모리 사용(Use After Free)"],
  [/type confusion/i, "형식 혼동(Type Confusion)"],
  [/out-of-bounds write/i, "범위를 벗어난 쓰기"],
  [/out-of-bounds read/i, "범위를 벗어난 읽기"],
  [/integer overflow/i, "정수 오버플로"],
  [/buffer overflow/i, "버퍼 오버플로"],
  [/memory corruption/i, "메모리 손상"],
  [/out of bounds memory access/i, "메모리 범위를 벗어난 접근"],
  [/double free/i, "이중 해제"],
  [/race condition/i, "경쟁 상태(Race Condition)"],
  [/sandbox escape/i, "샌드박스 탈출"],
  [/file inclusion/i, "파일 포함"],
  [/deserialization/i, "신뢰할 수 없는 데이터 역직렬화"],
  [/file upload|upload of file/i, "위험한 파일 업로드"],
  [/code execution/i, "코드 실행"],
];
const firstMatch = (list: [RegExp, string][], s: string) => list.find(([re]) => re.test(s))?.[1] ?? null;

/** 번호를 한글 이름으로. 구체적인 번호가 하나라도 있으면 뜻이 넓은 번호는 뺀다 */
export function cweNames(cwes: string[]): string[] {
  const known = cwes.filter((c) => Object.hasOwn(NAMES, c));
  const specific = known.filter((c) => !BROAD.has(c));
  return [...new Set((specific.length ? specific : known).map((c) => NAMES[c]!))].slice(0, MAX_KINDS);
}

/** 권고가 가리키는 대상. 패키지가 여럿이면 원문 제목에 나온 것을 앞에 둔다 */
function subjectOf(title: string, packages: string[], product: string | null): string | null {
  if (product) return product.replace(/\bMultiple Products$/i, "여러 제품");
  if (packages.length === 0) return null;
  const t = title.toLowerCase();
  const named = packages.filter((p) => t.includes(p.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  const main = named ?? packages[0]!;
  return packages.length > 1 ? `${main} 외 ${packages.length - 1}개` : main;
}

export function advisoryTitleKo(it: Pick<FeedItem, "title" | "type" | "advisory">): string | null {
  if (it.type !== "advisory" || !it.advisory) return null;
  if (/[가-힣]/.test(it.title)) return null; // KISA 처럼 원문이 한글이면 그대로 쓴다
  const { packages, cwes = [], product = null } = it.advisory;
  const subject = subjectOf(it.title, packages, product);
  if (!subject) return null;
  let kinds = cweNames(cwes);
  // 자유로운 문장인 GitHub 제목에서는 문구를 읽지 않는다 (맥락이 달라 틀릴 수 있다)
  const impact = product ? firstMatch(IMPACTS, it.title) : null;
  if (product && !cwes.some((c) => Object.hasOwn(NAMES, c) && !BROAD.has(c))) {
    const p = firstMatch(PHRASES, it.title);
    if (p && !impact?.includes(p)) kinds = [p];
  }
  // "다른 경로를 이용한 인증 우회" 처럼 종류에 영향이 이미 들어 있으면 되풀이하지 않는다
  if (impact && !kinds.some((k) => k.includes(impact))) kinds.unshift(impact);
  return kinds.length ? `${subject} · ${kinds.join(", ")}` : null;
}
