// 공개 점검 경로 보호: 요청 하나가 OSV·npm 외부 호출 수천 건을 일으키므로
// (1) 클라이언트별 분당 요청 수와 (2) 서버 전체 동시 점검 수를 제한한다.
// 프로세스 안에서만 세는 제한이다. Vercel 은 인스턴스를 여러 개 띄울 수 있어 인스턴스마다 따로 센다 (D-49).

export interface RateLimiterOptions {
  limit: number; // 창 하나에 허용하는 요청 수
  windowMs: number;
  maxKeys?: number; // 메모리 상한
}

export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private opts: RateLimiterOptions) {}

  /** 허용되면 null, 막히면 다시 시도할 수 있을 때까지 남은 초 */
  check(key: string, now = Date.now()): number | null {
    const cur = this.hits.get(key);
    if (!cur || cur.resetAt <= now) {
      if (this.hits.size >= (this.opts.maxKeys ?? 10000)) this.sweep(now);
      this.hits.set(key, { count: 1, resetAt: now + this.opts.windowMs });
      return null;
    }
    if (cur.count >= this.opts.limit) return Math.max(1, Math.ceil((cur.resetAt - now) / 1000));
    cur.count++;
    return null;
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    if (this.hits.size >= (this.opts.maxKeys ?? 10000)) this.hits.clear();
  }
}

/** 동시에 실행하는 작업 수 상한. 대기열이 가득 차면 즉시 거절한다 */
export class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(
    private max: number,
    private maxQueue: number,
  ) {}

  /** 실행 권한을 얻으면 release 함수, 대기열이 가득 차면 null */
  async acquire(): Promise<(() => void) | null> {
    if (this.active < this.max) {
      this.active++;
      return this.releaser();
    }
    if (this.queue.length >= this.maxQueue) return null;
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    return this.releaser();
  }

  private releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}

/**
 * 프록시 뒤의 클라이언트 식별자.
 * Vercel 은 x-real-ip·x-forwarded-for 를 실제 접속 주소로 덮어쓰지만 나머지 헤더는 클라이언트가 보낸 그대로 넘긴다.
 * Render 는 true-client-ip·cf-connecting-ip 를 채운다. 위조될 수 있어 동시 실행 상한과 함께 쓴다.
 */
export function clientKey(headers: { get(name: string): string | null | undefined }, opts: { vercel?: boolean } = {}): string {
  const direct = opts.vercel ? headers.get("x-real-ip") : (headers.get("true-client-ip") ?? headers.get("cf-connecting-ip"));
  if (direct) return direct.trim();
  const xff = headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]!.trim();
  return "unknown";
}
