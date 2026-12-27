import fs from "node:fs";

/** What a Codex rollout's first record says about its thread. */
export interface CodexSessionMeta {
  id: string;
  forkedFromId: string | null;
  /** `paginated`: this file holds its own turns only, and the parent's stay in the parent's file. */
  historyMode: string | null;
}

const CODEX_META_SCAN_BYTES = 256 * 1024;

export function readCodexSessionMeta(pathname: string): CodexSessionMeta | null {
  let descriptor: number | null = null;
  try {
    const listed = fs.lstatSync(pathname);
    if (!listed.isFile() || listed.isSymbolicLink()) return null;
    descriptor = fs.openSync(pathname, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(Math.min(CODEX_META_SCAN_BYTES, Math.max(1, listed.size)));
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytes).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as { type?: unknown; payload?: unknown };
        if (record.type !== "session_meta" || !record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) continue;
        const payload = record.payload as { id?: unknown; forked_from_id?: unknown; history_mode?: unknown };
        if (typeof payload.id !== "string" || !payload.id) return null;
        if (payload.forked_from_id !== undefined && payload.forked_from_id !== null
          && (typeof payload.forked_from_id !== "string" || !payload.forked_from_id)) return null;
        return {
          id: payload.id,
          forkedFromId: typeof payload.forked_from_id === "string" && payload.forked_from_id ? payload.forked_from_id : null,
          historyMode: typeof payload.history_mode === "string" ? payload.history_mode : null,
        };
      } catch { /* continue through bounded metadata rows */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}
