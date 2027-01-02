/** Match the account store's read budget, including response decoding. */
const ACCOUNT_READ_MS = 10_000;

/** One reader per mounted catalog or project. A burst of refreshes queues one
 * more read. Release the slot on timeout even if fetch ignores cancellation. */
export function startLaunchRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  apply: (answer: T | undefined) => void,
) {
  let active: AbortController | undefined;
  let queued = false;
  let timer: ReturnType<typeof setTimeout>;

  function refresh() {
    if (active) {
      queued = true;
      return;
    }
    const request = new AbortController();
    active = request;
    function finish(answer?: T) {
      if (active !== request) return;
      clearTimeout(timer);
      active = undefined;
      apply(answer);
      if (queued) {
        queued = false;
        refresh();
      }
    }
    timer = setTimeout(() => {
      request.abort();
      finish();
    }, ACCOUNT_READ_MS);
    void load(request.signal).then(finish, () => finish());
  }

  refresh();
  return {
    refresh,
    stop() {
      clearTimeout(timer);
      active?.abort();
      active = undefined;
    },
  };
}
