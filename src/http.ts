export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  constructor(
    public status: number,
    public url: string,
    message?: string,
  ) {
    super(message ?? `HTTP ${status} ${url}`);
  }
}

/**
 * 시간 제한이 있는 fetch. 제한 시간은 응답 헤더뿐 아니라 본문을 끝까지 받을 때까지 적용된다.
 * (헤더만 받고 타이머를 풀면 본문이 느리게 올 때 끝없이 기다린다 — 리뷰 M)
 * 본문은 제한 시간 안에 메모리로 받아 둔 뒤 같은 상태·헤더의 Response 로 돌려준다.
 */
export async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 20000, ...rest } = init;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`시간 초과 (${timeoutMs}ms) ${url}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const res = await fetchFn(url, { ...rest, signal: ctrl.signal });
        const body = await res.arrayBuffer();
        const nullBody = [101, 204, 205, 304].includes(res.status);
        return new Response(nullBody ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 동시 실행 수를 제한해 순서를 유지한 채 매핑한다 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}
