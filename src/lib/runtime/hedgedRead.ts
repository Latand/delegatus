/**
 * An idempotent read that is asked again while its answer is outstanding.
 *
 * A request the runtime host never answers holds its caller for the whole RPC
 * deadline (10 s). Cutting it short instead would fail every read a slow host
 * or a busy event loop answers late, so the first request stays open and a
 * second one starts beside it: whichever answers first is the answer. A read
 * that fails with no other outstanding fails at once; retrying a refusal is
 * the caller's decision.
 */
export function hedgedRead<T>(read: () => Promise<T>, options: { afterMs: number; attempts?: number }): Promise<T> {
  const attempts = options.attempts ?? 3;
  return new Promise<T>((resolve, reject) => {
    let started = 0;
    let outstanding = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const start = () => {
      started += 1;
      outstanding += 1;
      if (started < attempts) timer = setTimeout(start, options.afterMs);
      Promise.resolve().then(read).then(
        value => { outstanding -= 1; finish(() => resolve(value)); },
        error => { outstanding -= 1; if (outstanding === 0) finish(() => reject(error)); },
      );
    };
    start();
  });
}
