import assert from "node:assert/strict";
import { z } from "zod";
import { BLOCKING_WAIT_LOG_MS } from "@/lib/blockingWaits";

// Match the complete successful state-lock record emitted by blockingWaits.ts.
// Unknown fields (including an attached error) must remain visible.
const milliseconds = z.number().nonnegative();
const stateWait = z.strictObject({
  callSite: z.string().min(1),
  reason: z.enum(["sqlite", "lease"]),
  outcome: z.enum(["success", "waiting"]),
  attempts: z.number().int().nonnegative(),
  maxSliceMs: milliseconds,
  backoffMs: milliseconds,
  synchronousSleepMs: milliseconds,
  pid: z.number().int().positive(),
  processKind: z.enum(["worker", "mcp", "runtime-host", "viewer", "embedded"]),
  release: z.string().regex(/^[a-f0-9]{7,40}$/).nullable(),
  holder: z.strictObject({ kind: z.string().min(1), ageMs: milliseconds }).optional(),
});
const successfulWait = z.strictObject({
  site: z.literal("state-write-lock"),
  role: z.string().min(1).max(32),
  durationMs: milliseconds.min(50),
  synchronous: z.boolean(),
  subject: z.string().max(80).nullable(),
  label: z.string().max(80).nullable(),
  operationId: z.string().max(120).nullable(),
  at: z.iso.datetime({ precision: 3 }),
  stateWait,
});

// Registry contention is also timing evidence when the child completes its
// writes. Refusal/error fields and unknown shapes remain failures.
const registryWait = z.strictObject({
  site: z.enum(["registry-lock", "registry-revision-retry", "registry-lock-async"]),
  callSite: z.string().min(1).max(1_024),
  role: z.string().min(1).max(32),
  durationMs: milliseconds.min(BLOCKING_WAIT_LOG_MS),
  synchronous: z.boolean(),
  subject: z.string().max(80).nullable(),
  label: z.string().max(80).nullable(),
  operationId: z.string().max(120).nullable(),
  at: z.iso.datetime({ precision: 3 }),
});

// server.ts emits this sibling timing diagnostic after a two-second call.
// Every phase is required, in emitter order; trailing text is an error.
const mcpSlow = /^\[mcp slow\] pid=([1-9]\d*) role=(\S{1,32}) tool=([a-z][a-z0-9_]*) callerMs=(\d+) httpMs=(\d+) claimMs=(\d+) bindingMs=(\d+) completionMs=(\d+) serializationMs=(\d+) serviceTotalMs=(\d+) replayMs=(\d+)$/;

function isMcpTiming(line: string): boolean {
  const match = mcpSlow.exec(line);
  return match !== null && [match[1], ...match.slice(4)].every(value => Number.isSafeInteger(Number(value)))
    && Number(match[10]) >= 2_000;
}

// sqliteRegistryStore.ts names a first attempt that lost its revision after a
// second or more. The retry holds the write lock, so the write still lands;
// exhausting the retries prints a different line, which stays an error.
const registryRetry = /^\[registry\] mutation \S.{0,200} retrying after (\d+)ms$/;

function isRegistryRetryTiming(line: string): boolean {
  const match = registryRetry.exec(line);
  return match !== null && Number.isSafeInteger(Number(match[1])) && Number(match[1]) >= 1_000;
}

const rowCount = z.number().int().nonnegative();
const taskPreparation = z.strictObject({
  changedRows: rowCount,
  effects: z.strictObject({ doneAt: rowCount, doneAdmissions: rowCount, findingKey: rowCount,
    finding: rowCount, accounting: rowCount, proactive: rowCount, project: rowCount,
    machine: rowCount, sync: rowCount, projection: rowCount }),
}).refine(value => Object.values(value.effects).every(count => count <= value.changedRows));
const transactionTiming = z.strictObject({ collection: z.string().min(1).max(80).optional(),
  heldMs: z.number().int().min(50), pid: z.number().int().positive(), role: z.string().min(1).max(32) });

// privacyDiagnostics.ts summarises every privacy job. One that settled without
// a failure or a cancellation is timing; a timeout or a failure stays visible.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const privacyJob = z.strictObject({ requestId: z.uuid(), jobId: z.uuid(),
  owner: z.union([z.literal("unknown"), z.strictObject({ pipeline: digest, stage: digest, attempt: rowCount })]),
  phase: z.literal("settled"), lastPhase: z.enum(["queued", "dispatched", "started", "compile", "match"]),
  queuedAt: z.iso.datetime({ precision: 3 }), budgetMs: milliseconds, elapsedMs: milliseconds,
  queueMs: z.union([milliseconds, z.literal("unknown")]), executeMs: z.union([milliseconds, z.literal("unknown")]),
  cancelled: z.literal(false) });

/** Successful state admission may log after 50 ms, even without contention.
 * Allow successful state/registry [blocking-wait] records, complete [mcp slow]
 * timing lines, the registry's slow-retry timing line and settled privacy jobs. Keep every other diagnostic and unsuccessful exit visible to callers. */
export function assertStateChildSuccess(code: number | null, stderr: string, options: { correlatedOperationId?: string } = {}): void {
  const completed = new Set<string>();
  // Walk backwards so an in-flight record needs a later successful completion.
  const lines = stderr === "" ? [] : stderr.replace(/\r?\n$/, "").split(/\r?\n/);
  const errors = lines.reverse().filter(line => {
    if (isMcpTiming(line) || isRegistryRetryTiming(line)) return false;
    const transactionPrefix = "[state transaction-hold] ";
    if (line.startsWith(transactionPrefix)) {
      try { return !transactionTiming.safeParse(JSON.parse(line.slice(transactionPrefix.length))).success; }
      catch { return true; }
    }
    const preparationPrefix = "[tasks preparation] ";
    if (line.startsWith(preparationPrefix)) {
      try { return !taskPreparation.safeParse(JSON.parse(line.slice(preparationPrefix.length))).success; }
      catch { return true; }
    }
    const privacyPrefix = "[privacy-worker] ";
    if (line.startsWith(privacyPrefix)) {
      try { return !privacyJob.safeParse(JSON.parse(line.slice(privacyPrefix.length))).success; }
      catch { return true; }
    }
    const prefix = "[blocking-wait] ";
    if (!line.startsWith(prefix)) return true;
    try {
      const value: unknown = JSON.parse(line.slice(prefix.length));
      if (registryWait.safeParse(value).success) return false;
      const parsed = successfulWait.safeParse(value);
      if (!parsed.success) return true;
      const sample = parsed.data;
      // A retry can report a different blocked call site. A fixture with one
      // async wait per subject can explicitly give that operation a stable ID.
      const site = !sample.synchronous && sample.operationId !== null && sample.operationId === options.correlatedOperationId
        ? ["operation", sample.label] : ["callSite", sample.stateWait.callSite];
      const key = JSON.stringify([sample.stateWait.pid, site, sample.subject, sample.operationId]);
      if (sample.stateWait.outcome === "success") { completed.add(key); return false; }
      return !(sample.stateWait.outcome === "waiting" && !sample.synchronous && completed.has(key));
    } catch { return true; }
  }).reverse();
  assert.deepEqual({ code, stderr: errors }, { code: 0, stderr: [] });
}
