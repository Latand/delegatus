/** The boot shell and the dashboard share one identity request. No transcript
 * or seat is published here. The first poll still validates the answer and
 * the entry route checks access when the conversation is opened. */
export const IDENTITY_HEAD_START_MS = 1_800;
export const projectHasIdentity = (project: string) => /^(repo|dir)-[a-f0-9]{32}$/.test(project);

async function ask(project: string, signal: AbortSignal) {
  const response = await fetch(`/api/orchestrator/seat?${new URLSearchParams({ project, view: "identity" })}`, { signal, cache: "no-store" });
  return response.ok ? await response.json() as { state?: unknown } : null;
}

let opening: { project: string; controller: AbortController; answer: ReturnType<typeof ask> } | undefined;

let started = false;

export function resetOpeningSeatForTests() {
  opening?.controller.abort();
  opening = undefined;
  started = false;
}

export function startOpeningSeat(project: string): (() => void) | undefined {
  if (started) return;
  const controller = new AbortController();
  opening = { project, controller, answer: ask(project, controller.signal).catch(() => null) };
  const cancel = () => {
    clearTimeout(timer);
    if (opening?.controller === controller) opening = undefined;
    controller.abort();
  };
  const timer = setTimeout(cancel, IDENTITY_HEAD_START_MS);
  return cancel;
}

export async function readSeatIdentity(project: string, signal: AbortSignal) {
  started = true;
  const request = opening;
  opening = undefined;
  if (request?.project !== project) {
    request?.controller.abort();
    return ask(project, signal);
  }
  const stop = () => request.controller.abort();
  signal.addEventListener("abort", stop);
  try {
    const body = await request.answer;
    return request.controller.signal.aborted ? null : body;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
