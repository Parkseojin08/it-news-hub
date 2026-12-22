import { useId, useState } from "react";
import type { PackageResult } from "./api";
import { STATE_LABEL, stateOf } from "./lib";
import { useReveal } from "./motion";

interface Props {
  results: PackageResult[];
  statusOf?: (r: PackageResult) => string | undefined;
  /** 레포 프로젝트 전체 보기: 이 버전이 들어 있는 lock 파일을 이름 아래에 보여 준다 */
  showSources?: boolean;
}

/** 권장 버전과 덧붙이는 설명 (좁은 표에서는 설명이 아랫줄로 간다) */
function recommendText(r: PackageResult): { text: string; note?: string } {
  if (r.state === "failed") return { text: "-" };
  if (r.malicious && r.recommendedKind === "no_fix") return { text: "제거", note: "안전한 버전 없음" };
  if (r.malicious && r.recommended && r.recommended.localeCompare(r.version, "en", { numeric: true }) < 0) return { text: r.recommended, note: "안전한 이전 버전" };
  switch (r.recommendedKind) {
    case "fix_same_major":
      return { text: r.recommended! };
    case "fix_major_change":
      return { text: r.recommended!, note: "메이저 변경" };
    case "no_fix":
      return { text: "수정 버전 없음" };
    case "same_major_latest":
      return { text: r.recommended!, note: "같은 메이저 최신" };
    default:
      return { text: "-" };
  }
}

export function ScanTable({ results, statusOf, showSources }: Props) {
  const qid = useId();
  const [q, setQ] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const needle = q.trim().toLowerCase();
  const shown = results.filter((r) => (!needle || r.name.toLowerCase().includes(needle)) && (!onlyIssues || stateOf(r) !== "ok"));
  const ref = useReveal<HTMLTableSectionElement>(`${needle}|${onlyIssues}|${results.length}`);

  return (
    <div className="results">
      <div className="tools">
        <label htmlFor={qid} className="sr">
          패키지 이름으로 찾기
        </label>
        <input id={qid} type="search" placeholder="패키지 이름으로 찾기" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} />
          문제 있는 것만
        </label>
        <span className="mut">
          {shown.length} / {results.length}
        </span>
      </div>
      <div className="scroll">
        <table className="scan stack">
          <thead>
            <tr>
              <th className="c-pkg">패키지</th>
              <th className="c-state">상태</th>
              <th className="c-sev">심각도</th>
              <th className="c-rec">권장 버전</th>
              <th className="c-latest">latest</th>
              {statusOf && <th className="c-status">점검 상태</th>}
            </tr>
          </thead>
          <tbody ref={ref}>
            {shown.map((r) => (
              <Row key={`${r.name}@${r.version}`} r={r} status={statusOf ? (statusOf(r) ?? "-") : undefined} showSources={showSources} />
            ))}
          </tbody>
        </table>
      </div>
      {shown.length === 0 && <p className="empty">조건에 맞는 패키지가 없습니다.</p>}
    </div>
  );
}

interface RowProps {
  r: PackageResult;
  /** 점검 상태. undefined 면 그 칸이 없는 표 */
  status?: string;
  showSources?: boolean;
}

/** 패키지 한 줄. 펼친 상세는 이름 칸에 갇히지 않게 표 전체 폭의 다음 줄에 둔다 */
function Row({ r, status, showSources }: RowProps) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const s = stateOf(r);
  const hasMore = r.vulns.length > 0 || r.failureReasons.length > 0 || !!r.deprecated || r.noFixVulnIds.length > 0;
  const rec = recommendText(r);
  const name = (
    <span className="pkg-n">
      <code>{r.name}</code> <span className="ver">{r.version}</span>
    </span>
  );
  return (
    <>
      <tr data-reveal className={`r-${s} ${open ? "open" : ""}`}>
        <td data-l="패키지" className="c-pkg">
          {hasMore ? (
            <button type="button" className="pkg" aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={() => setOpen(!open)}>
              {name}
            </button>
          ) : (
            <span className="pkg">{name}</span>
          )}
          {showSources && r.sources?.length ? <span className="srcs">{r.sources.join(" · ")}</span> : null}
        </td>
        <td data-l="상태">
          <span className={`badge b-${s}`}>{STATE_LABEL[s]}</span>
        </td>
        <td data-l="심각도" className="num">
          {r.maxScore ?? "-"}
        </td>
        <td data-l="권장 버전">
          {rec.text}
          {rec.note && <span className="rec-note"> ({rec.note})</span>}
          {r.latest && r.latest !== rec.text && <span className="in-latest">latest {r.latest}</span>}
        </td>
        <td data-l="latest" className="c-latest">
          {r.latest ?? "-"}
        </td>
        {status !== undefined && (
          <td data-l="점검 상태" className="c-status">
            {status}
          </td>
        )}
      </tr>
      {open && (
        <tr id={detailId} className={`detail-row r-${s}`}>
          <td colSpan={status !== undefined ? 5 : 4}>
            <Detail r={r} />
          </td>
          {/* 좁은 표에서 latest 칸을 숨길 때 칸 수가 어긋나지 않게 같은 칸을 비워 둔다 */}
          <td className="c-latest" />
        </tr>
      )}
    </>
  );
}

function Detail({ r }: { r: PackageResult }) {
  return (
    <div className="detail">
      {r.failureReasons.length > 0 && (
        <ul className="reasons">
          {r.failureReasons.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      )}
      {r.deprecated && <p className="dep">deprecated: {r.deprecated}</p>}
      {r.noFixVulnIds.length > 0 && <p>수정 버전 없음: {r.noFixVulnIds.join(", ")}</p>}
      {r.vulns.map((v) => (
        <article className="vuln" key={v.id}>
          <header>
            <a href={v.url} target="_blank" rel="noreferrer">
              {v.id}
            </a>
            {v.malicious && <span className="badge b-mal">악성</span>}
            {v.activelyExploited && <span className="badge b-kev">KEV</span>}
            <span className="mut">{v.aliases.join(", ")}</span>
          </header>
          <p className="mut">
            {v.score !== null ? `점수 ${v.score}${v.scoreSource === "severity_label" ? " (등급 기반)" : ""}` : "점수 없음"}
            {v.fixedVersions.length > 0 ? ` · 수정 버전 ${v.fixedVersions.join(", ")}` : " · 수정 버전 없음"}
          </p>
          <p lang="en" className="vs">
            {v.summary}
          </p>
          {v.details && <pre lang="en">{v.details}</pre>}
        </article>
      ))}
    </div>
  );
}
