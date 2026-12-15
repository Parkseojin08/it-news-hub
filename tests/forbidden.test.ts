import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// 본문 저장 코드와 LLM 호출 코드가 없는지 검색으로 확인한다 (T-25)
const ROOT = join(import.meta.dir, "..");
function files(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "fixtures", ".git"].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, exts));
    else if (exts.some((e) => p.endsWith(e))) out.push(p);
  }
  return out;
}
const code = [...files(join(ROOT, "src"), [".ts"]), ...files(join(ROOT, "web", "src"), [".ts", ".tsx"])];

describe("금지 코드 검색", () => {
  test("LLM SDK·API 호출이 없다", () => {
    const banned = [/from\s+["']openai["']/, /@anthropic-ai\//, /@google\/generative-ai/, /langchain/i, /@ai-sdk\//, /api\.openai\.com/, /api\.anthropic\.com/, /generativelanguage\.googleapis/, /chat\/completions/];
    for (const f of code) {
      const s = readFileSync(f, "utf8");
      for (const re of banned) expect({ file: f, hit: re.test(s) }).toEqual({ file: f, hit: false });
    }
    const pkgs = [join(ROOT, "package.json"), join(ROOT, "web", "package.json")].filter((p) => {
      try { return statSync(p).isFile(); } catch { return false; }
    });
    for (const p of pkgs) {
      const deps = Object.keys({ ...JSON.parse(readFileSync(p, "utf8")).dependencies, ...JSON.parse(readFileSync(p, "utf8")).devDependencies });
      expect(deps.filter((d) => /openai|anthropic|langchain|generative|^ai$|@ai-sdk/.test(d))).toEqual([]);
    }
  });

  test("피드 본문 필드를 읽거나 저장하지 않는다", () => {
    const parser = readFileSync(join(ROOT, "src", "feedParser.ts"), "utf8");
    // 본문 필드를 값으로 읽는 코드가 없어야 한다 (잘라내는 stripBodies 의 정규식은 제외)
    expect(parser).not.toMatch(/\.(description|content|summary)\b/);
    expect(parser).not.toMatch(/\[["'](content:encoded|description|content|summary)["']\]/);
    const sql = readFileSync(join(ROOT, "migrations", "0001_init.sql"), "utf8").toLowerCase();
    for (const table of ["news_items", "advisories"]) {
      const body = sql.split(`create table if not exists ${table}`)[1]!.split(");")[0]!;
      expect(body).not.toMatch(/\b(content|body|description|summary|details)\b/);
    }
  });
});
