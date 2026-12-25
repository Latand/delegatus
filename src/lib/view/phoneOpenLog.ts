import fs from "node:fs/promises";
import path from "node:path";

import type { PhoneOpenReport } from "./phoneOpen";

export interface PhoneOpenRow {
  /** Epoch milliseconds, the server's clock. */
  at: number;
  owner: boolean;
  saved: boolean;
  ms: number;
  hidden: boolean;
}

export const PHONE_OPENS_FILE = "phone-opens.jsonl";
/** The file keeps the newest rows only: about 40 KB when full. */
export const PHONE_OPENS_KEPT = 500;
/** At most this many rows are written per window, whoever sends them. */
export const PHONE_OPEN_LIMIT = 30;
export const PHONE_OPEN_WINDOW_MS = 60_000;

/** One writer per process; the replaced file is always whole and never longer
    than `PHONE_OPENS_KEPT` rows, across restarts too. */
export function createPhoneOpenLog(file: () => string, now: () => number = Date.now) {
  let windowStart = 0;
  let written = 0;
  let writing: Promise<unknown> = Promise.resolve();
  const append = async (row: PhoneOpenRow): Promise<void> => {
    const target = file();
    const held = await fs.readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const rows = [...held.split("\n").filter(Boolean), JSON.stringify(row)].slice(-PHONE_OPENS_KEPT);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const next = `${target}.${process.pid}.tmp`;
    await fs.writeFile(next, `${rows.join("\n")}\n`, { mode: 0o600 });
    await fs.rename(next, target);
  };
  return {
    /** Whether the row was written (false: over the window's limit). */
    async record(report: PhoneOpenReport, owner: boolean): Promise<boolean> {
      const at = now();
      if (at - windowStart >= PHONE_OPEN_WINDOW_MS) { windowStart = at; written = 0; }
      if (written >= PHONE_OPEN_LIMIT) return false;
      written += 1;
      const mine = writing.then(() => append({ at, owner, saved: report.saved, ms: report.ms, hidden: report.hidden }));
      writing = mine.catch(() => undefined);
      await mine;
      return true;
    },
  };
}
