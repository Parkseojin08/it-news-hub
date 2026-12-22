// 점검 결과 → 프로젝트 터미널에 붙여 넣을 고치는 명령어
import { useEffect, useId, useMemo, useState } from "react";
import { buildFixPlan, cdLine, forShell, planSummary, planTotal, type FixGroup, type Shell } from "./fix";
import type { PackageResult } from "./types";

interface Props {
  results: PackageResult[];
  /** 레포 안 lock 파일 폴더 ("" = 루트). 주면 명령어 첫 줄에 cd 를 넣는다 */
  cwd?: string;
  /** 제목 옆에 붙일 lock 파일 경로 (레포 전체 보기에서 파일마다 나눠 보여 줄 때) */
  file?: string;
  /** lock 파일 폴더에 package.json 이 없음. 설치 명령이 상위 폴더의 package.json 을 바꾸므로 명령어 대신 이유를 보여 준다 */
  noManifest?: boolean;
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

const SHELL_LABEL: Record<Shell, string> = { unix: "macOS·Linux", powershell: "Windows PowerShell", cmd: "Windows cmd" };
const SHELL_KEY = "itnh.shell";
/** 처음에는 접속한 OS 로 고르고, 바꾼 값은 기억한다 */
function initialShell(): Shell {
  const saved = localStorage.getItem(SHELL_KEY);
  if (saved === "unix" || saved === "powershell" || saved === "cmd") return saved;
  return /Windows/i.test(navigator.userAgent) ? "powershell" : "unix";
}
const SHELL_TIP: Record<Shell, string> = {
  unix: "여러 줄을 한 번에 붙여 넣으면 차례로 실행됩니다.",
  powershell:
    "여러 줄을 한 번에 붙여 넣으면 차례로 실행됩니다. 스크립트 실행 정책 때문에 npm.ps1 이 막히는 경우가 많아 npm 대신 npm.cmd 를 씁니다.",
  cmd: "cmd 에 맞게 한 줄(&&)로 묶었습니다. 앞 명령이 실패하면 뒤 명령은 실행하지 않습니다.",
};

/** 접기·펼치기가 되는 상자 (명령어 묶음·목록 공통) */
function Fold({
  className,
  title,
  tag,
  count,
  defaultOpen,
  actions,
  children,
}: {
  className: string;
  title: string;
  tag: React.ReactNode;
  count: number;
  defaultOpen: boolean;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <article className={`${className} ${open ? "" : "folded"}`}>
      <header>
        <button type="button" className="fold-btn" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
          <span className="chev" aria-hidden="true">
            ▸
          </span>
          {tag}
          <span className="fold-t">
            {title} <span className="mut">{count}개</span>
          </span>
          <span className="sr">{open ? "접기" : "펼치기"}</span>
        </button>
        {actions}
      </header>
      <div id={bodyId} hidden={!open} className="fold-body">
        {children}
      </div>
    </article>
  );
}

export function FixCommands({ results, cwd, file, noManifest }: Props) {
  const cd = cwd ? cdLine(cwd) : null;
  const [shell, setShellState] = useState<Shell>(initialShell);
  const setShell = (v: Shell) => {
    setShellState(v);
    localStorage.setItem(SHELL_KEY, v);
  };
  const [open, setOpen] = useState(true);
  /** cd 를 앞에 붙이고 고른 셸 형태로 */
  const shaped = (lines: string[]) => forShell(cd ? [cd, ...lines] : lines, shell);
  const text = (lines: string[]) => shaped(lines).join("\n");
  const hid = useId();
  const sid = useId();
  const kevCount = results.filter((r) => r.activelyExploited).length;
  const [kevOnly, setKevOnly] = useState(false);
  const plan = useMemo(() => buildFixPlan(results, { kevOnly: kevOnly && kevCount > 0 }), [results, kevOnly, kevCount]);
  const safe = plan.groups.filter((g) => g.risk === "safe");
  const hasTargets = plan.groups.length > 0 || plan.manual.length > 0 || plan.waiting.length > 0 || plan.noPlacement > 0;
  if (!hasTargets && !kevOnly) return null;

  return (
    <section className={`fix ${open ? "" : "folded"}`} aria-labelledby={hid}>
      <div className="fix-h">
        <div>
          <h2 id={hid}>
            <button type="button" className="fold-btn big" aria-expanded={open} onClick={() => setOpen(!open)}>
              <span className="chev" aria-hidden="true">
                ▸
              </span>
              고치는 명령어{file && <code className="fix-file">{file}</code>}
              <span className="mut fix-count">취약 {planTotal(plan)}개</span>
            </button>
          </h2>
          {open && !noManifest && hasTargets && <p className="fix-sum">{planSummary(plan)}</p>}
          {open && !noManifest && (
            <p className="mut">
              {cd ? `레포 루트에서 연 터미널에 붙여 넣으세요 (첫 명령 ${shaped([])[0]} 로 이 lock 파일 폴더로 이동합니다).` : "package.json 이 있는 프로젝트 폴더의 터미널에 붙여 넣으세요."}{" "}
              {SHELL_TIP[shell]} 실행한 뒤 lock 파일을 다시 올리면(레포를 연결했다면 push 하면) 해결됐는지 확인됩니다.
            </p>
          )}
        </div>
        {open && !noManifest && (
          <div className="row">
            <div className="seg" role="radiogroup" aria-labelledby={sid}>
              <span id={sid} className="sr">
                터미널 종류
              </span>
              {(Object.keys(SHELL_LABEL) as Shell[]).map((k) => (
                <label key={k} className={shell === k ? "on" : ""}>
                  <input type="radio" name={sid} checked={shell === k} onChange={() => setShell(k)} />
                  {SHELL_LABEL[k]}
                </label>
              ))}
            </div>
            {kevCount > 0 && (
              <label className="check">
                <input type="checkbox" checked={kevOnly} onChange={(e) => setKevOnly(e.target.checked)} />
                실제 공격 중인 것만
              </label>
            )}
            {safe.length > 0 && safe.length < plan.groups.length && <CopyButton text={text(safe.flatMap((g) => g.lines))} label="바로 실행할 것만 복사" />}
            {plan.groups.length > 0 && <CopyButton text={text(plan.groups.flatMap((g) => g.lines))} label="명령어 전부 복사" primary />}
          </div>
        )}
      </div>

      {open && noManifest && (
        <div className="alert warn">
          <span>
            이 lock 파일이 있는 폴더에 <code>package.json</code> 이 없어 명령어를 만들지 않았습니다. 여기서 설치 명령을 실행하면 이 파일 대신 상위 폴더의{" "}
            <code>package.json</code> 이 바뀔 수 있습니다. 테스트나 예시용 파일이라면 위의 “묶을 파일 바꾸기”에서 체크를 풀어 목록에서 빼세요.
          </span>
        </div>
      )}
      {open && !noManifest && (
        <>
          {!hasTargets && <p className="mut">고를 대상이 없습니다.</p>}

          {plan.groups.map((g) => (
            <Fold
              key={g.id}
              className={`fix-g risk-${g.risk}`}
              tag={<span className={`tag t-${g.risk}`}>{RISK_LABEL[g.risk]}</span>}
              title={g.title}
              count={g.items.length}
              defaultOpen
              actions={<CopyButton text={text(g.lines)} label="복사" />}
            >
              <p className="mut">{g.desc}</p>
              {g.node && (
                <p className="fix-node">
                  <b>Node {g.node.min} 이상</b>이 필요합니다 ({g.node.names.join(", ")}). 먼저 <code>node -v</code> 로 확인하세요.
                </p>
              )}
              <pre className="cmd" tabIndex={0} aria-label={`${g.title} 명령어`}>
                <code>{text(g.lines)}</code>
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
            </Fold>
          ))}

          {plan.waiting.length > 0 && (
            <Fold
              className="fix-g manual"
              tag={<span className="tag t-manual">실행 뒤 다시 확인</span>}
              title="위 직접 의존성을 올리면 함께 바뀔 수 있는 것"
              count={plan.waiting.length}
              defaultOpen={false}
            >
              <p className="mut">
                지금 강제로 지정하면 불필요한 overrides 가 남습니다. 위 명령어를 실행한 뒤 lock 파일을 다시 올리면(레포는 push) 남은 것만 다시 계산합니다.
              </p>
              <ul className="fix-items">
                {plan.waiting.map((w) => (
                  <li key={`${w.name}@${w.version}`}>
                    {w.kev && <span className="kev-dot" title="실제 공격 중" aria-label="실제 공격 중" />}
                    <code>{w.name}</code> {w.version} <span className="mut">· {w.via.join(", ")} 를 통해 설치됨</span>
                  </li>
                ))}
              </ul>
            </Fold>
          )}

          {plan.manual.length > 0 && (
            <Fold className="fix-g manual" tag={<span className="tag t-manual">직접 확인</span>} title="명령어로 고치지 못하는 것" count={plan.manual.length} defaultOpen={false}>
              <ul className="fix-items">
                {plan.manual.map((m) => (
                  <li key={`${m.name}@${m.version}`}>
                    {m.kev && <span className="kev-dot" title="실제 공격 중" aria-label="실제 공격 중" />}
                    <code>{m.name}</code> {m.version} <span className="mut">· {m.reason}</span>
                  </li>
                ))}
              </ul>
            </Fold>
          )}

          {plan.noPlacement > 0 && (
            <p className="alert warn">
              <span>
                {plan.noPlacement}개는 의존성 위치 정보가 없어 명령어를 만들지 못했습니다. 이 기능 전에 저장한 결과라면 lock 파일을 다시 올리거나(레포는 "지금 다시 가져오기") 다시 점검하면 만들어집니다.
              </span>
            </p>
          )}
        </>
      )}
    </section>
  );
}
