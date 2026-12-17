import type { Session } from "@supabase/supabase-js";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, localDeps, setSession, supabase, type FeedItem, type PackageResult, type Pkg, type SourceInfo } from "./api";
import { fmt, safeHref, sortLikeServer } from "./lib";
import { ScanTable } from "./ScanTable";

type Tab = "scan" | "feed" | "projects";

/** 같은 파일을 다시 골라도 onChange 가 일어나도록 선택을 비운다 */
const takeFile = (e: React.ChangeEvent<HTMLInputElement>) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  return f;
};

function ScanTab() {
  const [results, setResults] = useState<PackageResult[] | null>(null);
  const [skipped, setSkipped] = useState<Pkg[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [hasSaved, setHasSaved] = useState(() => (localDeps.load()?.length ?? 0) > 0);

  // 페이지를 열 때 브라우저에 저장된 목록으로 재점검 (탭을 떠나면 결과를 버린다)
  useEffect(() => {
    const saved = localDeps.load();
    if (!saved?.length) return;
    let alive = true;
    setBusy(true);
    api
      .scan(saved)
      .then((r) => alive && setResults(r.results))
      .catch((e) => alive && setError((e as Error).message))
      .finally(() => alive && setBusy(false));
    return () => {
      alive = false;
    };
  }, []);

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    setBusy(true);
    try {
      const r = await api.scanLockfile(await f.text());
      localDeps.save(r.packages);
      setHasSaved(true);
      setResults(r.results);
      setSkipped(r.skipped);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const failed = results?.filter((r) => r.state === "failed") ?? [];
  const retryFailed = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.scan(failed.map(({ name, version }) => ({ name, version })));
      const fixed = new Map(r.results.map((x) => [`${x.name}@${x.version}`, x]));
      setResults(sortLikeServer(results!.map((x) => fixed.get(`${x.name}@${x.version}`) ?? x)));
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <p>
        <code>package-lock.json</code>을 올리면 패키지별 취약점, 권장 버전, 지원 중단 여부를 보여줍니다. 비회원의 의존성 목록은 이 브라우저에만
        저장됩니다.
      </p>
      <label>
        package-lock.json 선택{" "}
        <input type="file" accept=".json,application/json" onChange={(e) => onFile(takeFile(e))} disabled={busy} />
      </label>
      {(results || hasSaved) && (
        <button
          onClick={() => {
            localDeps.clear();
            setHasSaved(false);
            setResults(null);
            setError(null);
          }}
        >
          저장한 목록 지우기
        </button>
      )}
      {busy && <p className="muted">점검 중…</p>}
      {error && <p className="error">{error}</p>}
      {failed.length > 0 && (
        <p className="error">
          확인 실패 {failed.length}개 (문제 없음이 아닙니다) <button onClick={retryFailed} disabled={busy}>실패한 패키지 다시 점검</button>
        </p>
      )}
      {results && <ScanTable results={results} />}
      {skipped.length > 0 && (
        <p className="muted">점검 제외 (레지스트리 정확 버전 아님): {skipped.map((s) => `${s.name}@${s.version}`).join(", ")}</p>
      )}
    </section>
  );
}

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
        if (id === reqId.current) setError((e as Error).message);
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
      .catch((e) => alive && setSourcesError((e as Error).message));
    return () => {
      alive = false;
    };
  }, []);

  const label = (id: string) => areas.find((a) => a.id === id)?.label ?? id;
  const srcName = (id: string) => sources.find((s) => s.id === id)?.name ?? id;
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].sort()));

  return (
    <section>
      <div className="filters" role="toolbar" aria-label="필터">
        <span className="muted">유형</span>
        {([[null, "전체"], ["advisory", "보안 권고"], ["news", "뉴스"]] as const).map(([id, l]) => (
          <button key={l} className={`chip ${type === id ? "on" : ""}`} aria-pressed={type === id} onClick={() => setType(id)}>
            {l}
          </button>
        ))}
        <span className="muted">영역</span>
        {areas.map((a) => (
          <button key={a.id} className={`chip ${picked.includes(a.id) ? "on" : ""}`} aria-pressed={picked.includes(a.id)} onClick={() => toggle(a.id)}>
            {a.label}
          </button>
        ))}
        {picked.length > 0 && (
          <button className="chip" onClick={() => setPicked([])}>
            영역 해제
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {!busy && items.length === 0 && !error && <p className="muted">항목이 없습니다.</p>}
      <ul className="feed">
        {items.map((it) => (
          <li key={`${it.type}-${it.id}`}>
            <span className={`badge ${it.type === "advisory" ? "b-vuln" : "b-ok"}`}>{it.type === "advisory" ? "보안 권고" : "뉴스"}</span>{" "}
            <a href={safeHref(it.link)} target="_blank" rel="noopener noreferrer">
              {it.title}
            </a>
            {it.myProject && <span className="badge b-kev">내 프로젝트 해당</span>}
            <div className="muted">
              {srcName(it.source)} · {fmt(it.publishedAt)} · {it.areas.map(label).join(", ")}
              {it.packages.length > 0 && ` · ${it.packages.join(", ")}`}
            </div>
          </li>
        ))}
      </ul>
      {busy && <p className="muted">불러오는 중…</p>}
      {next && !busy && <button onClick={() => load(next)}>더 보기</button>}
      <h4>출처 상태</h4>
      {sourcesError && <p className="error">출처 상태를 불러오지 못했습니다: {sourcesError}</p>}
      <ul className="muted">
        {sources.map((s) => (
          <li key={s.id}>
            {s.name}
            {s.official ? "" : " (비공식)"}: 마지막 성공 {fmt(s.lastSuccessAt)}
            {s.lastError && ` · 최근 실패: ${s.lastError}`}
          </li>
        ))}
      </ul>
    </section>
  );
}

const STATUS_LABEL: Record<string, string> = { none: "-", change_required: "변경 필요", resolved: "해결됨" };

function ProjectsTab() {
  const [list, setList] = useState<{ id: string; name: string; updatedAt: string }[]>([]);
  const [open, setOpen] = useState<Awaited<ReturnType<typeof api.project>> | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => api.projects().then((r) => setList(r.projects)).catch((e) => setError((e as Error).message)), []);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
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
      if (n === openReq.current) setOpen(p);
    });

  return (
    <section>
      <h3>새 프로젝트</h3>
      <label>
        프로젝트 이름 <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </label>{" "}
      <label>
        lock 파일{" "}
        <input
          type="file"
          accept=".json,application/json"
          disabled={busy || !name.trim()}
          onChange={(e) => {
            const f = takeFile(e);
            if (f) run(async () => { const r = await api.createProject(name.trim(), await f.text()); setName(""); await refresh(); await openProject(r.project.id); });
          }}
        />
      </label>
      {error && <p className="error">{error}</p>}
      <h3>내 프로젝트</h3>
      <ul>
        {list.map((p) => (
          <li key={p.id}>
            <button className="link" disabled={busy} onClick={() => openProject(p.id)}>{p.name}</button> <span className="muted">{fmt(p.updatedAt)}</span>
          </li>
        ))}
      </ul>
      {open && (
        <div>
          <h3>{open.project.name}</h3>
          <label>
            lock 파일 다시 올리기{" "}
            <input type="file" accept=".json,application/json" disabled={busy} onChange={(e) => { const f = takeFile(e); if (f) run(async () => { await api.reupload(open.project.id, await f.text()); await openProject(open.project.id); }); }} />
          </label>
          <button disabled={busy} onClick={() => run(async () => { await api.recheck(open.project.id); await openProject(open.project.id); })}>다시 점검</button>{" "}
          <button
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`"${open.project.name}" 프로젝트와 저장된 의존성·점검 결과·보고 기록을 지웁니다. 되돌릴 수 없습니다.`)) return;
              run(async () => { await api.deleteProject(open.project.id); setOpen(null); await refresh(); });
            }}
          >
            프로젝트 삭제
          </button>
          <ScanTable
            results={sortLikeServer(open.checks.map((c) => c.result))}
            statusOf={(r) => STATUS_LABEL[open.checks.find((c) => c.packageName === r.name && c.installedVersion === r.version)?.status ?? "none"]}
          />
        </div>
      )}
    </section>
  );
}

export function App() {
  const [tab, setTab] = useState<Tab>("scan");
  const [sess, setSess] = useState<Session | null>(null);

  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setSess(data.session);
    });
    const { data } = supabase.auth.onAuthStateChange((_e, s) => {
      setSession(s);
      setSess(s);
      if (!s) setTab((t) => (t === "projects" ? "scan" : t)); // 로그아웃하면 빈 화면이 남지 않게
    });
    return () => data.subscription.unsubscribe();
  }, []);

  // repo 권한은 요청하지 않는다 (기본 범위만)
  const login = () => supabase?.auth.signInWithOAuth({ provider: "github", options: { redirectTo: window.location.href } });

  return (
    <div className="wrap">
      <header>
        <h1>IT News Hub</h1>
        <div>
          {supabase ? (
            sess ? (
              <>
                <span className="muted">{sess.user.email ?? sess.user.id}</span> <button onClick={() => supabase!.auth.signOut()}>로그아웃</button>
              </>
            ) : (
              <button onClick={login}>GitHub 로그인</button>
            )
          ) : (
            <span className="muted">로그인 설정 없음</span>
          )}
        </div>
      </header>
      <nav aria-label="탭">
        {(
          [
            ["scan", "점검"],
            ["feed", "피드"],
            ...(sess ? [["projects", "내 프로젝트"]] : []),
          ] as [Tab, string][]
        ).map(([id, label]) => (
          <button key={id} className={tab === id ? "on" : ""} aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      {tab === "scan" && <ScanTab />}
      {tab === "feed" && <FeedTab />}
      {tab === "projects" && sess && <ProjectsTab key={sess.user.id} />}
    </div>
  );
}
