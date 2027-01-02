import { MeasuredCache } from "@/lib/cacheTelemetry";
import fs from "node:fs";

import { nativeCompaction } from "../session/compaction";
import { claudeCapacityHints, type ContextCapacityHints } from "../scanner/contextCapacity";

import { ROTATION_THRESHOLD_FRACTION, type ContextWindowPolicy } from "./contextPolicy";

/* get_orchestrator's reporting core (two-axis contract).
 *
 * Everything here is a READ and a RECOMMENDATION. Context pressure produces a
 * recommendation with reasons. The seat tick independently reads the same
 * context under an explicit per-project auto-rotation setting. Numbers that
 * are inferred rather than measured are labelled estimates, with the basis
 * spelled out, so an operator never mistakes a bytes-derived guess for a provider-reported token count.
 *
 * Pure over gathered facts; the transcript-reading helpers are the only I/O and
 * are separately injectable.
 */

/** Bounded reads and total search depth for provider-reported usage records.
    A row longer than USAGE_SCAN_OVERSIZED_ROW_BYTES is a pasted attachment
    (one user message with 13 base64 images was a single 4.4 MB row): it is
    stepped over without being buffered or counted against the search depth,
    so the usage record just before it is still found. Stepping over costs
    reads, and those are capped separately. */
const USAGE_SCAN_CHUNK_BYTES = 256 * 1024;
const USAGE_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const USAGE_SCAN_OVERSIZED_ROW_BYTES = 1024 * 1024;
const USAGE_SCAN_MAX_READ_BYTES = 64 * 1024 * 1024;

/** A run of base64 characters at least this long is an encoded image or
    document, not text the model reads as text. */
const ATTACHMENT_RUN_BYTES = 4 * 1024;
/** What one inline image or document is counted as in the byte estimate: the
    provider's per-image cost is bounded (about 1,600 tokens for a full-size
    image), and nothing like its base64 length / 4. */
export const ATTACHMENT_ESTIMATE_TOKENS = 1_600;

export interface OrchestratorContextReading {
  /** Tokens currently in context, or null when nothing could be read at all. */
  tokens: number | null;
  limit: number | null;
  /** 0-100, when both tokens and limit are known. */
  percent: number | null;
  /** TRUE means token usage is estimated or unconfirmed. */
  estimated: boolean;
  /** Where the numbers came from, operator-readable. */
  basis: string;
  /** Which context-window policy row supplied the limit; null when none is
      configured for this model — in which case no window was assumed. */
  policy: string | null;
}

export interface OrchestratorTranscriptFacts extends ContextCapacityHints {
  /** Newest boundary has no later provider usage; historical bytes are inactive. */
  afterCompaction?: boolean;
  transcriptBytes: number | null;
  messageCount: number | null;
  toolCount: number | null;
  /** Completed native compaction boundaries observed in the bounded tail. */
  compactionCount: number | null;
  /** Provider-reported context tokens from the newest usage record, if any. */
  reportedContextTokens: number | null;
  /** Unconfirmed CLI postTokens after compaction, or a byte estimate when no
      boundary was observed. Null after a boundary with no CLI estimate. */
  estimatedContextTokens?: number | null;
}

/** Bytes and provider usage from the transcript on disk; null facts when the
    file is missing or unreadable — absence is reported, never guessed. */
export function readOrchestratorTranscriptFacts(
  path: string | null,
  session: { messages: number; tools: number; compactions: number } | null,
): OrchestratorTranscriptFacts {
  let bytes: number | null = null;
  if (path) {
    try {
      bytes = fs.statSync(path).size;
    } catch {
      bytes = null;
    }
  }
  const usage = path && bytes !== null ? lastContextUsage(path, bytes) : null;
  const reportedContextTokens = usage?.tokens ?? null;
  const afterCompaction = usage?.boundary === true || (reportedContextTokens === null && (session?.compactions ?? 0) > 0);
  return {
    transcriptBytes: bytes,
    messageCount: session?.messages ?? null,
    toolCount: session?.tools ?? null,
    compactionCount: session?.compactions ?? null,
    reportedContextTokens,
    ...(usage?.hints ?? {}),
    ...(afterCompaction ? { afterCompaction: true } : {}),
    ...(path && bytes !== null && reportedContextTokens === null
      ? { estimatedContextTokens: afterCompaction ? usage?.postTokens ?? null : usage?.activeFromStart ? estimatedContextTokens(path, bytes) : null }
      : {}),
  };
}

/**
 * The newest provider-reported context size near the end of the transcript.
 *
 * Claude rows carry `message.usage` (input + cache reads/creation is what sat
 * in context for that turn); Codex rollouts carry token-usage info events.
 * Bounded chunks are scanned backwards, newest line first, up to a fixed cap.
 * A completed native compaction stops the search before any older usage.
 * Incomplete rows are carried as bytes so a chunk boundary cannot corrupt JSON
 * or split a multi-byte character before the row is parsed.
 */
export function lastReportedContextTokens(path: string, totalBytes: number): number | null {
  return lastContextUsage(path, totalBytes)?.tokens ?? null;
}

/** The provider-reported context size of a transcript's first turn: what the
    conversation started with. Reads forward, stops at the first reported usage
    and gives up after a fixed cap. */
export function firstReportedContextTokens(path: string): number | null {
  try {
    const descriptor = fs.openSync(path, "r");
    try {
      const buffer = Buffer.alloc(USAGE_SCAN_CHUNK_BYTES);
      let carried = Buffer.alloc(0);
      for (let cursor = 0; cursor < USAGE_SCAN_MAX_BYTES;) {
        const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, cursor);
        if (bytesRead <= 0) return null;
        cursor += bytesRead;
        const combined = Buffer.concat([carried, buffer.subarray(0, bytesRead)]);
        let start = 0;
        for (let newline = combined.indexOf(0x0a); newline >= 0; newline = combined.indexOf(0x0a, start)) {
          const tokens = lastContextUsageInRows(combined.subarray(start, newline))?.tokens ?? null;
          if (tokens !== null) return tokens;
          start = newline + 1;
        }
        carried = combined.subarray(start);
      }
    } finally {
      fs.closeSync(descriptor);
    }
  } catch { /* An unreadable transcript names no start. */ }
  return null;
}

interface FreshUsage {
  tokens: number | null;
  hints?: ContextCapacityHints;
  boundary?: boolean;
  postTokens?: number | null;
  activeFromStart?: boolean;
}

function lastContextUsage(path: string, totalBytes: number): FreshUsage | null {
  try {
    const descriptor = fs.openSync(path, "r");
    try {
      let cursor = totalBytes;
      let examinedBytes = 0;
      let readBytes = 0;
      let newerRowSuffix = Buffer.alloc(0);
      let skippingOversizedRow = false;

      while (cursor > 0 && examinedBytes < USAGE_SCAN_MAX_BYTES && readBytes < USAGE_SCAN_MAX_READ_BYTES) {
        const start = Math.max(0, cursor - USAGE_SCAN_CHUNK_BYTES);
        const buffer = Buffer.alloc(cursor - start);
        const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, start);
        readBytes += bytesRead;
        cursor = start;
        let chunk = buffer.subarray(0, bytesRead);

        if (skippingOversizedRow) {
          /* The oversized row starts after the nearest newline; everything
             before that newline belongs to older rows. */
          const rowStart = chunk.lastIndexOf(0x0a);
          if (rowStart < 0) continue;
          chunk = chunk.subarray(0, rowStart);
          skippingOversizedRow = false;
        }
        examinedBytes += chunk.length;

        const combined = newerRowSuffix.length > 0 ? Buffer.concat([chunk, newerRowSuffix]) : chunk;
        const firstNewline = combined.indexOf(0x0a);
        const atFileStart = start === 0;

        if (atFileStart || firstNewline >= 0) {
          const completeRows = atFileStart ? combined : combined.subarray(firstNewline + 1);
          const tokens = lastContextUsageInRows(completeRows);
          if (tokens !== null) return tokens;
        }
        if (atFileStart) return { tokens: null, activeFromStart: true };

        newerRowSuffix = firstNewline >= 0 ? combined.subarray(0, firstNewline) : combined;
        if (newerRowSuffix.length > USAGE_SCAN_OVERSIZED_ROW_BYTES) {
          newerRowSuffix = Buffer.alloc(0);
          skippingOversizedRow = true;
        }
      }
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    return null;
  }
  return null;
}

function lastContextUsageInRows(rows: Buffer): FreshUsage | null {
  let lineEnd = rows.length;
  while (lineEnd > 0) {
    const newline = rows.lastIndexOf(0x0a, lineEnd - 1);
    const line = rows.subarray(newline + 1, lineEnd);
    lineEnd = Math.max(0, newline);
    if (!line.includes("input_tokens") && !line.includes("compact") && !line.includes("Compaction")) continue;
    try {
      const row = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
      const boundary = nativeCompaction(row);
      if (boundary) return { tokens: null, boundary: true, postTokens: boundary.postTokens };
      const tokens = claudeUsageTokens(row) ?? codexUsageTokens(row);
      if (tokens !== null) {
        const info = usageObject(usageObject(row.payload)?.info);
        const hints = claudeCapacityHints(row);
        const window = info?.model_context_window;
        return { tokens, hints: typeof window === "number" && Number.isFinite(window) && window > 0 ? { runtimeWindow: window } : hints };
      }
    } catch {
      /* a non-JSON row that happens to mention input_tokens */
    }
  }
  return null;
}

function usageObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function tokenSum(usage: Record<string, unknown>, keys: string[]): number | null {
  const primary = usage[keys[0]!];
  if (typeof primary !== "number") return null;
  return keys.reduce((sum, key) => sum + (typeof usage[key] === "number" ? usage[key] as number : 0), 0);
}

function claudeUsageTokens(row: Record<string, unknown>): number | null {
  const usage = usageObject(usageObject(row.message)?.usage) ?? usageObject(row.usage);
  if (!usage) return null;
  return tokenSum(usage, ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]);
}

function codexUsageTokens(row: Record<string, unknown>): number | null {
  const info = usageObject(usageObject(row.payload)?.info);
  const usage = usageObject(info?.last_token_usage) ?? usageObject(info?.total_token_usage);
  if (!usage) return null;
  // Codex's context meter uses total_tokens. Cached input and reasoning are
  // already included in input and output; sparse records retain those totals.
  return tokenSum(usage, ["total_tokens"]) ?? tokenSum(usage, ["input_tokens", "output_tokens"]);
}

/* Base64 alphabet (with padding): the bytes an encoded attachment is made of.
   A JSON string escape starts with a backslash, which is outside it, so
   ordinary text rarely builds a run anywhere near ATTACHMENT_RUN_BYTES. */
const BASE64_BYTE = (() => {
  const table = new Uint8Array(256);
  for (const character of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") {
    table[character.charCodeAt(0)] = 1;
  }
  return table;
})();

interface AttachmentScan {
  ino: number;
  scannedBytes: number;
  /** Bytes outside finished attachment runs. */
  textBytes: number;
  attachments: number;
  /** Length of the base64 run still open at scannedBytes. */
  openRun: number;
}

/* Transcripts only grow, so each one is scanned once and then from where the
   last scan stopped. Bounded so a long-lived Viewer does not collect them. */
const attachmentScans = new MeasuredCache<string, AttachmentScan>("attachment-scans", "orchestrator/health");
const ATTACHMENT_SCAN_CACHE_LIMIT = 64;
const ESTIMATE_CHUNK_BYTES = 1024 * 1024;

/**
 * The byte fallback, with inline attachments counted at their bounded cost
 * instead of their encoded size: text bytes / 4 plus
 * {@link ATTACHMENT_ESTIMATE_TOKENS} per base64 run of at least
 * {@link ATTACHMENT_RUN_BYTES}. Null when the file cannot be read.
 */
export function estimatedContextTokens(path: string, totalBytes: number): number | null {
  try {
    const ino = fs.statSync(path).ino;
    let scan = attachmentScans.get(path);
    if (!scan || scan.ino !== ino || scan.scannedBytes > totalBytes) {
      scan = { ino, scannedBytes: 0, textBytes: 0, attachments: 0, openRun: 0 };
    }
    if (scan.scannedBytes < totalBytes) {
      const descriptor = fs.openSync(path, "r");
      try {
        const buffer = Buffer.alloc(Math.min(ESTIMATE_CHUNK_BYTES, totalBytes - scan.scannedBytes));
        while (scan.scannedBytes < totalBytes) {
          const bytesRead = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, totalBytes - scan.scannedBytes), scan.scannedBytes);
          if (bytesRead <= 0) break;
          let { textBytes, attachments, openRun } = scan;
          for (let index = 0; index < bytesRead; index += 1) {
            if (BASE64_BYTE[buffer[index]!]) {
              openRun += 1;
              continue;
            }
            if (openRun >= ATTACHMENT_RUN_BYTES) attachments += 1;
            else textBytes += openRun;
            openRun = 0;
            textBytes += 1;
          }
          scan.textBytes = textBytes;
          scan.attachments = attachments;
          scan.openRun = openRun;
          scan.scannedBytes += bytesRead;
        }
      } finally {
        fs.closeSync(descriptor);
      }
    }
    attachmentScans.delete(path);
    attachmentScans.set(path, scan);
    if (attachmentScans.size > ATTACHMENT_SCAN_CACHE_LIMIT) {
      attachmentScans.delete(attachmentScans.keys().next().value!);
    }
    const openIsAttachment = scan.openRun >= ATTACHMENT_RUN_BYTES;
    const textBytes = scan.textBytes + (openIsAttachment ? 0 : scan.openRun);
    const attachments = scan.attachments + (openIsAttachment ? 1 : 0);
    return Math.round(textBytes / 4) + attachments * ATTACHMENT_ESTIMATE_TOKENS;
  } catch {
    return null;
  }
}

/**
 * The context reading, with its provenance. A provider-reported count is the
 * real number and always beats a derived one; with nothing reported, the
 * byte-derived guess is returned but LABELLED — `estimated: true`, basis
 * naming the arithmetic — and base64 attachments count at a fixed cost each,
 * never at their encoded length. The limit comes from the named window policy
 * (`./contextPolicy`) and is never assumed for a model with no entry.
 */
export function contextReading(input: {
  policy: ContextWindowPolicy | null;
  facts: OrchestratorTranscriptFacts;
}): OrchestratorContextReading {
  const limit = input.policy?.windowTokens ?? input.facts.runtimeWindow ?? null;
  const policy = input.policy?.policy ?? null;
  const reported = input.facts.reportedContextTokens;
  if (reported !== null) {
    return {
      tokens: reported,
      limit,
      percent: limit ? Math.min(100, Math.round((reported / limit) * 100)) : null,
      estimated: false,
      basis: "provider-reported usage from the transcript's newest turn",
      policy,
    };
  }
  const counted = input.facts.estimatedContextTokens;
  if (counted !== undefined && counted !== null) {
    return {
      tokens: counted,
      limit,
      percent: limit ? Math.min(100, Math.round((counted / limit) * 100)) : null,
      estimated: true,
      basis: input.facts.afterCompaction ? "UNCONFIRMED: CLI post-compaction token estimate — awaiting provider usage" : `ESTIMATE: transcript text bytes / 4, each inline image or document counted as ${ATTACHMENT_ESTIMATE_TOKENS.toLocaleString("en-US")} tokens — no provider-reported usage found`,
      policy,
    };
  }
  if (input.facts.transcriptBytes !== null && counted === undefined && !input.facts.afterCompaction) {
    const guess = Math.round(input.facts.transcriptBytes / 4);
    return {
      tokens: guess,
      limit,
      percent: limit ? Math.min(100, Math.round((guess / limit) * 100)) : null,
      estimated: true,
      basis: "ESTIMATE: transcript bytes / 4 — no provider-reported usage found",
      policy,
    };
  }
  return { tokens: null, limit, percent: null, estimated: true, basis: input.facts.afterCompaction ? "UNCONFIRMED: awaiting provider usage after compaction" : "UNCONFIRMED: active context could not be established", policy };
}

/** The prominent advisory marker (operator decision): present in the payload
    exactly when usage reached the configured threshold, and never anything
    but a string. */
export const STRONGLY_RECOMMEND_ROTATION = "STRONGLY_RECOMMEND_ROTATION" as const;

export interface RotationRecommendation {
  /** Advisory data; the opted-in tick judges the context reading independently. */
  recommended: boolean;
  /** `strongly_recommend` exactly when provider-reported usage reached the
      configured threshold; `recommend` for an estimate over it and for
      a gone host; `none` otherwise. */
  level: "none" | "recommend" | "strongly_recommend";
  /** {@link STRONGLY_RECOMMEND_ROTATION} at strongly_recommend, else null. */
  advisory: typeof STRONGLY_RECOMMEND_ROTATION | null;
  reasons: string[];
  /** The same reasons as data, one per reason and in the same order. The
      sentences above are written for an agent and name its tools; a surface the
      operator reads words each cause itself, in the interface language. */
  causes: RotationCause[];
  /** The policy that was applied, spelled out, or null when none is
      configured for this model. */
  threshold: { windowTokens: number; thresholdTokens: number; fraction: number; policy: string } | null;
  /** TRUE when usage is known but no window policy exists to judge it by —
      stated plainly instead of inventing a window. */
  thresholdUnknown: boolean;
}

export type RotationCause =
  | { kind: "context"; tokens: number; estimated: boolean; thresholdTokens: number; windowTokens: number }
  | { kind: "host_gone" };

const MAX_REASONS = 2;

/**
 * Bounded rotation advice (operator decision). Reaching the configured
 * context threshold changes exactly ONE thing: what this function SAYS —
 * `strongly_recommend` with the {@link STRONGLY_RECOMMEND_ROTATION} advisory.
 * The return value is plain serializable data with no action, no target and
 * no side effect on any path; the opted-in tick calls the normal rotation
 * command from its own safe-point decision. Every reason names its threshold
 * and whether the
 * number behind it is an estimate. An estimate over the threshold is an
 * ordinary `recommend`: only a provider-reported count can make it strong.
 */
export function rotationRecommendation(input: {
  context: OrchestratorContextReading;
  facts: OrchestratorTranscriptFacts;
  activity: string | null;
  policy: ContextWindowPolicy | null;
}): RotationRecommendation {
  const reasons: string[] = [];
  const causes: RotationCause[] = [];
  let level: RotationRecommendation["level"] = "none";

  if (input.policy && input.context.tokens !== null && input.context.tokens >= input.policy.rotationThresholdTokens) {
    if (!input.context.estimated) level = "strongly_recommend";
    causes.push({
      kind: "context",
      tokens: input.context.tokens,
      estimated: input.context.estimated,
      thresholdTokens: input.policy.rotationThresholdTokens,
      windowTokens: input.policy.windowTokens,
    });
    reasons.push(
      `context usage ${input.context.tokens.toLocaleString("en-US")} tokens${input.context.estimated ? " (estimate)" : ""} has reached the rotation threshold of ${input.policy.rotationThresholdTokens.toLocaleString("en-US")} tokens (${input.policy.policy}: ${Math.round(ROTATION_THRESHOLD_FRACTION * 100)}% of a ${input.policy.windowTokens.toLocaleString("en-US")}-token window)`,
    );
  }
  if (input.activity === "dead") {
    causes.push({ kind: "host_gone" });
    reasons.push("the designated conversation's host is gone; rotate, or resume it with send_message_to_orchestrator");
  }
  if (level === "none" && reasons.length > 0) level = "recommend";

  return {
    recommended: reasons.length > 0,
    level,
    advisory: level === "strongly_recommend" ? STRONGLY_RECOMMEND_ROTATION : null,
    reasons: reasons.slice(0, MAX_REASONS),
    causes: causes.slice(0, MAX_REASONS),
    threshold: input.policy
      ? {
        windowTokens: input.policy.windowTokens,
        thresholdTokens: input.policy.rotationThresholdTokens,
        fraction: ROTATION_THRESHOLD_FRACTION,
        policy: input.policy.policy,
      }
      : null,
    thresholdUnknown: !input.policy && input.context.tokens !== null,
  };
}
