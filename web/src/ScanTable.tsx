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

function recommendText(r: PackageResult): string {
  if (r.state === "failed") return "-";
  switch (r.recommendedKind) {
    case "fix_same_major":
      return r.recommended!;
    case "fix_major_change":
      return `${r.recommended} (메이저 변경)`;
    case "no_fix":
      return "수정 버전 없음";
    case "same_major_latest":
      return `${r.recommended} (같은 메이저 최신, 참고)`;
    default:
      return "-";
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
              <th>패키지</th>
              <th>상태</th>
              <th>심각도</th>
              <th>권장 버전</th>
              <th>latest</th>
              {statusOf && <th>점검 상태</th>}
            </tr>
          </thead>
          <tbody ref={ref}>
            {shown.map((r) => {
              const s = stateOf(r);
              const hasMore = r.vulns.length > 0 || r.failureReasons.length > 0 || !!r.deprecated || r.noFixVulnIds.length > 0;
              return (
                <tr key={`${r.name}@${r.version}`} data-reveal className={`r-${s}`}>
                  <td data-l="패키지">
                    {hasMore ? (
                      <details>
                        <summary>
                          <code>{r.name}</code> <span className="ver">{r.version}</span>
                        </summary>
                        <Detail r={r} />
                      </details>
                    ) : (
                      <span className="plain">
                        <code>{r.name}</code> <span className="ver">{r.version}</span>
                      </span>
                    )}
                    {showSources && r.sources?.length ? <span className="srcs">{r.sources.join(" · ")}</span> : null}
                  </td>
                  <td data-l="상태">
                    <span className={`badge b-${s}`}>{STATE_LABEL[s]}</span>
                  </td>
                  <td data-l="심각도" className="num">
                    {r.maxScore ?? "-"}
                  </td>
                  <td data-l="권장 버전">{recommendText(r)}</td>
                  <td data-l="latest">{r.latest ?? "-"}</td>
                  {statusOf && <td data-l="점검 상태">{statusOf(r) ?? "-"}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {shown.length === 0 && <p className="empty">조건에 맞는 패키지가 없습니다.</p>}
    </div>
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
