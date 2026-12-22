// 프로젝트 메일 알림: 켜기·끄기, 받는 주소, 보낸 기록
import { useCallback, useEffect, useState } from "react";
import { api, type ReportList } from "./api";
import { fmt } from "./lib";
import { Alert } from "./Status";

interface Props {
  projectId: string;
  notifyEmail: string | null;
  onChanged: (notifyEmail: string | null) => void;
}

const STATE: Record<ReportList["reports"][number]["state"], string> = {
  sent: "보냄",
  pending: "보낼 차례",
  failed: "보내기 실패",
  off: "알림 꺼짐 (안 보냄)",
};

export function Notify({ projectId, notifyEmail, onChanged }: Props) {
  const [list, setList] = useState<ReportList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testedTo, setTestedTo] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .reports(projectId)
      .then(setList)
      .catch((e) => setError((e as Error).message));
  }, [projectId]);
  useEffect(load, [load]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    setError(null);
    setTestedTo(null);
    setTestError(null);
    try {
      const r = await api.updateProject(projectId, { notify: on });
      onChanged(r.project.notifyEmail);
      load(); // 보낼 차례였던 기록이 "알림 꺼짐"으로 바뀐다
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setTesting(true);
    setTestError(null);
    setTestedTo(null);
    try {
      setTestedTo((await api.testMail(projectId)).to);
    } catch (e) {
      setTestError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  const on = notifyEmail !== null;
  return (
    <section className="notify" aria-labelledby="notify-h">
      <div className="notify-top">
        <div>
          <h3 id="notify-h">메일 알림</h3>
          <p className="mut">
            {on ? (
              <>
                새 권고가 이 프로젝트에 해당하면 <b>{notifyEmail}</b>로 알려줍니다.
              </>
            ) : (
              "꺼져 있습니다. 해당 권고가 나와도 기록만 남고 메일은 보내지 않습니다."
            )}
          </p>
        </div>
        <label className="switch">
          <input type="checkbox" role="switch" checked={on} disabled={busy} onChange={(e) => toggle(e.target.checked)} />
          <span aria-hidden="true" />
          <span className="sr">메일 알림</span>
        </label>
      </div>
      {list && !list.mailConfigured && (
        <p className="hint">지금은 서버에 메일 발송 서비스가 설정되지 않아, 알림을 켜도 메일이 나가지 않고 기록만 남습니다.</p>
      )}
      {on && list?.mailConfigured && (
        <div className="notify-test">
          <button className="btn ghost sm" onClick={sendTest} disabled={testing || busy}>
            {testing ? "보내는 중" : "테스트 메일 보내기"}
          </button>
          <span className="mut" role="status">
            {testedTo && <>{testedTo}로 보냈습니다. 몇 분 안에 오지 않으면 스팸함을 확인하세요. 스팸함에 있으면 “스팸 해제”를 눌러야 실제 알림도 받은편지함으로 옵니다.</>}
          </span>
        </div>
      )}
      <Alert text={testError} />
      <Alert text={error} onRetry={load} />
      <h4>보낸 기록</h4>
      {list === null && !error && <p className="mut">불러오는 중</p>}
      {list?.reports.length === 0 && <p className="mut">아직 기록이 없습니다. 저장한 의존성에 해당하는 새 권고가 나오면 여기에 쌓입니다.</p>}
      {list && list.reports.length > 0 && (
        <ul className="reports">
          {list.reports.map((r) => (
            <li key={r.id}>
              <span className={`rs rs-${r.state}`}>{STATE[r.state]}</span>
              <span>
                <code>
                  {r.packageName}@{r.version}
                </code>
                {r.recommended && <> → {r.recommended}</>}
                <span className="mut"> · {r.vulnIds.join(", ")}</span>
              </span>
              <time className="mut">{fmt(r.sentAt ?? r.createdAt)}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
