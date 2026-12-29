import fs from "node:fs";

/** What `state.sqlite` and its write-ahead log looked like when last checked. */
export type StateStamp = { stamp: string; identity: string } | null;

/** One check answers every question of the synchronous code that asked first,
 * and never for longer than this. */
export const STATE_STAMP_REUSE_MS = 50;
const MAX_STAMPS = 8;

/* Shared by every compiled copy of this module: a commit made through one copy
   has to retire the stamp another copy holds. */
const KEY = Symbol.for("delegatus.stateStamps");
type Shared = { stamps: Map<string, { value: StateStamp; until: number }>; resetArmed: boolean };
const shared = (globalThis as { [KEY]?: Shared })[KEY] ??= { stamps: new Map(), resetArmed: false };

/** This process committed to a state database: look at the files again. */
export function forgetStateStamps(): void { shared.stamps.clear(); }

function readStamp(database: string): StateStamp {
  const main = fs.statSync(database, { bigint: true, throwIfNoEntry: false });
  if (!main) return null;
  const wal = fs.statSync(`${database}-wal`, { bigint: true, throwIfNoEntry: false });
  return {
    stamp: `${main.dev}:${main.ino}:${main.mtimeNs}:${main.ctimeNs}:${main.size}|${wal
      ? `${wal.dev}:${wal.ino}:${wal.mtimeNs}:${wal.ctimeNs}:${wal.size}` : "missing"}`,
    identity: `${main.dev}:${main.ino}:${main.birthtimeNs}`,
  };
}

/** Physical identity of a state database, for caches of its small collections.
 * One request asks for it once per row, so the answer is kept until the running
 * code first awaits or returns. No message can reach this process before that,
 * so nothing it has been told can be newer than the answer. A commit of this
 * process drops it at once. A caller that checks for a change made while it reads
 * needs its own two checks and must not use this. */
export function coalescedStateStamp(database: string, options?: { refresh: boolean }): StateStamp {
  if (options?.refresh) shared.stamps.delete(database);
  const now = performance.now();
  const held = shared.stamps.get(database);
  if (held && now < held.until) return held.value;
  const value = readStamp(database);
  // Nothing to coalesce before the database exists; its creation is seen at once.
  if (value === null) return null;
  if (shared.stamps.size >= MAX_STAMPS) shared.stamps.clear();
  shared.stamps.set(database, { value, until: now + STATE_STAMP_REUSE_MS });
  if (!shared.resetArmed) {
    shared.resetArmed = true;
    queueMicrotask(() => { shared.resetArmed = false; shared.stamps.clear(); });
  }
  return value;
}
