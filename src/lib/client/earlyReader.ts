import { EARLY_RECORD_BOOT_SCRIPT } from "./filesSnapshotStore";

/**
 * Who is reading, asked by the document itself.
 *
 * The boot script in the page head asks `/api/team` and reads the saved board
 * from the browser's disk while the scripts download. Its answer is as old as
 * that download: someone can have signed out or lost a project since. So it
 * never lets a saved board onto the screen by itself. The application asks
 * `/api/team/workspaces` the moment its modules load, and only that answer
 * names the reader a saved board is compared with
 * (`browserCreationAuthority` in `src/hooks/useFiles.ts`). The document's
 * answer stands in for the application's own `/api/team` when both name the
 * same reader (`src/components/team/teamClient.ts`), which saves the wait for
 * a second answer after the first one.
 */
export const EARLY_READER_URL = "/api/team";
/** An older answer is asked for again, whenever it arrived. */
export const EARLY_READER_MAX_AGE_MS = 10_000;
/** From the document's request. After it the application asks as well, and the
    first usable answer wins: a request that hangs costs at most this. */
export const EARLY_READER_PATIENCE_MS = 2_000;

export type EarlyReader = {
  /** Epoch ms of the document's request. */
  at: number;
  stop: AbortController;
  /** The body of a 200, or null for every other outcome. */
  answer: Promise<string | null>;
};
type EarlyWindow = { __llvEarlyReader?: EarlyReader };

/* The document reads the body too: a browser stops taking a body nobody reads. */
export const EARLY_READER_BOOT_SCRIPT = `(function(){try{
if(location.pathname!=="/"||document.visibilityState==="hidden")return;
var c=new AbortController();
window.__llvEarlyReader={at:Date.now(),stop:c,answer:fetch(${JSON.stringify(EARLY_READER_URL)},{cache:"no-store",signal:c.signal}).then(function(r){return r.status===200?r.text():null}).catch(function(){return null})};
${EARLY_RECORD_BOOT_SCRIPT}
}catch(e){}})();`;

/** The document's question, handed out once. */
export function takeEarlyReader(): EarlyReader | null {
  if (typeof window === "undefined") return null;
  const holder = window as unknown as EarlyWindow;
  const held = holder.__llvEarlyReader ?? null;
  delete holder.__llvEarlyReader;
  return held;
}
