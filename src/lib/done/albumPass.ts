import { createHash } from "node:crypto";

/** One projection owns both its limits. A prepared inline image is read
 * from the indexed line without starting a second page search. */
export const DONE_FRAME_LIMIT = 4;
export function albumPass(cursors: Record<string, number> = {}) {
  const prepared = new Set<string>();
  let used = 0;
  return {
    prepared,
    get used() { return used; },
    take() {
      if (used >= DONE_FRAME_LIMIT) return false;
      used++;
      return true;
    },
    // An owner or a task order change starts a fresh search. Retain only
    // completed misses before the next unexamined task.
    cursor(parts: unknown[]) {
      const key = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      return {
        get next() { return cursors[key] ?? 0; },
        set next(value: number) {
          delete cursors[key];
          if (value > 0) cursors[key] = value;
        },
      };
    },
  };
}

export type AlbumPass = ReturnType<typeof albumPass>;
