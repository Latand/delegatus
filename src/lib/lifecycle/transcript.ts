import { readBackgroundTaskLedger, pendingBackgroundTasks } from "@/lib/pipelines/backgroundTasks";
import fs from "node:fs";
import path from "node:path";

import { turnStateFromRecords } from "@/lib/accounts/migration/turnState";
import { readStableTailRecords, type StableTailRead } from "@/lib/scanner/activity";
import { openClaudeApiRequest } from "@/lib/runtime/claudeApiRequest";
import { globalCache } from "@/lib/scanner/caches";
import { describe } from "@/lib/scanner/describe";
import { scanRootEntries } from "@/lib/scanner/roots";
import type { Engine, RootKey } from "@/lib/types";

import { activityFactsFromRecords } from "./agentActivityEvidence";
import { codexModeOf, findCodexTurn } from "@/lib/scanner/codexTurnMode";
import type { AgentActivityFacts } from "./agentActivity";
import type { LifecycleTurnState } from "./vocabulary";

const PROVIDER_PROGRESS_CACHE_CAP = 4_096;
const providerProgressCache = globalCache<number>("liveness-provider-progress-v1");

/**
 * The two transcript reads a liveness poll actually needs, each done once and
 * without a scan.
 *
 * A scheduled sweep is the whole point of #645, so the cost of one call has to
 * be the cost of the conversations it was asked about. The inventory scan pays
 * for root discovery, the process table, the tmux pane map and a tail read per
 * transcript before liveness reads the tail again — work a caller naming one
 * conversation has no use for.
 */

export interface LivenessTranscriptEvidence {
  activityFacts?: AgentActivityFacts;
  turn: LifecycleTurnState;
  /** The same native tail and identity, retained for current-writer reconciliation. */
  nativeTail?: StableTailRead;
  identity?: string;
  claudeApiRequest?: ReturnType<typeof openClaudeApiRequest>;
  /**
   * Epoch milliseconds of the NEWEST durable record in the tail — tool calls,
   * tool results and every other row included, not just assistant prose.
   *
   * This is the whole liveness question. An agent grinding through a long tool
   * stretch writes records continuously while its last prose message ages; read
   * the prose timestamp instead and a perfectly live agent crosses the stall
   * threshold and is reported dead. Null when no record in the tail carries a
   * timestamp; that row is unverified and carries no silence number.
   */
  lastRecordTs: number | null;
  /** Newest evidence that the provider itself produced progress. Tool calls and
      results deliberately do not qualify: they can occur while a provider
      wait remains in force. */
  providerProgressAt?: number | null;
}

/** One transcript, described without a discovery sweep. */
export interface LivenessTranscript {
  path: string;
  project: string;
  title: string;
  engine: Engine;
  mtimeMs: number;
  /** File size, for the caller's read budget. A tail read is clamped well below
      it — a multi-gigabyte transcript costs the same bounded tail as any other
      — but the budget is charged before the read, so it needs the number. */
  sizeBytes?: number;
  /** The scan's own conversation attribution. Null for a targeted lookup, which
      resolves the owner from the registry snapshot it already holds. */
  conversationId: string | null;
  /** Scanner activity projection. Present only for entries that came out of an
      inventory scan; a targeted lookup never pays for one. */
  activity: string | null;
  activityReason: string | null;
}

/** Newest parseable record timestamp in a tail. Records are appended in order,
    but a resumed or repaired transcript can interleave, so this takes the
    maximum rather than trusting the last row. */
export function newestRecordTimestamp(records: Record<string, unknown>[]): number | null {
  let newest: number | null = null;
  for (const record of records) {
    const raw = record.timestamp;
    if (typeof raw !== "string") continue;
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) continue;
    if (newest === null || parsed > newest) newest = parsed;
  }
  return newest;
}

function timestampMs(record: Record<string, unknown>): number | null {
  const timestamp = record.timestamp;
  const value = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

function isProviderProgress(record: Record<string, unknown>, engine: "claude" | "codex"): boolean {
  if (engine === "codex") {
    const payload = record.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const type = (payload as { type?: unknown }).type;
    return type === "agent_message" || type === "reasoning";
  }
  if (record.type !== "assistant" || record.isApiErrorMessage === true) return false;
  const message = record.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  if ((message as { model?: unknown }).model === "<synthetic>") return false;
  const content = (message as { content?: unknown }).content;
  return !Array.isArray(content) || !content.some((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "tool_use");
}

function newestProviderProgressTimestamp(records: Record<string, unknown>[], engine: "claude" | "codex"): number | null {
  let newest: number | null = null;
  for (const record of records) {
    if (!isProviderProgress(record, engine)) continue;
    const timestamp = timestampMs(record);
    if (timestamp !== null && (newest === null || timestamp > newest)) newest = timestamp;
  }
  return newest;
}

/** A tail can roll past the provider record while a tool stretch continues.
 * Keep only the greatest observed provider timestamp per active transcript;
 * this is a bounded projection cache, never a provider or account status
 * store. A later rejection still wins because liveness compares its own
 * `throttleAt` against this watermark. */
function rememberProviderProgress(transcriptPath: string, observed: number | null): number | null {
  const cached = providerProgressCache.get(transcriptPath) ?? null;
  const watermark = observed === null ? cached : Math.max(cached ?? Number.NEGATIVE_INFINITY, observed);
  if (watermark === null || !Number.isFinite(watermark)) return null;
  providerProgressCache.delete(transcriptPath);
  while (providerProgressCache.size >= PROVIDER_PROGRESS_CACHE_CAP) {
    const oldest = providerProgressCache.keys().next().value;
    if (oldest === undefined) break;
    providerProgressCache.delete(oldest);
  }
  providerProgressCache.set(transcriptPath, watermark);
  return watermark;
}

/**
 * Turn state and record freshness from a single identity-verified tail read.
 * The durable evidence path used to answer these with two separate reads of the
 * same bytes; they come from one now.
 */
export async function readLivenessTranscriptEvidence(
  engine: "claude" | "codex",
  transcriptPath: string,
  options: { strict?: boolean } = {},
): Promise<LivenessTranscriptEvidence | null> {
  const identity = await transcriptFileIdentity(transcriptPath);
  const read = await readStableTailRecords(transcriptPath, undefined, { strict: options.strict });
  if (read.integrity !== "complete" || identity === null || identity !== await transcriptFileIdentity(transcriptPath)) return null;
  const turn = turnStateFromRecords(read.records, engine);
  const activityFacts = activityFactsFromRecords(read.records);
  if (engine === "codex" && codexModeOf(await findCodexTurn(transcriptPath, read.records, read.prefixTruncated === true)) === "persistent") activityFacts.persistent = true;
  // A native terminal record proves completion without its opening prompt only
  // when the retained blocks also show no outstanding tool call. Claude can
  // split one API message into several records that share `message.id`; a text
  // block may carry end_turn while an earlier block's tool_use is unanswered.
  activityFacts.turnBoundaryVerified = activityFacts.openCall === null
    && (turn.state === "terminal" || !read.prefixTruncated || activityFacts.turnBoundaryFound === true);
  if (engine === "claude") {
    const ledger = await readBackgroundTaskLedger(transcriptPath, { maxBytes: 768 * 1024 });
    activityFacts.backgroundVerified = ledger !== null;
    if (ledger) activityFacts.background = pendingBackgroundTasks(ledger, Date.now()).filter(task => task.kind !== "wakeup").map(task => ({ id: task.id, description: activityFacts.background?.find(entry => entry.id === task.id)?.description ?? null }));
    if (identity !== await transcriptFileIdentity(transcriptPath)) return null;
  }
  return {
    nativeTail: read, identity,
    ...(engine === "claude" ? { claudeApiRequest: openClaudeApiRequest(read) } : {}),
    activityFacts,
    turn: turn.state === "terminal" ? "idle" : turn.state === "busy" ? "busy" : "unknown",
    lastRecordTs: newestRecordTimestamp(read.records),
    providerProgressAt: rememberProviderProgress(transcriptPath, newestProviderProgressTimestamp(read.records, engine)),
  };
}

/**
 * What a transcript file is right now. A tail read kept from an earlier call is
 * evidence only while this still names the file it was read from; a catalog row
 * cannot answer that, because it is as old as its generation. Null for a path
 * that is not a readable file.
 */
export async function transcriptFileIdentity(transcriptPath: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(transcriptPath, { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` : null;
  } catch {
    return null;
  }
}

/** The scanner root a transcript belongs to, by path prefix alone — no walk. */
function rootForPath(transcriptPath: string, roots = scanRootEntries()): [RootKey, string] | null {
  let best: [RootKey, string] | null = null;
  for (const [rootName, root] of roots) {
    if (transcriptPath !== root && !transcriptPath.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) continue;
    /* Account homes can nest; the longest matching root is the owning one. */
    if (!best || root.length > best[1].length) best = [rootName, root];
  }
  return best;
}

/**
 * Describes one transcript straight from its path: a stat and the same
 * project/title/engine derivation the scan uses, with no root walk, no process
 * table and no tmux subprocess. Returns null for a path outside every scanner
 * root or one that is not a readable file. `strict` throws a stat failure
 * other than a missing file, as the strict tail read does.
 */
export async function describeTranscriptPath(transcriptPath: string, options: {
  strict?: boolean;
  readOnly?: boolean;
  /** A read-only caller supplies its already verified roots; root discovery
      also performs account recovery and must never run in that caller. */
  roots?: [RootKey, string][];
} = {}): Promise<LivenessTranscript | null> {
  if (options.readOnly && !options.roots) throw new Error("Read-only description requires explicit roots");
  const rootEntry = rootForPath(transcriptPath, options.roots);
  if (!rootEntry) return null;
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(transcriptPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options.strict && code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return null;
  }
  if (!stat.isFile()) return null;
  const description = describe(rootEntry[0], rootEntry[1], transcriptPath, stat, undefined, undefined, { readOnly: options.readOnly });
  return {
    path: transcriptPath,
    project: description.project,
    title: description.title,
    engine: description.engine,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    conversationId: null,
    activity: null,
    activityReason: null,
  };
}
