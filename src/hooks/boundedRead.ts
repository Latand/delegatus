/** How long a task read may stay unanswered before its surface says so and
    offers Retry. A request the server never answers otherwise leaves a list
    waiting with nothing to press. */
export const TASK_READ_TIMEOUT_MS = 20_000;

/** Run one read under a deadline. A read that outlives it is aborted and
    rejected; an answer that still arrives later is ignored. */
export async function boundedRead<T>(read: (signal: AbortSignal) => Promise<T>, ms = TASK_READ_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException("task read deadline elapsed", "TimeoutError"));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([read(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
