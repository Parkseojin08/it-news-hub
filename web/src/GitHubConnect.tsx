// 내 프로젝트: GitHub 레포에서 package-lock.json 가져오기 (GitHub App, 읽기 권한만)
import { useEffect, useId, useMemo, useState } from "react";
import { api, ApiError } from "./api";
import type { GithubRepo, GithubStatus, PackageFolder } from "./types";

const KIND_LABEL: Record<PackageFolder["files"][number]["kind"], string> = {
  npm: "npm",
  yarn: "yarn",
  pnpm: "pnpm",
  bun: "bun",
  "bun-binary": "bun 바이너리",
  manifest: "",
};

/** 폴더별 lock 파일 체크 목록 (레포에서 가져오기·묶을 파일 바꾸기 공용) */
function LockFileChecklist({
  folders,
  truncated,
  paths,
  onToggle,
}: {
  folders: PackageFolder[];
  truncated: boolean;
  paths: string[];
  onToggle: (path: string, on: boolean) => void;
}) {
  return (
    <fieldset className="gh-folders">
      <legend>묶을 lock 파일 (폴더별, 한 프로젝트로 점검)</legend>
      {folders.map((f) => {
        const note = folderNote(f, folders);
        return (
          <div key={f.dir || "."} className="gh-folder">
            <p className="gh-dir">
              <span aria-hidden="true">▸ </span>
              {f.dir ? <code>{f.dir}/</code> : <span>루트</span>}
            </p>
            {f.files
              .filter((x) => x.supported)
              .map((x) => (
                <label key={x.path} className="check">
                  <input type="checkbox" value={x.path} checked={paths.includes(x.path)} onChange={(e) => onToggle(x.path, e.target.checked)} />
                  <code>{x.name}</code>
                  <span className="tag t-manual">{KIND_LABEL[x.kind]}</span>
                  {!x.suggested && <span className="mut gh-small">테스트·예시 폴더라 기본 제외</span>}
                </label>
              ))}
            {note && <p className="mut gh-small">{note}</p>}
          </div>
        );
      })}
      {truncated && <p className="mut gh-small">파일이 많아 일부만 보여 줍니다.</p>}
    </fieldset>
  );
}

/** 폴더에 고를 수 있는 lock 이 없을 때의 안내 */
function folderNote(f: PackageFolder, all: PackageFolder[]): string | null {
  if (f.files.some((x) => x.supported)) return null;
  if (f.files.some((x) => x.kind === "bun-binary"))
    return "bun.lockb(바이너리)는 읽을 수 없습니다. 이 폴더에서 bun install --save-text-lockfile 로 bun.lock 을 만들어 커밋하세요.";
  const parent = all.find((p) => p !== f && p.files.some((x) => x.supported) && (p.dir === "" || f.dir.startsWith(p.dir + "/")));
  if (parent) return `lock 파일이 없습니다. 워크스페이스라면 ${parent.dir || "루트"}의 lock 파일이 이 폴더도 함께 관리합니다.`;
  return "lock 파일이 없습니다. 이 폴더에서 npm install(또는 yarn·pnpm·bun install)로 lock 파일을 만들어 커밋하면 연결할 수 있습니다.";
}

/** 이미 저장한 레포의 프로젝트 */
export interface SavedRepo {
  id: string;
  /** App 설치가 해제돼 동기화가 멈춤. 누르면 여는 대신 다시 잇는다 */
  paused: boolean;
  /** 묶여 있던 lock 파일 */
  paths: string[];
}

interface Props {
  /** 프로젝트를 만들면 그 id 로 연다 */
  onCreated: (projectId: string) => void | Promise<void>;
  /** 이미 저장한 레포 id → 프로젝트. 고르면 새로 만들지 않고 그 프로젝트를 연다 */
  saved: Map<number, SavedRepo>;
  onOpen: (projectId: string) => void | Promise<void>;
  disabled?: boolean;
}

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

// 콜백 code 는 한 번만 쓸 수 있다. 화면이 다시 그려져도(개발 모드의 두 번 실행 등) 확인 요청을 하나만 보낸다
let linking: Promise<GithubStatus> | null = null;
let noteOnce: string | null | undefined;
function takeNote(): string | null {
  if (noteOnce === undefined) {
    noteOnce = sessionStorage.getItem("itnh.ghNote");
    sessionStorage.removeItem("itnh.ghNote");
  }
  return noteOnce;
}
function startStatus(): { linking: boolean; status: Promise<GithubStatus> } {
  const code = sessionStorage.getItem("itnh.ghCode");
  if (code) {
    sessionStorage.removeItem("itnh.ghCode");
    linking = api.githubLink(code).finally(() => setTimeout(() => (linking = null), 0));
  }
  return linking ? { linking: true, status: linking } : { linking: false, status: api.github() };
}

export function GitHubConnect({ onCreated, saved, onOpen, disabled }: Props) {
  const ids = useId();
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [repos, setRepos] = useState<GithubRepo[] | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<GithubRepo | null>(null);
  const [found, setFound] = useState<{ folders: PackageFolder[]; truncated: boolean } | null>(null);
  const [paths, setPaths] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 콜백 페이지(github-callback.html)가 남긴 안내 (조직 승인 대기 등)
  const [note, setNote] = useState<string | null>(takeNote);

  const loadRepos = async () => {
    const r = await api.githubRepos();
    setRepos(r.repos);
    setFailed(r.failed);
  };

  // 처음: 콜백에서 받은 code 가 있으면 설치 확인부터, 아니면 상태만
  useEffect(() => {
    let alive = true;
    (async () => {
      const start = startStatus();
      setBusy(start.linking ? "GitHub 연결을 확인하는 중" : "불러오는 중");
      try {
        const st = await start.status;
        if (!alive) return;
        setStatus(st);
        if (start.linking && st.installations.length === 0) setNote("확인된 설치가 없습니다. GitHub 에서 App 을 설치한 뒤 다시 연결하세요.");
        if (st.enabled && st.installations.length) {
          const r = await api.githubRepos();
          if (!alive) return;
          setRepos(r.repos);
          setFailed(r.failed);
        }
      } catch (e) {
        if (!alive) return;
        setError(msg(e));
        // 연결 확인이 실패해도 상태는 보여 준다
        api.github().then((st) => alive && setStatus(st)).catch(() => {});
      } finally {
        if (alive) setBusy(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (repos ?? []).filter((r) => !n || r.fullName.toLowerCase().includes(n)).slice(0, 50);
  }, [repos, q]);

  /** 묶을 파일 고르기를 연다. 파일 목록을 읽지 못하면 false */
  const choose = async (r: GithubRepo): Promise<boolean> => {
    setPicked(r);
    setFound(null);
    setPaths([]);
    setName(r.fullName.split("/")[1] ?? r.fullName);
    setError(null);
    setBusy("패키지 파일을 찾는 중");
    try {
      const lf = await api.githubLockfiles(r.installationId, r.id);
      setFound({ folders: lf.folders, truncated: lf.truncated });
      // 점검할 수 있는 lock 을 모두 고른 채로 시작한다 (테스트·예시 폴더 것은 빼 둔다)
      setPaths(lf.folders.flatMap((f) => f.files).filter((x) => x.suggested).map((x) => x.path));
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  /** 동기화가 멈춘 레포: 묶여 있던 파일로 다시 가져온다 (서버가 같은 프로젝트를 이어 쓴다). 안 되면 파일을 다시 고르게 한다 */
  const relink = async (r: GithubRepo, s: SavedRepo) => {
    if (s.paths.length === 0) {
      await choose(r);
      return;
    }
    setError(null);
    setBusy("다시 연결해 점검하는 중");
    let id: string;
    try {
      id = (await api.createFromRepo({ installationId: r.installationId, repoId: r.id, paths: s.paths })).project.id;
    } catch (e) {
      // choose 가 오류를 지우므로 그 뒤에 이유를 다시 보여 준다
      if (await choose(r)) setError(`묶여 있던 파일로 다시 연결하지 못했습니다. 아래에서 파일을 다시 고르세요. (${msg(e)})`);
      return;
    } finally {
      setBusy(null);
    }
    setQ("");
    await onCreated(id);
  };

  const pick = (r: GithubRepo) => {
    const s = saved.get(r.id);
    if (!s) return choose(r);
    return s.paused ? relink(r, s) : onOpen(s.id);
  };

  const toggle = (p: string, on: boolean) => setPaths((cur) => (on ? [...new Set([...cur, p])] : cur.filter((x) => x !== p)));

  const create = async () => {
    if (!picked || paths.length === 0) return;
    setError(null);
    setBusy("가져와서 점검하는 중");
    try {
      const r = await api.createFromRepo({ installationId: picked.installationId, repoId: picked.id, paths, name: name.trim() || undefined });
      setPicked(null);
      setFound(null);
      setQ("");
      await onCreated(r.project.id);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(null);
    }
  };

  // 서버에 App 설정이 없으면 아무것도 보이지 않는다 (직접 올리기만)
  if (status && !status.enabled) return null;
  const off = disabled || !!busy;
  const connected = (status?.installations.length ?? 0) > 0;

  return (
    <section className="gh" aria-labelledby={`${ids}-h`}>
      <h3 id={`${ids}-h`}>GitHub 레포에서 가져오기</h3>
      {note && <p className="gh-note">{note}</p>}
      {error && (
        <p className="gh-err" role="alert">
          {error}
        </p>
      )}
      {busy && (
        <p className="mut gh-busy" aria-live="polite">
          {busy}…
        </p>
      )}

      {status && !connected && (
        <>
          <p className="mut">
            레포를 연결하면 push 할 때마다 lock 파일을 다시 가져와 점검합니다. 직접 다시 올릴 필요가 없습니다.
          </p>
          <a className={`btn ${off ? "off" : ""}`} href={status.installUrl ?? undefined} aria-disabled={off}>
            GitHub 레포 연결
          </a>
          {status.authorizeUrl && (
            <a className="gh-small" href={status.authorizeUrl}>
              이미 설치했다면 연결만 확인
            </a>
          )}
        </>
      )}

      {connected && !picked && (
        <>
          <label htmlFor={`${ids}-q`} className="sr">
            레포 찾기
          </label>
          <input id={`${ids}-q`} type="search" placeholder="레포 이름으로 찾기" value={q} onChange={(e) => setQ(e.target.value)} disabled={!repos} />
          <ul className="gh-repos" aria-label="연결된 레포">
            {repos === null && <li className="mut">레포 목록을 불러오는 중</li>}
            {repos?.length === 0 && <li className="mut">App 에 허용한 레포가 없습니다. 아래 “레포 추가”에서 고르세요.</li>}
            {shown.map((r) => (
              <li key={`${r.installationId}/${r.id}`}>
                <button type="button" disabled={off} onClick={() => pick(r)}>
                  <span>{r.fullName}</span>
                  {saved.has(r.id) && <span className="tag t-manual">{saved.get(r.id)!.paused ? "멈춤 · 눌러서 다시 연결" : "저장됨"}</span>}
                  {r.private && <span className="tag t-manual">비공개</span>}
                </button>
              </li>
            ))}
          </ul>
          {failed.length > 0 && <p className="mut gh-small">목록을 읽지 못한 계정: {failed.join(", ")} (설치가 해제됐을 수 있습니다)</p>}
        </>
      )}

      {picked && (
        <form
          className="gh-pick"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <p>
            <b>{picked.fullName}</b> <span className="mut">· {picked.defaultBranch} 브랜치</span>
          </p>
          {found && found.folders.length === 0 && (
            <p className="gh-err">이 레포의 {picked.defaultBranch} 브랜치에서 package.json 이나 lock 파일을 찾지 못했습니다.</p>
          )}
          {found && found.folders.length > 0 && <LockFileChecklist folders={found.folders} truncated={found.truncated} paths={paths} onToggle={toggle} />}
          {/* 이미 저장한 레포는 프로젝트 이름을 그대로 쓴다 */}
          {!saved.has(picked.id) && (
            <>
              <label htmlFor={`${ids}-name`}>프로젝트 이름</label>
              <input id={`${ids}-name`} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </>
          )}
          <div className="row">
            <button className="btn" disabled={off || paths.length === 0}>
              {paths.length > 1 ? `${paths.length}개 묶어 저장` : "가져와 저장"}
            </button>
            <button type="button" className="btn ghost" disabled={!!busy} onClick={() => setPicked(null)}>
              다른 레포
            </button>
          </div>
        </form>
      )}

      {connected && status?.installUrl && (
        <p className="gh-small">
          <a href={status.installUrl}>레포 추가·권한 바꾸기</a>
          {" · "}
          <button type="button" className="link" disabled={off} onClick={() => loadRepos().catch((e) => setError(msg(e)))}>
            목록 새로고침
          </button>
        </p>
      )}
      <p className="mut gh-small">
        읽기 권한(Contents·Metadata)만 요청합니다. 고른 lock 파일만 읽고, 저장하는 것은 패키지 이름과 버전뿐입니다. 설치할 때 “Only select
        repositories”로 필요한 레포만 고르는 것을 권합니다.
      </p>
    </section>
  );
}

const blobHref = (repo: { fullName: string; branch: string }, path: string) =>
  `https://github.com/${repo.fullName.split("/").map(encodeURIComponent).join("/")}/blob/${encodeURIComponent(repo.branch)}/${path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;

/** 프로젝트 상세: 연결된 레포 상태와 지금 다시 가져오기·연결 끊기 */
export function RepoLinkPanel({
  projectId,
  repo,
  onChanged,
}: {
  projectId: string;
  repo: NonNullable<import("./types").ProjectSummary["repo"]>;
  /** 다시 가져오거나 끊은 뒤 프로젝트를 다시 읽는다 */
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ folders: PackageFolder[]; truncated: boolean; paths: string[] } | null>(null);
  const paused = repo.installationId === null;

  const openEdit = async () => {
    if (repo.installationId === null) return;
    setBusy("파일을 찾는 중");
    setResult(null);
    try {
      const lf = await api.githubLockfiles(repo.installationId, repo.repoId);
      setEdit({ folders: lf.folders, truncated: lf.truncated, paths: repo.files.map((f) => f.path) });
    } catch (e) {
      setResult(msg(e));
    } finally {
      setBusy(null);
    }
  };
  const saveEdit = async () => {
    if (!edit || edit.paths.length === 0) return;
    setBusy("바꾸고 다시 점검하는 중");
    try {
      const r = await api.updateRepoFiles(projectId, edit.paths);
      setEdit(null);
      setResult(r.outcome === "error" ? r.error : "묶을 파일을 바꾸고 다시 점검했습니다.");
      await onChanged();
    } catch (e) {
      setResult(msg(e));
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    setBusy("가져오는 중");
    setResult(null);
    try {
      const r = await api.syncProject(projectId);
      setResult(r.outcome === "error" ? null : r.outcome === "busy" ? "이미 다시 가져오는 중입니다." : "가져와서 다시 점검했습니다.");
      await onChanged();
    } catch (e) {
      setResult(msg(e));
    } finally {
      setBusy(null);
    }
  };
  const unlink = async () => {
    if (!window.confirm(`${repo.fullName} 연결을 끊습니다. 점검 결과는 남고, 이후에는 lock 파일을 직접 올려야 합니다.`)) return;
    setBusy("연결을 끊는 중");
    try {
      await api.unlinkRepo(projectId);
      await onChanged();
    } catch (e) {
      setResult(msg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={`repo-link ${paused || repo.error ? "warn" : ""}`} aria-label="연결된 GitHub 레포">
      <div>
        <p>
          <span className="tag t-safe">GitHub</span>{" "}
          <a href={`https://github.com/${repo.fullName.split("/").map(encodeURIComponent).join("/")}`} target="_blank" rel="noreferrer">
            {repo.fullName}
          </a>{" "}
          <span className="mut">
            · {repo.branch} · lock 파일 {repo.files.length}개
          </span>
        </p>
        <p className="mut gh-small">
          {paused
            ? "동기화를 멈췄습니다. 다시 이으려면 GitHub App 을 다시 설치한 뒤 왼쪽 “GitHub 레포에서 가져오기” 목록에서 이 레포를 누르세요. 프로젝트 이름과 메일 알림 설정은 그대로 남습니다."
            : `push 하면 자동으로 다시 점검합니다. 마지막 확인: ${repo.syncedAt ? new Date(repo.syncedAt).toLocaleString("ko-KR") : "아직 없음"}`}
        </p>
        {repo.error && (
          <p className="gh-err" role="alert">
            {repo.error}
          </p>
        )}
        {result && (
          <p className="mut gh-small" aria-live="polite">
            {result}
          </p>
        )}
      </div>
      <div className="row">
        <button className="btn sm" disabled={!!busy || paused} onClick={sync}>
          {busy === "가져오는 중" ? "가져오는 중…" : "지금 다시 가져오기"}
        </button>
        <button className="btn ghost sm" disabled={!!busy || paused} onClick={() => (edit ? setEdit(null) : openEdit())} aria-expanded={!!edit}>
          묶을 파일 바꾸기
        </button>
        <button className="btn ghost sm" disabled={!!busy} onClick={unlink}>
          연결 끊기
        </button>
      </div>
      {busy && busy !== "가져오는 중" && (
        <p className="mut gh-small repo-edit" aria-live="polite">
          {busy}…
        </p>
      )}
      {edit && (
        <form
          className="repo-edit gh-pick"
          onSubmit={(e) => {
            e.preventDefault();
            saveEdit();
          }}
        >
          <LockFileChecklist
            folders={edit.folders}
            truncated={edit.truncated}
            paths={edit.paths}
            onToggle={(p, on) => setEdit((cur) => cur && { ...cur, paths: on ? [...new Set([...cur.paths, p])] : cur.paths.filter((x) => x !== p) })}
          />
          <div className="row">
            <button className="btn sm" disabled={!!busy || edit.paths.length === 0}>
              {edit.paths.length}개로 바꾸고 다시 점검
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setEdit(null)}>
              취소
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** 레포 프로젝트의 파일 트리: 레포(전체) → lock 파일들. 고르면 그 범위로 결과를 거른다 */
export function RepoTree({
  repo,
  results,
  scope,
  onScope,
}: {
  repo: NonNullable<import("./types").ProjectSummary["repo"]>;
  results: import("./types").PackageResult[];
  scope: string | null;
  onScope: (path: string | null) => void;
}) {
  const issues = (rs: import("./types").PackageResult[]) => rs.filter((r) => r.vulns.length > 0).length;
  const name = repo.fullName.split("/")[1] ?? repo.fullName;
  return (
    <nav className="rtree" aria-label="lock 파일">
      <ul>
        <li>
          <button type="button" className={scope === null ? "on" : ""} aria-current={scope === null ? "true" : undefined} onClick={() => onScope(null)}>
            <b>{name}/</b>
            <span className="mut">
              전체 {results.length}개{issues(results) ? ` · 취약 ${issues(results)}` : ""}
            </span>
          </button>
          <ul>
            {repo.files.map((f) => {
              const mine = results.filter((r) => r.sources?.includes(f.path));
              return (
                <li key={f.path}>
                  <button type="button" className={scope === f.path ? "on" : ""} aria-current={scope === f.path ? "true" : undefined} onClick={() => onScope(f.path)}>
                    <code>{f.path}</code>
                    <span className={f.error ? "gh-err" : "mut"}>
                      {f.error ? "읽지 못함" : `${f.format ?? ""} ${mine.length}개${issues(mine) ? ` · 취약 ${issues(mine)}` : ""}`}
                    </span>
                  </button>
                  {scope === f.path && f.error && <p className="gh-err gh-small">{f.error}</p>}
                  {scope === f.path && (
                    <a className="gh-small rtree-src" href={blobHref(repo, f.path)} target="_blank" rel="noreferrer">
                      GitHub 에서 보기
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </li>
      </ul>
    </nav>
  );
}
