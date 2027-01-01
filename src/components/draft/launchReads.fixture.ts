/** Advance the launch recheck clock independently of React's render queue.
 * Hold each response (even after abort) so a late answer reaches the reader. */
export function launchReadClock() {
  const { setInterval, clearInterval } = window;
  const serve = globalThis.fetch;
  const timers = new Map<number, () => void>();
  const pending: { due: number; release: () => void }[] = [];
  let now = 0;
  let delay = 0;
  let id = 0;
  window.setInterval = ((fn: () => void, ms: number) => {
    if (ms !== 4000) return setInterval.call(window, fn, ms);
    timers.set(--id, fn);
    return id;
  }) as typeof window.setInterval;
  window.clearInterval = (handle) => {
    if (typeof handle === "number" && timers.delete(handle)) return;
    Reflect.apply(clearInterval, window, [handle]);
  };
  globalThis.fetch = (async (input, init) => {
    const response = serve(input, init);
    if (delay && (String(input) === "/api/accounts" || String(input).startsWith("/api/account-project-bindings?"))) {
      await new Promise<void>(release => pending.push({ due: now + delay, release }));
    }
    return response;
  }) as typeof fetch;
  return {
    timers,
    pending,
    slow() { delay = 5000; },
    advance(ms: number) {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + 4000 - now % 4000);
        if (now % 4000 === 0) for (const tick of timers.values()) tick();
        while (pending.length && pending[0]!.due <= now) pending.shift()!.release();
      }
    },
    restore() {
      globalThis.fetch = serve;
      window.setInterval = setInterval;
      window.clearInterval = clearInterval;
      for (const read of pending) read.release();
    },
  };
}
