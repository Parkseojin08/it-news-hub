// 보안 권고의 한글 제목: 규칙과 이름 표만으로 만든다 (LLM 없음)
import { describe, expect, test } from "bun:test";
import cweKo from "../config/cwe.ko.json";
import { kevProduct, mapGithubAdvisories, mapKev } from "../src/collectors";
import { MemoryRepo } from "../src/db/memoryRepo";
import { advisoryTitleKo, cweNames } from "../src/titleKo";
import type { FeedItem } from "../src/types";

const kev = (vendorProject: string, product: string, vulnerabilityName: string, cwes: string[]): FeedItem =>
  mapKev({ vulnerabilities: [{ cveID: "CVE-2026-1", vendorProject, product, vulnerabilityName, dateAdded: "2026-12-18", cwes }] }, "cisa_kev").items[0]!;
const ghsa = (summary: string, packages: string[], cwes: string[]): FeedItem =>
  mapGithubAdvisories(
    [{ html_url: "https://github.com/advisories/GHSA-1", ghsa_id: "GHSA-1", summary, vulnerabilities: packages.map((name) => ({ package: { ecosystem: "npm", name } })), cwes: cwes.map((cwe_id) => ({ cwe_id })) }],
    "github_advisory_npm",
  )[0]!;

describe("한글 제목", () => {
  test("KEV: 제품 이름과 취약점 종류", () => {
    expect(advisoryTitleKo(kev("Mitel", "MiCollab", "Mitel MiCollab OS Command Injection Vulnerability", ["CWE-78"]))).toBe("Mitel MiCollab · OS 명령 주입");
  });

  test("KEV: 제목에 적힌 영향을 앞에 두고, 종류에 이미 들어 있으면 되풀이하지 않는다", () => {
    expect(advisoryTitleKo(kev("Microsoft", "Windows", "Microsoft Windows Privilege Escalation Vulnerability", ["CWE-190"]))).toBe("Microsoft Windows · 권한 상승, 정수 오버플로");
    expect(advisoryTitleKo(kev("Versa", "Concerto", "Versa Concerto Authentication Bypass Vulnerability", ["CWE-288"]))).toBe("Versa Concerto · 다른 경로를 이용한 인증 우회");
  });

  test("KEV: 번호가 없거나 뜻이 넓으면 제목의 문구를 쓴다", () => {
    expect(advisoryTitleKo(kev("Apple", "Multiple Products", "Apple Multiple Products Memory Corruption Vulnerability", ["CWE-119"]))).toBe("Apple 여러 제품 · 메모리 손상");
    expect(advisoryTitleKo(kev("Red Hat", "Libuser", "Red Hat Libuser Race Condition Vulnerability", []))).toBe("Red Hat Libuser · 경쟁 상태(Race Condition)");
  });

  test("종류를 알 수 없으면 만들지 않는다 (원문만 보여준다)", () => {
    expect(advisoryTitleKo(kev("Linux", "Kernel", "Linux Kernel Unspecified Vulnerability", []))).toBeNull();
    expect(advisoryTitleKo(kev("Linux", "Kernel", "Linux Kernel Unspecified Vulnerability", ["CWE-999999"]))).toBeNull();
  });

  test("npm: 패키지 이름과 종류. 여러 패키지면 제목에 나온 것을 앞에", () => {
    expect(advisoryTitleKo(ghsa("mysql2: SQL injection under NO_BACKSLASH_ESCAPES", ["mysql2"], ["CWE-89"]))).toBe("mysql2 · SQL 주입");
    expect(advisoryTitleKo(ghsa("Flaw in vite dev server", ["@a/a", "vite", "z"], ["CWE-79", "CWE-1321"]))).toBe("vite 외 2개 · 크로스 사이트 스크립팅(XSS), 프로토타입 오염");
  });

  test("npm: 자유 문장인 제목에서는 영향을 읽지 않는다", () => {
    expect(advisoryTitleKo(ghsa("Incomplete fix for remote code execution", ["x"], ["CWE-22"]))).toBe("x · 경로 조작(Path Traversal)");
    expect(advisoryTitleKo(ghsa("remote code execution", ["x"], []))).toBeNull();
  });

  test("한글 원문과 뉴스는 그대로 둔다", () => {
    const base = { link: "https://a.example", source: "s", publishedAt: null };
    expect(advisoryTitleKo({ ...base, type: "advisory", title: "Trellix 제품 보안 업데이트 권고" } as FeedItem)).toBeNull();
    expect(advisoryTitleKo({ ...base, type: "news", title: "SQL injection explained" } as FeedItem)).toBeNull();
  });

  test("구체적인 번호가 있으면 뜻이 넓은 번호는 빼고, 최대 2개", () => {
    expect(cweNames(["CWE-20", "CWE-918"])).toEqual(["서버 측 요청 위조(SSRF)"]);
    expect(cweNames(["CWE-20"])).toEqual(["부적절한 입력 검증"]);
    expect(cweNames(["CWE-79", "CWE-80", "CWE-89", "CWE-22"])).toEqual(["크로스 사이트 스크립팅(XSS)", "SQL 주입"]);
    expect(cweNames(["constructor"])).toEqual([]);
  });

  test("이름 표: 번호 형식, 한글 이름, broad 는 표에 있는 번호만", () => {
    for (const [id, name] of Object.entries(cweKo.names)) {
      expect(id).toMatch(/^CWE-\d+$/);
      expect(name).toMatch(/[가-힣]|LDAP|XPath/);
    }
    for (const id of cweKo.broad) expect(Object.keys(cweKo.names)).toContain(id);
  });
});

describe("수집", () => {
  test("제조사와 제품 이름을 겹치지 않게 합친다", () => {
    expect(kevProduct("Acronis", "Acronis Backup")).toBe("Acronis Backup");
    expect(kevProduct("Vite", "Vite")).toBe("Vite");
    expect(kevProduct("Arm", "Armada")).toBe("Arm Armada");
    expect(kevProduct("", "")).toBeNull();
  });

  test("출처가 준 번호 중 형식이 맞는 것만 남긴다", () => {
    expect(ghsa("t", ["x"], ["CWE-79", "bad", "CWE-79"]).advisory!.cwes).toEqual(["CWE-79"]);
  });

  test("이미 저장된 권고는 다시 받을 때 번호만 채운다 (새 항목으로 세지 않는다)", async () => {
    const repo = new MemoryRepo();
    const it = ghsa("mysql2: SQL injection", ["mysql2"], ["CWE-89"]);
    await repo.insertFeedItems([{ ...it, advisory: { ...it.advisory!, cwes: [] } }]);
    expect(await repo.insertFeedItems([it])).toEqual([]);
    const [saved] = await repo.listFeedItems({ limit: 10 });
    expect(advisoryTitleKo(saved!)).toBe("mysql2 · SQL 주입");
  });
});
