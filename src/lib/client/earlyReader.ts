import { EARLY_RECORD_BOOT_SCRIPT } from "./filesSnapshotStore";

/**
 * Who is reading, asked by the document itself.
 *
 * A board saved in the browser is drawn only for the reader the server names,
 * and that takes two answers: `/api/team` and `/api/team/workspaces`. The
 * application used to ask for the first once its scripts had started and
 * drawn, and for the second only after the first had answered. The boot
 * script in the page head sends both at once while the scripts download, and
 * the application's first read of each takes that answer.
 *
 * Nothing about who may see what is decided here. The answers go to the same
 * comparison as before (`restoreFilesSnapshot` in `src/hooks/useFiles.ts`).
 */
export const EARLY_READER_URLS = ["/api/team", "/api/team/workspaces"] as const;
/** An older answer no longer says who is reading: the application asks again.
    It counts from the document's request, so it also bounds how long a sign-out
    or a changed access can go unnoticed while the scripts load. */
export const EARLY_READER_MAX_AGE_MS = 10_000;
/** From the document's request. After it the application asks as well, and the
    first answer wins: a request that hangs costs at most this. */
export const EARLY_READER_PATIENCE_MS = 2_000;

export type EarlyReader = { at: number; stop: AbortController; answer: Promise<string | null> };
type EarlyWindow = { __llvEarlyReader?: Record<string, EarlyReader> };

/* The document reads the bodies too: a browser stops taking a body nobody reads. */
export const EARLY_READER_BOOT_SCRIPT = `(function(){try{
if(location.pathname!=="/"||document.visibilityState==="hidden")return;
var q=window.__llvEarlyReader={};
${JSON.stringify(EARLY_READER_URLS)}.forEach(function(u){var c=new AbortController();
q[u]={at:Date.now(),stop:c,answer:fetch(u,{cache:"no-store",signal:c.signal}).then(function(r){return r.status===200?r.text():null}).catch(function(){return null})}});
${EARLY_RECORD_BOOT_SCRIPT}
}catch(e){}})();`;

const holder = (): EarlyWindow | null => (typeof window === "undefined" ? null : window as unknown as EarlyWindow);

/** Whether the document asked `url` and nobody has taken the answer yet. */
export const readerAsked = (url: string): boolean => Boolean(holder()?.__llvEarlyReader?.[url]);

/**
 * One of the two answers: the document's if it is there and usable, otherwise
 * `ask`, the application's own request. Only a 200 is ever used, so a refusal
 * reaches the application from its own request, as it always did.
 */
export function readerAnswer(url: string, ask: () => Promise<Response>): Promise<Response> {
  const held = holder()?.__llvEarlyReader?.[url];
  if (!held) return ask();
  delete holder()!.__llvEarlyReader![url];
  const age = Date.now() - held.at;
  if (age > EARLY_READER_MAX_AGE_MS) {
    held.stop.abort();
    return ask();
  }
  let asked: Promise<Response> | undefined;
  const usual = () => (asked ??= ask());
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    held.answer.then((text) => (text === null ? usual() : new Response(text))),
    new Promise<Response>((resolve, reject) => {
      timer = setTimeout(() => usual().then(resolve, reject), Math.max(0, EARLY_READER_PATIENCE_MS - age));
    }),
  ]).finally(() => {
    clearTimeout(timer);
    held.stop.abort();
  });
}
