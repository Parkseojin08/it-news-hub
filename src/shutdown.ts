import type { Repo } from "./db/repo";

/** 이 인스턴스가 수집 임대를 잡고 있는지. app 이 켜고 끄고, 종료할 때 읽는다 */
export interface CollectLock {
  held: boolean;
  /** 종료 중이면 새 수집을 시작하지 않는다 */
  closing: boolean;
}

/**
 * 종료 신호를 받았을 때: 새 수집을 막고, 돌고 있는 수집이 graceMs 안에 끝나면 그대로 두고, 아니면 임대를 풀어 다음 호출이 이어받게 한다.
 * 수집은 다시 돌려도 같은 결과가 되므로(이미 저장한 항목은 건너뛴다) 중간에 끊겨도 된다. 다른 인스턴스가 잡은 임대는 건드리지 않는다.
 */
export async function shutdown(lock: CollectLock, repo: Pick<Repo, "releaseLease">, graceMs = 20_000, stepMs = 200): Promise<void> {
  lock.closing = true;
  const until = Date.now() + graceMs;
  while (lock.held && Date.now() < until) await new Promise((r) => setTimeout(r, stepMs));
  if (!lock.held) return;
  await repo.releaseLease("collect").catch((e) => console.error("[shutdown] 수집 임대를 풀지 못했습니다:", e));
}
