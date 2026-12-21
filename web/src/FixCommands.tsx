// 점검 결과 → 프로젝트 터미널에 붙여 넣을 고치는 명령어
import { useEffect, useId, useMemo, useState } from "react";
import { buildFixPlan, cdLine, joinLines, type FixGroup } from "./fix";
import type { PackageResult } from "./types";

interface Props {
  results: PackageResult[];
  /** 레포 안 lock 파일 폴더 ("" = 루트). 주면 명령어 첫 줄에 cd 를 넣는다 */
  cwd?: string;
  /** 제목 옆에 붙일 lock 파일 경로 (레포 전체 보기에서 파일마다 나눠 보여 줄 때) */
  file?: string;
}

const RISK_LABEL: Record<FixGroup["risk"], string> = { safe: "바로 실행", check: "확인 후 실행" };

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http 주소나 권한 거부 등으로 Clipboard API 를 못 쓰면 예전 방식으로 복사한다
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function CopyButton({ text, label, primary }: { text: string; label: string; primary?: boolean }) {
  const [state, setState] = useState<"idle" | "done" | "fail">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      className={`btn sm ${primary ? "" : "ghost"}`}
      disabled={!text}
      onClick={async () => setState((await copyText(text)) ? "done" : "fail")}
    >
      <span aria-live="polite">{state === "done" ? "복사했습니다" : state === "fail" ? "복사 실패: 직접 선택하세요" : label}</span>
    </button>
  );
}

export function FixCommands({ results, cwd, file }: Props) {
  const cd = cwd ? cdLine(cwd) : null;
  const withCd = (lines: string[]) => (cd ? [cd, ...lines] : lines);
  const hid = useId();
  const kevCount = results.filter((r) => r.activelyExploited).length;
  const [kevOnly, setKevOnly] = useState(false);
  const plan = useMemo(() => buildFixPlan(results, { kevOnly: kevOnly && kevCount > 0 }), [results, kevOnly, kevCount]);
  const safe = plan.groups.filter((g) => g.risk === "safe");
  const hasTargets = plan.groups.length > 0 || plan.manual.length > 0 || plan.waiting.length > 0 || plan.noPlacement > 0;
  if (!hasTargets && !kevOnly) return null;

  return (
    <section className="fix" aria-labelledby={hid}>
      <div className="fix-h">
        <div>
          <h2 id={hid}>
            고치는 명령어{file && <code className="fix-file">{file}</code>}
          </h2>
          <p className="mut">
            {cd ? `레포 루트에서 연 터미널에 붙여 넣으세요 (첫 줄 ${cd} 로 이 lock 파일 폴더로 이동합니다).` : "package.json 이 있는 프로젝트 폴더의 터미널에 붙여 넣으세요."} 여러 줄을 한 번에 붙여 넣으면 차례로 실행됩니다 (bash, zsh, PowerShell, cmd).
            실행한 뒤 새 lock 파일을 다시 올리면(레포를 연결했다면 push 하면) 해결됐는지 확인됩니다.
          </p>
        </div>
        <div className="row">
          {kevCount > 0 && (
            <label className="check">
              <input type="checkbox" checked={kevOnly} onChange={(e) => setKevOnly(e.target.checked)} />
              실제 공격 중인 것만
            </label>
          )}
          {safe.length > 0 && safe.length < plan.groups.length && <CopyButton text={withCd([joinLines(safe)]).join("\n")} label="바로 실행할 것만 복사" />}
          {plan.groups.length > 0 && <CopyButton text={withCd([joinLines(plan.groups)]).join("\n")} label={`전부 복사 (${plan.fixable}개)`} primary />}
        </div>
      </div>

      {!hasTargets && (
        <p className="mut">고를 대상이 없습니다.</p>
      )}

      {plan.groups.map((g) => (
        <article key={g.id} className={`fix-g risk-${g.risk}`}>
          <header>
            <span className={`tag t-${g.risk}`}>{RISK_LABEL[g.risk]}</span>
            <h3>
              {g.title} <span className="mut">{g.items.length}개</span>
            </h3>
            <CopyButton text={withCd(g.lines).join("\n")} label="복사" />
          </header>
          <p className="mut">{g.desc}</p>
          <pre className="cmd" tabIndex={0} aria-label={`${g.title} 명령어`}>
            <code>{withCd(g.lines).join("\n")}</code>
          </pre>
          <details>
            <summary>대상 패키지 {g.items.length}개</summary>
            <ul className="fix-items">
              {g.items.map((it) => (
                <li key={`${it.name}@${it.from}`}>
                  {it.kev && <span className="kev-dot" title="실제 공격 중" aria-label="실제 공격 중" />}
                  <code>{it.name}</code> {it.from} → <b>{it.to}</b> 이상
                  {it.note && <span className="mut"> · {it.note}</span>}
                </li>
              ))}
            </ul>
          </details>
        </article>
      ))}

      {plan.waiting.length > 0 && (
        <article className="fix-g manual">
          <header>
            <span className="tag t-manual">실행 뒤 다시 확인</span>
            <h3>
              위 직접 의존성을 올리면 함께 바뀔 수 있는 것 <span className="mut">{plan.waiting.length}개</span>
            </h3>
          </header>
          <p className="mut">
            지금 강제로 지정하면 불필요한 overrides 가 남습니다. 위 명령어를 실행한 뒤 새 package-lock.json 을 다시 올리면 남은 것만 다시 계산합니다.
          </p>
          <ul className="fix-items">
            {plan.waiting.map((w) => (
              <li key={`${w.name}@${w.version}`}>
                {w.kev && <span className="kev-dot" title="실제 공격 중" aria-label="실제 공격 중" />}
                <code>{w.name}</code> {w.version} <span className="mut">· {w.via.join(", ")} 를 통해 설치됨</span>
              </li>
            ))}
          </ul>
        </article>
      )}

      {plan.manual.length > 0 && (
        <article className="fix-g manual">
          <header>
            <span className="tag t-manual">직접 확인</span>
            <h3>
              명령어로 고치지 못하는 것 <span className="mut">{plan.manual.length}개</span>
            </h3>
          </header>
          <ul className="fix-items">
            {plan.manual.map((m) => (
              <li key={`${m.name}@${m.version}`}>
                {m.kev && <span className="kev-dot" title="실제 공격 중" aria-label="실제 공격 중" />}
                <code>{m.name}</code> {m.version} <span className="mut">· {m.reason}</span>
              </li>
            ))}
          </ul>
        </article>
      )}

      {plan.noPlacement > 0 && (
        <p className="alert warn">
          <span>
            {plan.noPlacement}개는 의존성 위치 정보가 없어 명령어를 만들지 못했습니다. 고치는 명령어는 package-lock.json(npm 7 이상)과 bun.lock 에서 만듭니다 (yarn·pnpm lock 은 표의 권장 버전을 참고하세요).
          </span>
        </p>
      )}
    </section>
  );
}
