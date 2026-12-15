import type { ReportRecord } from "../db/repo";
import type { ReportBatch, ReportPolicy } from "./interfaces";

/**
 * 기본 보고 방식: 수집할 때마다, 보내지 않은 기록을 받는 사람별로 한 통에 묶어 바로 보낸다.
 * - 즉시성: 30분 주기 수집 안에서 보고가 나간다 ("실제 공격 중"을 늦게 알리지 않는다).
 * - 메일 수: 한 번 수집에 받는 사람당 최대 한 통. Resend 무료 한도(하루 100통) 안에 들어가기 쉽다.
 * - 같은 입력에는 같은 메시지가 나온다 (정렬 고정, LLM 없음).
 * 너무 오래된 기록(기본 7일)은 보내지 않는다. 메일 설정 전 쌓인 오래된 기록이 한꺼번에 나가지 않게 하기 위함이다.
 */
export class ImmediateDigestPolicy implements ReportPolicy {
  constructor(
    private webBaseUrl: string | null = null,
    private maxAgeDays = 7,
  ) {}

  plan(records: ReportRecord[], now: Date): ReportBatch[] {
    const cutoff = now.getTime() - this.maxAgeDays * 86400000;
    const fresh = records.filter((r) => r.toEmail && Date.parse(r.createdAt) >= cutoff);
    const byTo = new Map<string, ReportRecord[]>();
    for (const r of fresh) {
      const list = byTo.get(r.toEmail!) ?? [];
      list.push(r);
      byTo.set(r.toEmail!, list);
    }
    return [...byTo.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([to, list]) => {
        const sorted = [...list].sort((a, b) =>
          a.payload.projectName !== b.payload.projectName
            ? a.payload.projectName < b.payload.projectName ? -1 : 1
            : a.payload.packageName < b.payload.packageName ? -1 : a.payload.packageName > b.payload.packageName ? 1 : a.id - b.id,
        );
        return { recordIds: sorted.map((r) => r.id), message: { to, subject: subjectFor(sorted), text: textFor(sorted, this.webBaseUrl) } };
      });
  }
}

function subjectFor(list: ReportRecord[]): string {
  return `[IT News Hub] 변경이 필요한 패키지 ${list.length}개`;
}

function textFor(list: ReportRecord[], webBaseUrl: string | null): string {
  const lines = ["새 보안 권고로 아래 패키지의 점검 결과가 \"변경 필요\"로 바뀌었습니다.", ""];
  let project = "";
  for (const r of list) {
    const p = r.payload;
    if (p.projectName !== project) {
      project = p.projectName;
      lines.push(`■ ${project}`);
    }
    lines.push(`- ${p.packageName} ${p.version} → 권장 ${p.recommended ?? "수정 버전 없음"} (${p.vulnIds.join(", ")})`);
  }
  lines.push("");
  if (webBaseUrl) lines.push(`자세히 보기: ${webBaseUrl.replace(/\/+$/, "")}`);
  lines.push("취약점 설명은 OSV 원문(영어)을 그대로 보여줍니다. 이 메일은 수집할 때 자동으로 보냅니다.");
  return lines.join("\n");
}
