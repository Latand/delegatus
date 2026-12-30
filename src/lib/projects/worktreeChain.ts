import fs from "node:fs";
import path from "node:path";

/** Follow the recorded edges without rewriting them. A checkout can have
 * several children, and the original edge is also the evidence checked by
 * recovery and rollback. A reused path with a real repository stops replay. */
export function outerWorktreeRoot(
  root: string,
  parent: (checkout: string) => string | undefined,
): string | null {
  const seen = new Set<string>();
  for (let current = root; ; ) {
    const next = parent(current);
    if (!next) return current;
    if (seen.has(current)) return null;
    seen.add(current);
    try {
      if (fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })?.isDirectory()) return current;
    } catch { return null; }
    current = next;
  }
}
