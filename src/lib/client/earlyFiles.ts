import { FILES_AUTHORITY_HEADER } from "@/lib/filesAuthority";
import { BOARD_PROTOCOL_HEADER } from "@/lib/boardDelta";

/**
 * The board's first catalog read, started by the document instead of by the
 * application: the server prepares the answer while the scripts are still
 * downloading. It is the request the application would send, so the server
 * applies the same access check. The document does not know who reads, and the
 * cookie can move to another member before the application starts, so the
 * answer is handed out only to a confirmed reader the server's own stamp names.
 */
export const EARLY_FILES_URL = "/api/files?view=summary";
/** When this browser saved its board (epoch ms). A document with a saved board
    asks nothing early: it paints that board and its first read is conditional. */
export const FILES_SAVED_KEY = "llv_files_saved";
/** Same age limit as the saved board itself (filesSnapshotStore.ts). */
export const FILES_SAVED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long the early answer may stay silent: from the document's request to its
 * headers, and then between two pieces of its body. After that the page asks
 * the usual way. The slowest first byte measured was 4.4 s, so 8 s leaves a
 * healthy answer almost twice that; the time counts from the document's
 * request, so a request that never answers delays the usual one by less than
 * 8 s, once: about 5 s where the scripts take 3 s.
 * The first read also waits this long for the reader's confirmation.
 */
export const EARLY_FILES_SILENCE_MS = 8_000;
/** An answer nobody has begun to read by then is dropped, by the document too. */
export const EARLY_FILES_MAX_AGE_MS = 30_000;

type Received = { headers: Headers; pieces: Uint8Array<ArrayBuffer>[] };
export type EarlyFiles = {
  at: number;
  /** When the server last said something: the headers or a piece of the body. */
  seen: number;
  /** Ends the request, wherever it is. */
  stop: AbortController;
  /** The whole answer, or null when it was refused or failed. */
  body: Promise<Received | null>;
  /** The application has begun to wait for it. */
  used?: boolean;
  /** The server pushed a row since: the board asks once more after this answer. */
  outdated?: boolean;
};
type EarlyWindow = { __llvEarlyFiles?: EarlyFiles };

/* The document reads the body too: a browser stops taking a body nobody reads.
   `#c=` and `#f=` pin one conversation, which is another request. */
export const EARLY_FILES_BOOT_SCRIPT = `(function(){try{
if(location.pathname!=="/"||document.visibilityState==="hidden"||/[#&][cf]=/.test(location.hash)||Date.now()-localStorage.getItem(${JSON.stringify(FILES_SAVED_KEY)})<${FILES_SAVED_MAX_AGE_MS})return;
var s=new AbortController(),h={at:Date.now(),seen:Date.now(),stop:s};
h.body=fetch(${JSON.stringify(EARLY_FILES_URL)},{headers:{${JSON.stringify(BOARD_PROTOCOL_HEADER)}:"2"},signal:s.signal}).then(function(r){
h.seen=Date.now();if(r.status!==200||!r.body){s.abort();return null}
var d=r.body.getReader(),p=[];
return(function next(){return d.read().then(function(x){h.seen=Date.now();if(x.done)return{headers:r.headers,pieces:p};p.push(x.value);return next()})})()
}).catch(function(){return null});
window.__llvEarlyFiles=h;
setTimeout(function(){if(window.__llvEarlyFiles===h&&!h.used){delete window.__llvEarlyFiles;s.abort()}},${EARLY_FILES_MAX_AGE_MS});
}catch(e){}})();`;

const holder = (): EarlyWindow => window as unknown as EarlyWindow;

/** Give the early answer up: the next read asks the server. Called for every
    change made on this page, because the answer may have been built before it. */
export function dropEarlyFiles(): void {
  if (typeof window === "undefined") return;
  const held = holder().__llvEarlyFiles;
  delete holder().__llvEarlyFiles;
  held?.stop.abort();
}

/** The server pushed a row to this page, so the early answer may lack it. It
    still comes first, and the board asks again right behind it. */
export function outdateEarlyFiles(): void {
  const held = typeof window === "undefined" ? undefined : holder().__llvEarlyFiles;
  if (held) held.outdated = true;
}

/** The whole answer, or null once it failed or fell silent. */
async function receive(held: EarlyFiles): Promise<Received | null> {
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = new Promise<"silent">((resolve) => {
      timer = setTimeout(() => resolve("silent"), Math.max(0, held.seen + EARLY_FILES_SILENCE_MS - Date.now()));
    });
    // An answer that is already here wins, however long the scripts took.
    const received = await Promise.race([held.body, silent]);
    clearTimeout(timer);
    if (received !== "silent") return received;
    if (Date.now() - held.seen >= EARLY_FILES_SILENCE_MS) return null;
  }
}

/** Until one of the signals aborts, and no longer than the silence limit. */
function abortedOrSilent(signals: Array<AbortSignal | null | undefined>): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, EARLY_FILES_SILENCE_MS);
    for (const signal of signals) {
      if (signal?.aborted) return done();
      signal?.addEventListener("abort", done);
    }
  });
}

async function take(held: EarlyFiles, signal: AbortSignal | null | undefined, stamp: () => string | null, again: () => void): Promise<Response | null> {
  held.used = true;
  const received = await receive(held);
  /* Nobody is confirmed yet. The confirmation cancels this read, and the read
     that replaces it takes the answer. */
  if (received && stamp() === null) await abortedOrSilent([signal, held.stop.signal]);
  signal?.throwIfAborted();
  if (holder().__llvEarlyFiles !== held) return null;
  const reader = stamp();
  dropEarlyFiles();
  if (!received || reader === null || received.headers.get(FILES_AUTHORITY_HEADER) !== reader) return null;
  if (held.outdated) again();
  return new Response(new Blob(received.pieces), { status: 200, headers: received.headers });
}

/** The document's own answer for this read; null, now or later, when the read
    has to ask the server. `stamp` names the confirmed reader, null while nobody
    is confirmed. `again` is called when another read has to follow the answer. */
export function earlyFilesAnswer(input: string, init: RequestInit | undefined, stamp: () => string | null, again: () => void): Promise<Response | null> | null {
  if (typeof window === "undefined" || input !== EARLY_FILES_URL) return null;
  const held = holder().__llvEarlyFiles;
  if (!held) return null;
  /* A read that names a revision, a generation or a body it already holds wants
     a later answer, and what it brings is newer than this one. */
  const headers = [...new Headers(init?.headers)];
  const plain = headers.length === 1 && headers[0]![0] === BOARD_PROTOCOL_HEADER && headers[0]![1] === "2";
  if (!plain || (!held.used && Date.now() - held.at > EARLY_FILES_MAX_AGE_MS)) {
    dropEarlyFiles();
    return null;
  }
  return take(held, init?.signal, stamp, again);
}
