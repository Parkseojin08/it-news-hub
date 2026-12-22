import type { Session } from "@supabase/supabase-js";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, localDeps, setSession, supabase, type FeedItem, type PackageResult, type Pkg, type SourceInfo } from "./api";
import type { ProjectSummary } from "./types";
import { DropZone, FileButton } from "./FilePick";
import { FixCommands } from "./FixCommands";
import { GitHubConnect, RepoLinkPanel, RepoTree } from "./GitHubConnect";
import type { PackageResult as Result } from "./types";
import { fmt, fmtShort, safeHref, sortLikeServer, tabFromHash, type Tab } from "./lib";
import { useReveal } from "./motion";
import { Notify } from "./Notify";
import { ScanTable } from "./ScanTable";
import { Alert, Boundary, Busy } from "./Status";
import { Summary } from "./Summary";
import { ThemeToggle } from "./Theme";

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

function ScanTab() {
  const [results, setResults] = useState<PackageResult[] | null>(null);
  const [skipped, setSkipped] = useState<Pkg[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);

  const [hasSaved, setHasSaved] = useState(() => (localDeps.load()?.length ?? 0) > 0);

  // 페이지를 열 때 브라우저에 저장된 목록으로 한 번 재점검한다 (탭을 오가도 결과는 남는다)
  useEffect(() => {
    const saved = localDeps.load();
    if (!saved?.length) return;
    let alive = true;
    setBusy(true);
    api
      .scan(saved)
      .then((r) => alive && setResults(r.results))
      .catch((e) => alive && setError(msg(e)))
      .finally(() => alive && setBusy(false));
    return () => {
      alive = false;
    };
  }, []);

  const rescanSaved = async () => {
    const saved = localDeps.load();
    if (!saved?.length) return;
    setBusy(true);
    setError(null);
    try {
      setResults((await api.scan(saved)).results);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (f: File) => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.scanLockfile(await f.text());
      localDeps.save(r.packages);
      setHasSaved(true);
      setFileName(f.name);
      setResults(r.results);
      setSkipped(r.skipped);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const failed = results?.filter((r) => r.state === "failed") ?? [];
  const retryFailed = async () => {
    setBusy(true);
    setError(null);
    try {
      // 위치 정보(via)도 함께 보내야 다시 점검한 패키지의 명령어가 남는다
      const r = await api.scan(failed.map(({ name, version, via }) => (via ? { name, version, via } : { name, version })));
      const fixed = new Map(r.results.map((x) => [`${x.name}@${x.version}`, x]));
      setResults(sortLikeServer(results!.map((x) => fixed.get(`${x.name}@${x.version}`) ?? x)));
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const clear = () => {
    localDeps.clear();
    setHasSaved(false);
    setResults(null);
    setSkipped([]);
    setFileName(null);
    setError(null);
  };

  return (
    <>
      <section className={`hero ${results ? "compact" : ""}`}>
        <div className="hero-t">
          <h1>의존성 점검</h1>
          <p className="lead">
            lock 파일(<code>package-lock.json</code>, <code>yarn.lock</code>, <code>pnpm-lock.yaml</code>, <code>bun.lock</code>)을 올리면 패키지마다 알려진 취약점, 실제 공격에 쓰이는지, 권장 버전, 지원 중단 여부를 보여줍니다.
          </p>
          <div className="row">
            {results && <FileButton label="다른 파일 올리기" onFile={onFile} disabled={busy} />}
            {(results || hasSaved) && (
              <button className="btn ghost" onClick={clear} disabled={busy}>
                저장한 목록 지우기
              </button>
            )}
            {fileName && <span className="mut">{fileName}</span>}
          </div>
        </div>
        {!results && <DropZone onFile={onFile} disabled={busy} />}
      </section>

      {busy && <Busy text="점검 중입니다. 패키지가 많으면 조금 걸립니다." />}
      <Alert text={error} onRetry={!results && hasSaved && !busy ? rescanSaved : undefined} />

      {results && (
        <>
          <Summary results={results} />
          {failed.length > 0 && (
            <div className="alert warn">
              <span>확인 실패 {failed.length}개는 문제 없음이 아니라 아직 모르는 상태입니다.</span>
              <button className="btn" onClick={retryFailed} disabled={busy}>
                실패한 패키지 다시 점검
              </button>
            </div>
          )}
          <FixCommands results={results} />
          <ScanTable results={results} />
        </>
      )}
      {skipped.length > 0 && (
        <p className="mut note">점검 제외 (레지스트리의 정확한 버전이 아님): {skipped.map((s) => `${s.name}@${s.version}`).join(", ")}</p>
      )}
    </>
  );
}

const TYPES = [
  [null, "전체"],
  ["advisory", "보안 권고"],
  ["news", "뉴스"],
] as const;

function FeedTab() {
  const [type, setType] = useState<"advisory" | "news" | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [items, setItems] = useState<FeedItem[]>([]);
  const [areas, setAreas] = useState<{ id: string; label: string }[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 마지막 요청의 응답만 반영한다 (필터를 빠르게 바꿀 때 늦게 온 예전 응답이 덮어쓰지 않게)
  const reqId = useRef(0);
  const filterKey = `${type ?? ""}|${picked.join(",")}`;

  const load = useCallback(
    async (cursor: string | null) => {
      const id = ++reqId.current;
      setBusy(true);
      setError(null);
      try {
        const r = await api.feed({ type, areas: picked, cursor });
        if (id !== reqId.current) return;
        setAreas(r.areas);
        setItems((prev) => (cursor ? [...prev, ...r.items] : r.items));
        setNext(r.nextCursor);
      } catch (e) {
        if (id === reqId.current) setError(msg(e));
      } finally {
        if (id === reqId.current) setBusy(false);
      }
    },
    // filterKey 가 type·picked 를 대표한다
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filterKey],
  );
  useEffect(() => {
    setItems([]);
    setNext(null);
    load(null); // 새 요청이 요청 번호를 올리므로 이전 필터의 응답은 버려진다
  }, [load]);
  useEffect(() => {
    let alive = true;
    api
      .sources()
      .then((r) => alive && setSources(r.sources))
      .catch((e) => alive && setSourcesError(msg(e)));
    return () => {
      alive = false;
    };
  }, []);

  const list = useReveal<HTMLOListElement>(items.length);
  const label = (id: string) => areas.find((a) => a.id === id)?.label ?? id;
  const srcName = (id: string) => sources.find((s) => s.id === id)?.name ?? id;
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].sort()));
  const failing = sources.filter((s) => s.lastError).length;

  return (
    <>
      <section className="head">
        <h1>피드</h1>
        <p className="lead">보안 권고와 개발 뉴스를 한곳에 모았습니다. 기사 본문은 저장하지 않고 원문으로 연결합니다.</p>
      </section>

      <div className="filters" role="toolbar" aria-label="필터">
        <div className="seg-ctl" role="group" aria-label="유형">
          {TYPES.map(([id, l]) => (
            <button key={l} className={type === id ? "on" : ""} aria-pressed={type === id} onClick={() => setType(id)}>
              {l}
            </button>
          ))}
        </div>
        <div className="chips" role="group" aria-label="영역">
          {areas.map((a) => (
            <button key={a.id} className={`chip ${picked.includes(a.id) ? "on" : ""}`} aria-pressed={picked.includes(a.id)} onClick={() => toggle(a.id)}>
              {a.label}
            </button>
          ))}
          {picked.length > 0 && (
            <button className="chip clear" onClick={() => setPicked([])}>
              영역 해제
            </button>
          )}
        </div>
      </div>

      <Alert text={error} onRetry={busy ? undefined : () => load(items.length ? next : null)} />
      {!busy && items.length === 0 && !error && <p className="empty">조건에 맞는 항목이 없습니다.</p>}
      <ol className="feed" ref={list}>
        {items.map((it) => (
          <li key={`${it.type}-${it.id}`} data-reveal className={it.myProject ? "mine" : ""}>
            <div className="f-side">
              <span className={`tag t-${it.type}`}>{it.type === "advisory" ? "보안 권고" : "뉴스"}</span>
              <time className="mut">{fmtShort(it.publishedAt)}</time>
            </div>
            <div className="f-main">
              <a href={safeHref(it.link)} target="_blank" rel="noopener noreferrer">
                {it.titleKo ?? it.title}
              </a>
              {it.titleKo && (
                <p className="f-orig" lang="en">
                  {it.title}
                </p>
              )}
              <p className="mut">
                {srcName(it.source)}
                {it.areas.length > 0 && ` · ${it.areas.map(label).join(", ")}`}
                {it.packages.length > 0 && (
                  <>
                    {" · "}
                    {it.packages.map((p) => (
                      <code key={p}>{p}</code>
                    ))}
                  </>
                )}
              </p>
            </div>
            {it.myProject && <span className="badge b-kev">내 프로젝트 해당</span>}
          </li>
        ))}
      </ol>
      {busy && <Busy text="불러오는 중" />}
      {next && !busy && (
        <div className="more">
          <button className="btn" onClick={() => load(next)}>
            더 보기
          </button>
        </div>
      )}

      <section className="sources" aria-labelledby="src-h">
        <h2 id="src-h">
          출처 상태 <span className="mut">{sources.length ? (failing ? `${failing}곳 최근 실패` : "모두 정상") : ""}</span>
        </h2>
        {sourcesError && <p className="alert">출처 상태를 불러오지 못했습니다: {sourcesError}</p>}
        <ul>
          {sources.map((s) => (
            <li key={s.id} className={s.lastError ? "bad" : ""}>
              <span className="dot" aria-hidden="true" />
              <div>
                <b>{s.name}</b>
                {!s.official && <span className="mut"> · 비공식</span>}
                <p className="mut">마지막 성공 {fmt(s.lastSuccessAt)}</p>
                {s.lastError && <p className="err">최근 실패: {s.lastError}</p>}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

const STATUS_LABEL: Record<string, string> = { none: "-", change_required: "변경 필요", resolved: "해결됨" };

function ProjectsTab() {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [open, setOpen] = useState<Awaited<ReturnType<typeof api.project>> | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  // 레포 프로젝트에서 고른 lock 파일 (null = 레포 전체). 다른 프로젝트를 열면 전체로 돌아간다
  const [scope, setScope] = useState<{ projectId: string; path: string } | null>(null);

  const refresh = useCallback(() => api.projects().then((r) => setList(r.projects)).catch((e) => setError(msg(e))), []);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  // 마지막으로 연 프로젝트의 응답만 반영한다
  const openReq = useRef(0);
  const openProject = (id: string) =>
    run(async () => {
      const n = ++openReq.current;
      const p = await api.project(id);
      if (n === openReq.current) {
        setOpen(p);
        setRenaming(null);
      }
    });
  const create = (f: File) =>
    run(async () => {
      const r = await api.createProject(name.trim(), await f.text());
      setName("");
      await refresh();
      await openProject(r.project.id);
    });

  return (
    <>
      <section className="head">
        <h1>내 프로젝트</h1>
        <p className="lead">lock 파일을 프로젝트로 저장해 두면 새 권고가 나올 때 다시 확인하고, 해당되면 메일로 알려줍니다.</p>
      </section>
      <Alert text={error} onRetry={list === null && !busy ? refresh : undefined} />
      <div className="proj">
        <aside>
          <GitHubConnect
            disabled={busy}
            // 같은 레포가 여럿이면 서버와 같이 먼저 만든 것
            saved={
              new Map(
                [...(list ?? [])]
                  .reverse()
                  .flatMap((p) => (p.repo ? [[p.repo.repoId, { id: p.id, paused: p.repo.installationId === null, paths: p.repo.files.map((f) => f.path) }] as const] : [])),
              )
            }
            onOpen={openProject}
            onCreated={async (id) => {
              await refresh();
              await openProject(id);
            }}
          />
          <form className="new" onSubmit={(e) => e.preventDefault()}>
            <label htmlFor="pname">또는 lock 파일 직접 올리기: 프로젝트 이름</label>
            <input id="pname" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="예: 사내 관리자 웹" />
            <FileButton label="lock 파일 골라 저장" onFile={create} disabled={busy || !name.trim()} />
          </form>
          <ul className="plist">
            {list === null && <li className="mut">불러오는 중</li>}
            {list?.length === 0 && <li className="mut">아직 저장한 프로젝트가 없습니다.</li>}
            {list?.map((p) => (
              <li key={p.id}>
                <button
                  className={open?.project.id === p.id ? "on" : ""}
                  aria-current={open?.project.id === p.id ? "true" : undefined}
                  disabled={busy}
                  onClick={() => openProject(p.id)}
                >
                  <b>{p.name}</b>
                  <span className="mut">{p.repo ? `${p.repo.fullName} · ` : ""}{fmt(p.updatedAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <div className="pmain">
          {busy && <Busy text="처리 중" />}
          {!open && !busy && (
            <div className="blank">
              <p>왼쪽에서 프로젝트를 고르거나, GitHub 레포를 연결하거나 lock 파일을 올려 새로 만드세요.</p>
            </div>
          )}
          {open && (
            <>
              <div className="phead">
                {renaming === null ? (
                  <h2>
                    {open.project.name}{" "}
                    <button className="link" disabled={busy} onClick={() => setRenaming(open.project.name)}>
                      이름 바꾸기
                    </button>
                  </h2>
                ) : (
                  <form
                    className="rename"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const name = renaming.trim();
                      if (!name) return;
                      run(async () => {
                        const r = await api.updateProject(open.project.id, { name });
                        setOpen({ ...open, project: { ...open.project, name: r.project.name } });
                        setRenaming(null);
                        await refresh();
                      });
                    }}
                  >
                    <label htmlFor="rename" className="sr">
                      새 이름
                    </label>
                    <input id="rename" value={renaming} maxLength={100} onChange={(e) => setRenaming(e.target.value)} autoFocus />
                    <button className="btn sm" disabled={busy || !renaming.trim()}>
                      저장
                    </button>
                    <button type="button" className="btn ghost sm" onClick={() => setRenaming(null)}>
                      취소
                    </button>
                  </form>
                )}
                <div className="row">
                  {/* 레포와 연결된 프로젝트는 레포의 파일이 기준이라 직접 올리지 않는다 */}
                  {!open.project.repo && (
                    <FileButton
                      label="lock 파일 다시 올리기"
                      disabled={busy}
                      onFile={(f) =>
                        run(async () => {
                          await api.reupload(open.project.id, await f.text());
                          await openProject(open.project.id);
                        })
                      }
                    />
                  )}
                  <button
                    className="btn ghost"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await api.recheck(open.project.id);
                        await openProject(open.project.id);
                      })
                    }
                  >
                    다시 점검
                  </button>
                  <button
                    className="btn danger"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`"${open.project.name}" 프로젝트와 저장된 의존성·점검 결과·보고 기록을 지웁니다. 되돌릴 수 없습니다.`)) return;
                      run(async () => {
                        await api.deleteProject(open.project.id);
                        setOpen(null);
                        await refresh();
                      });
                    }}
                  >
                    삭제
                  </button>
                </div>
              </div>
              {open.project.repo && (
                <RepoLinkPanel key={open.project.id} projectId={open.project.id} repo={open.project.repo} onChanged={() => openProject(open.project.id)} />
              )}
              {(() => {
                const all = open.checks.map((c) => c.result);
                const repo = open.project.repo;
                const files = repo?.files ?? [];
                const path = scope?.projectId === open.project.id && files.some((f) => f.path === scope.path) ? scope.path : null;
                // 파일 하나만 묶였으면 그 파일 기준으로 명령어를 만든다
                const cmdPath = path ?? (files.length === 1 ? files[0]!.path : null);
                const dirOf = (p: string) => p.split("/").slice(0, -1).join("/");
                const forFile = (p: string) => (r: Result): Result => ({ ...r, via: r.viaBySource?.[p] ?? null, fitsParents: r.fitsBySource?.[p] ?? null });
                const shown = path ? all.filter((r) => r.sources?.includes(path)).map(forFile(path)) : all;
                const cmdResults = cmdPath ? all.filter((r) => r.sources?.includes(cmdPath)).map(forFile(cmdPath)) : all;
                const statusOf = (r: Result) =>
                  STATUS_LABEL[open.checks.find((c) => c.packageName === r.name && c.installedVersion === r.version)?.status ?? "none"];
                return (
                  <div className={repo && files.length ? "pscope" : ""}>
                    {repo && files.length > 0 && (
                      <RepoTree repo={repo} results={all} scope={path} onScope={(p) => setScope(p ? { projectId: open.project.id, path: p } : null)} />
                    )}
                    <div className="pscope-main">
                      {path && (
                        <p className="scope-t">
                          <code>{path}</code> 의 의존성
                        </p>
                      )}
                      <Summary results={shown} />
                      {repo && files.length > 1 && !path ? (
                        // 레포 전체: 취약점이 있는 lock 파일마다 그 폴더 기준 명령어를 나눠 보여 준다
                        files.map((f) => {
                          const mine = all.filter((r) => r.sources?.includes(f.path));
                          if (!mine.some((r) => r.vulns.length > 0)) return null;
                          return <FixCommands key={f.path} file={f.path} results={mine.map(forFile(f.path))} cwd={dirOf(f.path)} noManifest={f.manifest === false} linked />;
                        })
                      ) : (
                        <FixCommands
                          results={cmdResults}
                          file={cmdPath ?? undefined}
                          cwd={cmdPath ? dirOf(cmdPath) : undefined}
                          noManifest={files.find((f) => f.path === cmdPath)?.manifest === false}
                          linked={!!repo}
                        />
                      )}
                      <Notify
                        key={open.project.id}
                        projectId={open.project.id}
                        notifyEmail={open.project.notifyEmail}
                        onChanged={(notifyEmail) => setOpen({ ...open, project: { ...open.project, notifyEmail } })}
                      />
                      <ScanTable results={sortLikeServer(shown)} statusOf={statusOf} showSources={!!repo && files.length > 1 && !path} />
                    </div>
                  </div>
                );
              })()}
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** 로그인하지 않고 #projects 로 들어왔을 때 */
function LoginGate({ onLogin, ready }: { onLogin: () => void; ready: boolean }) {
  return (
    <section className="gate">
      <h1>내 프로젝트</h1>
      <p className="lead">lock 파일을 프로젝트로 저장하고 새 권고 알림을 받으려면 GitHub로 로그인하세요. 저장소 권한은 요청하지 않습니다.</p>
      {ready ? (
        <button className="btn" onClick={onLogin}>
          GitHub 로그인
        </button>
      ) : (
        <p className="mut">로그인 설정이 없어 이 기능을 쓸 수 없습니다.</p>
      )}
    </section>
  );
}

export function App() {
  const [tab, setTabState] = useState<Tab>(() => tabFromHash(window.location.hash));
  // 한 번 연 탭은 숨기기만 하고 지우지 않는다 (돌아와도 다시 불러오지 않게)
  const [seen, setSeen] = useState<Set<Tab>>(() => new Set([tabFromHash(window.location.hash)]));
  const [sess, setSess] = useState<Session | null>(null);

  const show = useCallback((t: Tab) => {
    setTabState(t);
    setSeen((s) => (s.has(t) ? s : new Set(s).add(t)));
  }, []);
  // 주소(#feed 등)로 탭을 고른다: 새로고침·뒤로 가기·링크 공유가 된다
  const go = (t: Tab) => {
    window.location.hash = t;
    show(t);
  };
  useEffect(() => {
    const on = () => show(tabFromHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, [show]);

  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setSess(data.session);
    });
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      setSess(s);
      // 로그인 전에 보던 탭으로 돌아간다 (로그인 응답이 주소의 # 을 쓰기 때문)
      if (event === "SIGNED_IN") {
        const back = sessionStorage.getItem("itnh.afterLogin");
        sessionStorage.removeItem("itnh.afterLogin");
        if (back) {
          window.location.hash = tabFromHash(back);
          show(tabFromHash(back));
        }
      }
    });
    return () => data.subscription.unsubscribe();
  }, [show]);

  // repo 권한은 요청하지 않는다 (기본 범위만). 돌아올 주소에는 # 을 붙이지 않는다
  const login = () => {
    sessionStorage.setItem("itnh.afterLogin", tab);
    supabase?.auth.signInWithOAuth({ provider: "github", options: { redirectTo: window.location.origin + window.location.pathname } });
  };
  const logout = async () => {
    await supabase?.auth.signOut();
    if (tab === "projects") go("scan");
  };
  const meta = sess?.user.user_metadata as { user_name?: string; avatar_url?: string } | undefined;
  const tabs: [Tab, string][] = [["scan", "점검"], ["feed", "피드"], ["projects", "내 프로젝트"]];

  return (
    <>
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          // 주소의 # 은 탭을 뜻하므로 바꾸지 않고 본문으로 초점만 옮긴다
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        본문으로 건너뛰기
      </a>
      <header className="bar">
        <div className="bar-in">
          <a className="brand" href="#scan" onClick={() => show("scan")}>
            <span className="mark" aria-hidden="true" />
            IT News Hub
          </a>
          <nav aria-label="탭">
            {tabs.map(([id, label]) => (
              <a key={id} href={`#${id}`} className={tab === id ? "on" : ""} aria-current={tab === id ? "page" : undefined}>
                {label}
              </a>
            ))}
          </nav>
          <div className="who">
            <ThemeToggle />
            {supabase ? (
              sess ? (
                <>
                  {meta?.avatar_url && <img src={meta.avatar_url} alt="" width={28} height={28} />}
                  <span className="mut name">{meta?.user_name ?? sess.user.email ?? "로그인됨"}</span>
                  <button className="btn ghost sm" onClick={logout}>
                    로그아웃
                  </button>
                </>
              ) : (
                <button className="btn sm" onClick={login}>
                  GitHub 로그인
                </button>
              )
            ) : (
              <span className="mut">로그인 설정 없음</span>
            )}
          </div>
        </div>
      </header>
      <main className="page" id="main" tabIndex={-1}>
        <div hidden={tab !== "scan"}>
          <Boundary area="점검">
            <ScanTab />
          </Boundary>
        </div>
        {seen.has("feed") && (
          <div hidden={tab !== "feed"}>
            <Boundary area="피드">
              <FeedTab />
            </Boundary>
          </div>
        )}
        {tab === "projects" && !sess && <LoginGate onLogin={login} ready={!!supabase} />}
        {seen.has("projects") && sess && (
          <div hidden={tab !== "projects"}>
            <Boundary area="내 프로젝트">
              <ProjectsTab key={sess.user.id} />
            </Boundary>
          </div>
        )}
      </main>
      <footer className="foot">출처: OSV, npm, GitHub Advisory, KISA, CISA KEV, Hacker News, GeekNews, OpenAI, Anthropic</footer>
    </>
  );
}
