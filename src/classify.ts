import defaultConfig from "../config/classification.json";

export interface AreaRule {
  id: string;
  label: string;
  packages: string[];
  keywords: string[];
}
export interface ClassificationConfig {
  fallback: string;
  areas: AreaRule[];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Classifier {
  private compiled: { id: string; packages: string[]; res: RegExp[] }[];
  constructor(private cfg: ClassificationConfig = defaultConfig as ClassificationConfig) {
    this.compiled = cfg.areas.map((a) => ({
      id: a.id,
      packages: a.packages.map((p) => p.toLowerCase()),
      // 영문/숫자 경계를 단어 경계로 본다. 한글 키워드는 부분 일치.
      res: a.keywords.map(
        (k) => new RegExp(`(^|[^a-z0-9])${escapeRe(k.toLowerCase())}($|[^a-z0-9])`, "i"),
      ),
    }));
  }

  get areas(): { id: string; label: string }[] {
    return [
      ...this.cfg.areas.map((a) => ({ id: a.id, label: a.label })),
      { id: this.cfg.fallback, label: "기타" },
    ];
  }

  /** 여러 영역에 붙을 수 있다. 어디에도 맞지 않으면 fallback("기타") 하나. 결과는 설정 순서대로. */
  classify(input: { title?: string; packages?: string[] }): string[] {
    const title = (input.title ?? "").toLowerCase();
    const pkgs = (input.packages ?? []).map((p) => p.toLowerCase());
    const out: string[] = [];
    for (const a of this.compiled) {
      const pkgHit = pkgs.some((p) =>
        a.packages.some((rule) => (rule.endsWith("/") ? p.startsWith(rule) : p === rule)),
      );
      const kwHit = title.length > 0 && a.res.some((re) => re.test(title));
      if (pkgHit || kwHit) out.push(a.id);
    }
    return out.length > 0 ? out : [this.cfg.fallback];
  }
}
