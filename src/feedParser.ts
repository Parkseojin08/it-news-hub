import { XMLParser } from "fast-xml-parser";

/** 피드에서 뽑는 값은 제목, 링크, 게시 시각뿐이다. 본문(description, content 등)은 읽지 않는다. */
export interface ParsedFeedEntry {
  title: string;
  link: string;
  publishedAt: string | null;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
});

function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v).trim();
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === "object" && "#text" in (v as any)) return text((v as any)["#text"]);
  return "";
}

function toIso(v: string): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function arr<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function atomLink(link: unknown): string {
  const links = arr(link as any);
  const alt =
    links.find((l: any) => typeof l === "object" && (l["@_rel"] ?? "alternate") === "alternate") ??
    links[0];
  if (typeof alt === "string") return alt.trim();
  return typeof alt?.["@_href"] === "string" ? alt["@_href"].trim() : "";
}

export function parseFeed(xml: string): ParsedFeedEntry[] {
  const doc = parser.parse(xml);
  if (doc?.rss?.channel) {
    const ch = Array.isArray(doc.rss.channel) ? doc.rss.channel[0] : doc.rss.channel;
    return arr(ch.item)
      .map((it: any) => ({
        title: text(it.title),
        link: text(it.link) || (it.guid?.["@_isPermaLink"] !== "false" ? text(it.guid) : ""),
        publishedAt: toIso(text(it.pubDate) || text(it["dc:date"])),
      }))
      .filter((e) => e.title && e.link);
  }
  if (doc?.feed) {
    return arr(doc.feed.entry)
      .map((en: any) => ({
        title: text(en.title),
        link: atomLink(en.link),
        publishedAt: toIso(text(en.published) || text(en.updated)),
      }))
      .filter((e) => e.title && e.link);
  }
  throw new Error("RSS 2.0 또는 Atom 형식이 아닙니다");
}

/**
 * 같은 링크 판정용 정규화: 추적용 utm_* 파라미터와 해시 앞 공백만 정리한다.
 * (GeekNews 링크에 utm 파라미터가 붙어 온다. 실제 응답으로 확인)
 */
export function normalizeLink(link: string): string {
  try {
    const u = new URL(link.trim());
    for (const k of [...u.searchParams.keys()]) if (k.toLowerCase().startsWith("utm_")) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return link.trim();
  }
}
