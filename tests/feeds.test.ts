import { describe, expect, test } from "bun:test";
import { Classifier } from "../src/classify";
import { mapGithubAdvisories, mapHnItem, mapKev } from "../src/collectors";
import { normalizeLink, parseFeed, stripBodies } from "../src/feedParser";
import { fixtureJson, fixtureText } from "./helpers";

describe("피드 파싱 (T-16)", () => {
  test("Atom: GeekNews", () => {
    const items = parseFeed(fixtureText("geeknews.atom.xml"));
    expect(items.length).toBe(3);
    expect(items[0]!.title).toBe("그 누구를 위한 것도 아닌 프로그래밍 언어");
    expect(items[0]!.link).toStartWith("https://news.hada.io/topic?id=39011");
    expect(items[0]!.publishedAt).toBe("2026-12-15T00:09:50.000Z");
    expect(Object.keys(items[0]!).sort()).toEqual(["link", "publishedAt", "title"]); // 본문 없음
  });

  for (const f of ["knvd.rss.xml", "openai-news.rss.xml", "openai-release-notes.rss.xml", "claude-code-changelog.rss.xml"]) {
    test(`RSS 2.0: ${f}`, () => {
      const items = parseFeed(fixtureText(f));
      expect(items.length).toBe(3);
      for (const it of items) {
        expect(it.title.length).toBeGreaterThan(0);
        expect(it.link).toStartWith("https://");
        expect(it.publishedAt).not.toBeNull();
        expect(Object.keys(it).sort()).toEqual(["link", "publishedAt", "title"]);
      }
    });
  }

  test("RSS 세부 값", () => {
    expect(parseFeed(fixtureText("knvd.rss.xml"))[0]!.title).toBe("SolarWinds 제품 보안 업데이트 권고");
    const cc = parseFeed(fixtureText("claude-code-changelog.rss.xml"))[0]!;
    expect(cc.title).toBe("2.1.347");
    expect(cc.link).toBe("https://code.claude.com/docs/en/changelog#2-1-347");
    expect(parseFeed(fixtureText("openai-news.rss.xml"))[0]!.link).toBe("https://openai.com/index/norad-tracks-santa-2026");
  });

  test("RSS·Atom 이 아니면 오류", () => {
    expect(() => parseFeed("<html><body>Just a moment...</body></html>")).toThrow();
  });

  test("링크 정규화: utm_* 제거", () => {
    expect(normalizeLink("https://news.hada.io/topic?id=1&utm_source=geeknews&utm_medium=rss")).toBe("https://news.hada.io/topic?id=1");
  });
});

describe("JSON 출처 매핑", () => {
  test("GitHub Advisory: 제목·링크·시각 + 식별 정보, 본문 없음", () => {
    const items = mapGithubAdvisories(fixtureJson("github-advisories.json"), "github_advisory_npm");
    expect(items.length).toBe(3);
    const a = items[0]!;
    expect(a.title).toBe("tedious: Infinite Loop in OutgoingMessageStream via ENVCHANGE PACKET_SIZE");
    expect(a.link).toBe("https://github.com/advisories/GHSA-2mw9-3rwf-qwcg");
    expect(a.advisory!.packages).toEqual(["tedious"]);
    expect(a.advisory!.cveIds).toContain("CVE-2026-150442");
    expect(a.advisory!.ranges).toEqual([{ packageName: "tedious", vulnerableRange: "<= 20.4.0" }]);
    expect(JSON.stringify(a)).not.toContain("description");
  });

  test("KEV: 사본 항목과 피드 항목", () => {
    const out = mapKev(fixtureJson("kev.json"), "cisa_kev");
    expect(out.kev!.length).toBe(3);
    expect(out.kev![0]!.cveId).toBe("CVE-2026-140097");
    expect(out.items[0]!.link).toBe("https://nvd.nist.gov/vuln/detail/CVE-2026-140097");
    expect(out.items[0]!.publishedAt).toBe("2026-12-11T00:00:00.000Z");
  });

  test("Hacker News item", () => {
    const it = mapHnItem(fixtureJson("hn-item.json"), "hacker_news")!;
    expect(it.title).toBe("My YC app: Dropbox - Throw away your USB drive");
    expect(it.link).toBe("http://www.getdropbox.com/u/2/screencast.html");
    expect(mapHnItem({ id: 1, type: "story", title: "Ask HN: x", time: 1 }, "hn")!.link).toBe("https://news.ycombinator.com/item?id=1");
    expect(mapHnItem({ id: 2, type: "comment", text: "x" }, "hn")).toBeNull();
    expect(mapHnItem({ id: 3, type: "story", title: "t", dead: true }, "hn")).toBeNull();
  });
});

describe("영역 분류", () => {
  const c = new Classifier();
  test("패키지 이름과 키워드, 여러 영역", () => {
    expect(c.classify({ title: "x", packages: ["react-dom"] })).toEqual(["frontend"]);
    expect(c.classify({ title: "x", packages: ["@nestjs/core", "pg"] })).toEqual(["backend", "database"]);
    expect(c.classify({ title: "Claude Code now supports PostgreSQL" })).toEqual(["database", "ai_ml"]);
  });
  test("맞는 게 없으면 기타 (버리지 않음)", () => {
    expect(c.classify({ title: "그 누구를 위한 것도 아닌 이야기" })).toEqual(["other"]);
    expect(c.areas.at(-1)).toEqual({ id: "other", label: "기타" });
  });
  test("단어 경계: 'ai' 는 'said' 에 걸리지 않는다", () => {
    expect(c.classify({ title: "He said hello" })).toEqual(["other"]);
  });
});

describe("RSSHub Anthropic 피드 (실제 응답, 2026-12-15)", () => {
  test("본문 요소를 해석 전에 잘라내 엔티티 한도 초과를 피한다", () => {
    const big = "&amp;".repeat(5000);
    const xml = `<rss version="2.0"><channel><title>t</title><item><title>A</title><link>https://x/a</link><description>${big}</description><content:encoded><![CDATA[x]]></content:encoded></item></channel></rss>`;
    expect(stripBodies(xml)).not.toContain("description");
    expect(parseFeed(xml)).toEqual([{ title: "A", link: "https://x/a", publishedAt: null }]);
  });
  for (const r of ["news", "research", "engineering"]) {
    test(`/anthropic/${r}: RSS 2.0, 제목·링크·시각만`, () => {
      const items = parseFeed(fixtureText(`anthropic-${r}.rsshub.xml`));
      expect(items.length).toBe(3);
      for (const it of items) {
        expect(it.title.length).toBeGreaterThan(0);
        expect(it.link).toMatch(/^https:\/\/([a-z-]+\.)?anthropic\.com\//);
        expect(Object.keys(it).sort()).toEqual(["link", "publishedAt", "title"]);
      }
    });
  }
});
