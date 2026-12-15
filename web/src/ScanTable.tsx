import type { PackageResult } from "./api";

function stateLabel(r: PackageResult): { text: string; cls: string } {
  if (r.activelyExploited) return { text: "실제 공격 중", cls: "b-kev" };
  if (r.vulns.length > 0) return { text: "취약", cls: "b-vuln" };
  if (r.state === "failed") return { text: "확인 실패", cls: "b-fail" };
  if (r.deprecated) return { text: "deprecated", cls: "b-dep" };
  return { text: "문제 없음", cls: "b-ok" };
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

export function ScanTable({ results, statusOf }: { results: PackageResult[]; statusOf?: (r: PackageResult) => string | undefined }) {
  return (
    <table className="scan">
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
      <tbody>
        {results.map((r) => {
          const s = stateLabel(r);
          return (
            <tr key={`${r.name}@${r.version}`}>
              <td>
                <details>
                  <summary>
                    <code>{r.name}</code> {r.version}
                  </summary>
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
                    <div className="vuln" key={v.id}>
                      <a href={v.url} target="_blank" rel="noreferrer">
                        {v.id}
                      </a>{" "}
                      {v.aliases.join(", ")} {v.activelyExploited && <span className="badge b-kev">KEV</span>}
                      <div className="muted">
                        {v.score !== null ? `점수 ${v.score}${v.scoreSource === "severity_label" ? " (등급 기반)" : ""}` : "점수 없음"}
                        {v.fixedVersions.length > 0 ? ` · 수정 버전 ${v.fixedVersions.join(", ")}` : " · 수정 버전 없음"}
                      </div>
                      <p lang="en">
                        <b>{v.summary}</b>
                      </p>
                      {v.details && <pre lang="en">{v.details}</pre>}
                    </div>
                  ))}
                </details>
              </td>
              <td>
                <span className={`badge ${s.cls}`}>{s.text}</span>
              </td>
              <td>{r.maxScore ?? "-"}</td>
              <td>{recommendText(r)}</td>
              <td>{r.latest ?? "-"}</td>
              {statusOf && <td>{statusOf(r) ?? "-"}</td>}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
