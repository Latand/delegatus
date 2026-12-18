import fs from "node:fs";
import { cacheCounter } from "../cacheTelemetry";

export interface CachedJsonFile<T> {
  read(file: string): T;
  invalidate(): void;
}

/** Includes in-place edits, replacements, and restores of an old mtime. */
const revisions = new Map<string, { stat: fs.BigIntStats; token: string }>();
export function fileRevision(file: string): string | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) { revisions.delete(file); return null; }
  const held = revisions.get(file);
  if (held && held.stat.dev === stat.dev && held.stat.ino === stat.ino && held.stat.size === stat.size
    && held.stat.mtimeNs === stat.mtimeNs && held.stat.ctimeNs === stat.ctimeNs) return held.token;
  const token = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  revisions.delete(file);
  if (revisions.size >= 128) revisions.delete(revisions.keys().next().value!);
  revisions.set(file, { stat, token });
  return token;
}

export function fileToken(file: string, strict = false): string | null {
  try {
    const revision = fileRevision(file);
    return revision === null ? null : `${file}\0${revision}`;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** One snapshot per owner. A path switch, invalidation or unstable observation
 * evicts it. The bound decoder owns defaults/errors, including unavailable
 * input (null); this cache never removes or repairs the source file. */
export function cachedJsonFile<T>(decode: (raw: string | null) => T, owner = "state/cachedJsonFile", strict = false): CachedJsonFile<T> {
  let memo: { token: string; value: T } | null = null;
  const result: CachedJsonFile<T> = {
    read(file) {
      const before = fileToken(file, strict);
      if (before !== null && memo?.token === before) return memo.value;
      memo = null;
      counter.set(0, 0);
      if (before === null) return decode(null);
      let raw: string;
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch (error) {
        if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return decode(null);
      }
      const value = decode(raw);
      if (fileToken(file, strict) === before) { memo = { token: before, value }; counter.set(1, raw.length * 2); }
      return value;
    },
    invalidate() { memo = null; counter.set(0, 0); },
  };
  const counter = cacheCounter(result, "snapshot", owner, "source-utf16");
  return result;
}
