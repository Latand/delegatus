import fs from "node:fs";

/** Kept independent of the Viewer so a backup can be inspected offline. */
export const ROLLOUT_FILE = "role-memory-rollout.json";
export type MemoryRollout = { source: "configured" | "missing" | "invalid" | "unreadable"; blockTemporary: boolean; legacySelection: boolean };
const conservative = { blockTemporary: true, legacySelection: true };

export function readMemoryRollout(file: string): MemoryRollout {
  let fd: number | undefined;
  try {
    // A bounded read on every admission observes atomic replacements even
    // when the old and new files have identical sizes and mtimes.
    if (!fs.lstatSync(file).isFile()) return { ...conservative, source: "invalid" };
    fd = fs.openSync(file, "r");
    const data = Buffer.alloc(2049);
    const n = fs.readSync(fd, data, 0, data.length, 0);
    if (n < data.length) {
      const value = JSON.parse(data.toString("utf8", 0, n));
      if (value?.version === 1 && typeof value.blockTemporary === "boolean" && typeof value.legacySelection === "boolean"
        && Object.keys(value).length === 3) {
        return { source: "configured", blockTemporary: value.blockTemporary, legacySelection: value.legacySelection };
      }
    }
    return { ...conservative, source: "invalid" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { source: "missing", blockTemporary: true, legacySelection: false };
    return { ...conservative, source: error instanceof SyntaxError ? "invalid" : "unreadable" };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
