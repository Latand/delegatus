/*
 * A part of the page that is downloaded when it is first needed: a dialog, the
 * voice companion, the conversation view. The page's first download holds only
 * what the board draws (`firstLoad.test.ts` names the parts that stay out).
 *
 * A failed download is not final: `load()` asks for the file again.
 */

export interface PartFailure { cause: unknown; retry: () => void }
export type PartState<T> =
  | { ready: true; value: T; failure: null }
  | { ready: false; failure: PartFailure | null };

export interface Part<T> {
  /** Brings the part in, or joins the download already running. */
  load: () => Promise<T>;
  state: () => PartState<T>;
  subscribe: (listener: () => void) => () => void;
}

const WAITING = { ready: false, failure: null } as const;

export function createPart<T>(fetchPart: () => Promise<T>): Part<T> {
  let state: PartState<T> = WAITING;
  let running: Promise<T> | null = null;
  const listeners = new Set<() => void>();
  const become = (next: PartState<T>) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const load = (): Promise<T> => {
    if (state.ready) return Promise.resolve(state.value);
    if (running) return running;
    if (state.failure) become(WAITING);
    running = fetchPart().then(
      (value) => { become({ ready: true, value, failure: null }); return value; },
      (cause: unknown) => {
        running = null;
        become({ ready: false, failure: { cause, retry: () => { void load().catch(() => {}); } } });
        throw cause;
      },
    );
    return running;
  };
  return {
    load,
    state: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** One of the things a shared part brings: it waits, fails and arrives with the whole. */
export function pick<T, V>(whole: Part<T>, choose: (value: T) => V): Part<V> {
  let seen: PartState<T> | null = null;
  let own: PartState<V> = WAITING;
  return {
    load: () => whole.load().then(choose),
    subscribe: whole.subscribe,
    state: () => {
      const state = whole.state();
      /* The same state gives the same object: a subscriber compares by identity. */
      if (state !== seen) {
        seen = state;
        own = state.ready ? { ready: true, value: choose(state.value), failure: null } : state;
      }
      return own;
    },
  };
}

/* Set by the test preload, so a suite that opens a dialog finds it there, as it
   did when every dialog was in the first download. */
let eager: Set<Part<unknown>> | null = null;

/** `createPart` for the app's own parts, declared once at the top of a module. */
export function part<T>(fetchPart: () => Promise<T>): Part<T> {
  const created = createPart(fetchPart);
  eager?.add(created as Part<unknown>);
  return created;
}

export function loadPartsEagerlyForTests(): () => Promise<void> {
  const waiting = eager ??= new Set();
  return async () => {
    /* A part can declare parts of its own. */
    while (waiting.size) {
      const batch = [...waiting];
      waiting.clear();
      await Promise.all(batch.map((entry) => entry.load()));
    }
  };
}

/**
 * Whether the file behind a failed `import()` is gone from the server for good:
 * it answers and has no such file, as after an update of Delegatus under an
 * open tab. Trying again cannot help then; a reload does.
 */
export async function fileGone(cause: unknown): Promise<boolean> {
  /* The bundler's ChunkLoadError names the file it asked for. */
  const url = (cause as { request?: unknown } | null)?.request;
  if (typeof url !== "string") return false;
  try {
    return (await fetch(url, { method: "HEAD", cache: "no-store" })).status === 404;
  } catch {
    return false;
  }
}
