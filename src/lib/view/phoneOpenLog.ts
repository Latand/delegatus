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

/** One writer per process; the replaced file is always whole and never longer
    than `PHONE_OPENS_KEPT` rows, across restarts too. Rows that arrive while
    the file is being written wait for one write together, so a burst loses
    none and costs a few writes. */
export function createPhoneOpenLog(file: () => string, now: () => number = Date.now) {
  let waiting: PhoneOpenRow[] = [];
  let next: Promise<void> | null = null;
  let writing: Promise<void> = Promise.resolve();
  const append = async (added: PhoneOpenRow[]): Promise<void> => {
    const target = file();
    const held = await fs.readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const rows = [...held.split("\n").filter(Boolean), ...added.map((row) => JSON.stringify(row))].slice(-PHONE_OPENS_KEPT);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const replacement = `${target}.${process.pid}.tmp`;
    await fs.writeFile(replacement, `${rows.join("\n")}\n`, { mode: 0o600 });
    await fs.rename(replacement, target);
  };
  return {
    /** Settles once the row is in the file; rejects when it could not be written. */
    record(report: PhoneOpenReport, owner: boolean): Promise<void> {
      waiting = [...waiting.slice(1 - PHONE_OPENS_KEPT), { at: now(), owner, saved: report.saved, ms: report.ms, hidden: report.hidden }];
      next ??= writing.then(() => {
        const added = waiting;
        waiting = [];
        next = null;
        const written = append(added);
        writing = written.catch(() => undefined);
        return written;
      });
      return next;
    },
  };
}
