// CVSS v3.0 / v3.1 기본 점수 계산 (FIRST 명세의 공식).
// v4.0 과 v2 는 계산하지 않는다. 이 경우 호출부가 심각도 등급으로 대체한다 (docs/issues.md 참고).

const W = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { H: 0.56, L: 0.22, N: 0 },
} as const;

function roundup(x: number): number {
  // CVSS v3.1 Appendix A 의 Roundup
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

export function cvss3BaseScore(vector: string): number | null {
  const m = /^CVSS:3\.([01])\/(.*)$/.exec(vector.trim());
  if (!m) return null;
  const parts: Record<string, string> = {};
  // 3.0 은 단순 올림, 3.1 은 부동소수 오차를 없앤 Roundup (FIRST 명세)
  const round = m[1] === "0" ? (x: number) => Math.ceil(x * 10) / 10 : roundup;
  for (const kv of m[2]!.split("/")) {
    const [k, v] = kv.split(":");
    if (k && v) parts[k] = v;
  }
  const { AV, AC, PR, UI, S, C, I, A } = parts;
  if (!AV || !AC || !PR || !UI || !S || !C || !I || !A) return null;
  const av = (W.AV as any)[AV];
  const ac = (W.AC as any)[AC];
  const ui = (W.UI as any)[UI];
  const c = (W.CIA as any)[C];
  const i = (W.CIA as any)[I];
  const a = (W.CIA as any)[A];
  if (S !== "U" && S !== "C") return null;
  const changed = S === "C";
  const prMap: Record<string, number> = changed
    ? { N: 0.85, L: 0.68, H: 0.5 }
    : { N: 0.85, L: 0.62, H: 0.27 };
  const pr = prMap[PR];
  if ([av, ac, ui, c, i, a, pr].some((x) => x === undefined)) return null;

  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  const exploitability = 8.22 * av * ac * pr! * ui;
  if (impact <= 0) return 0;
  return changed
    ? round(Math.min(1.08 * (impact + exploitability), 10))
    : round(Math.min(impact + exploitability, 10));
}

/** v3 벡터를 계산할 수 없을 때 정렬에만 쓰는 등급 대표값 (CVSS 등급 구간의 대표값) */
export function labelScore(label: string | null | undefined): number | null {
  switch ((label ?? "").toUpperCase()) {
    case "CRITICAL":
      return 9.0;
    case "HIGH":
      return 7.0;
    case "MODERATE":
    case "MEDIUM":
      return 4.0;
    case "LOW":
      return 0.1;
    default:
      return null;
  }
}
