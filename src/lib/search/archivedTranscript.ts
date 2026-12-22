import fs from "node:fs";
import path from "node:path";

import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { performanceSpans } from "@/lib/performanceSpans";
import { scanRootEntries } from "@/lib/scanner/roots";
import { readArchivedTranscript, type ArchivedTranscript } from "./transcriptSearch";

/**
 * A conversation whose original file left disk, rebuilt from the search index
 * as records in its engine's own transcript shape, so the conversation view
 * parses and renders it exactly as it would the original: user and assistant
 * messages, in order, with their timestamps. Tool calls are not in the index
 * and do not appear.
 */
export interface ArchivedTranscriptSnapshot {
  data: Buffer;
  /** Changes whenever the indexed rows behind the snapshot change. */
  revision: string;
  archivedAtMs: number | null;
  /** Older messages were left out to keep the snapshot bounded. */
  truncated: boolean;
}

const ARCHIVE_ROOT_KEYS = new Set(["claude-projects", "codex-sessions"]);
const CACHE_ENTRIES = 4;
const CACHE_BYTES = 64 * 1024 * 1024;
/** How long a built snapshot answers polls before the index is asked again. */
const REVALIDATE_MS = 15_000;

const cache = new Map<string, { snapshot: ArchivedTranscriptSnapshot; checkedAt: number }>();

/** The Claude and Codex roots an archived original may have lived under,
    with Codex's own `archived_sessions` beside each sessions root. */
function archiveRoots(): string[] {
  const roots: string[] = [];
  for (const [key, root] of scanRootEntries()) {
    if (!ARCHIVE_ROOT_KEYS.has(key)) continue;
    roots.push(path.resolve(root));
    if (key === "codex-sessions") roots.push(path.join(path.dirname(path.resolve(root)), "archived_sessions"));
  }
  return roots;
}

/** Whether a path may be answered from the archive: a `.jsonl` transcript
    under a Claude or Codex root (lexically, because the original is gone and
    has no real path), outside every relay conversation directory, and no
    longer on disk. A live file is always read from disk. */
export function archivedTranscriptReadable(pathname: string): boolean {
  if (!pathname || !path.isAbsolute(pathname) || !pathname.endsWith(".jsonl")) return false;
  const resolved = path.resolve(pathname);
  if (resolved !== pathname || resolved.split(path.sep).some(isRelayConversationDir)) return false;
  if (!archiveRoots().some((root) => resolved.startsWith(root + path.sep))) return false;
  try {
    fs.lstatSync(resolved);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function isoTime(seconds: number | null): string | undefined {
  return seconds === null ? undefined : new Date(seconds * 1_000).toISOString();
}

/** One engine-shaped JSON line per indexed message: Codex event records,
    else Claude message records. */
export function archivedTranscriptLines(archived: Pick<ArchivedTranscript, "engine" | "messages">): string[] {
  return archived.messages.map((message, index) => {
    const timestamp = isoTime(message.timestamp);
    if (archived.engine === "codex") {
      return JSON.stringify({
        ...(timestamp ? { timestamp } : {}),
        type: "event_msg",
        payload: message.speaker === "user"
          ? { type: "user_message", message: message.body }
          : { type: "agent_message", message: message.body },
      });
    }
    return JSON.stringify({
      type: message.speaker,
      uuid: `archived-${index}`,
      ...(timestamp ? { timestamp } : {}),
      message: message.speaker === "user"
        ? { role: "user", content: message.body }
        : { role: "assistant", content: [{ type: "text", text: message.body }] },
    });
  });
}

function remember(pathname: string, snapshot: ArchivedTranscriptSnapshot, now: number): void {
  cache.delete(pathname);
  cache.set(pathname, { snapshot, checkedAt: now });
  let total = 0;
  for (const entry of cache.values()) total += entry.snapshot.data.length;
  for (const [key, entry] of cache) {
    if (cache.size <= CACHE_ENTRIES && total <= CACHE_BYTES) break;
    if (key === pathname) continue;
    cache.delete(key);
    total -= entry.snapshot.data.length;
  }
}

/**
 * The archived conversation at `pathname`, or null when the path is not an
 * archived Claude or Codex original the index holds. Built snapshots are kept
 * for a few polls (at most four, 64 MB together), then checked against the
 * index again.
 */
export function archivedTranscriptSnapshot(pathname: string, now = Date.now()): ArchivedTranscriptSnapshot | null {
  if (!archivedTranscriptReadable(pathname)) {
    cache.delete(pathname);
    return null;
  }
  const cached = cache.get(pathname);
  if (cached && now - cached.checkedAt < REVALIDATE_MS) return cached.snapshot;
  let archived: ReturnType<typeof readArchivedTranscript>;
  try {
    // One keyed read of the index, at most 32 MB of bodies; cached below.
    archived = performanceSpans.sync("transcript.archive-read", () => readArchivedTranscript(pathname));
  } catch {
    return cached?.snapshot ?? null;
  }
  if (!archived || !archived.messages.length || (archived.engine !== "claude" && archived.engine !== "codex")) {
    cache.delete(pathname);
    return null;
  }
  const revision = `archive:${archived.revision}:${archived.messages.length}`;
  if (cached?.snapshot.revision === revision) {
    remember(pathname, cached.snapshot, now);
    return cached.snapshot;
  }
  const kept = archived;
  const lines = performanceSpans.sync("transcript.archive-read", () => archivedTranscriptLines(kept));
  const snapshot: ArchivedTranscriptSnapshot = {
    data: Buffer.from(lines.length ? lines.join("\n") + "\n" : ""),
    revision,
    archivedAtMs: kept.archivedAtMs,
    truncated: kept.truncated,
  };
  remember(pathname, snapshot, now);
  return snapshot;
}

/** Test seam: forget built snapshots. */
export function clearArchivedTranscriptCacheForTests(): void {
  cache.clear();
}
