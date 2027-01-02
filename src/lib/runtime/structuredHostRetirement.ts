import { cachedAgentObservation } from "@/lib/agentState/projectionCache";
import { observeAgentProcess } from "@/lib/agentState/process";
import { AGENT_STATE_POLICY } from "@/lib/agentState/model";
import { conversationRevision, entryRevision, readAgentProjection, subjectId } from "@/lib/agentState/store";
import { fileSignature, NATIVE_SIZE_REFUSALS } from "@/lib/agentState/transcript";
import { agentScopeCommand, differentKernelBoot, recordedAgentScope, recordedScopeProcess, sameAgentScope, stopAgentScope, type AgentScopeIdentity } from "./agentScope";
import { agentScopeTaskCount, classifyAgentScopes, describeAgentScope, forgetReleasedAgentScope, releasedAgentScopes, scanAgentScopes, type AgentScopeLeftover, type AgentScopeObservation, type RecordedAgentScope, type ReleasedAgentScope } from "./agentScopeLeftovers";
import { agentScopeProcesses } from "./backgroundCommandSpare";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { agentRegistry, conversationIdsResolvingTo, resolveConversationAlias, structuredClaimIdentity, type AgentHostStatus, type ProcessIdentity, type RegistryFile, type SpawnReceipt } from "@/lib/agent/registry";
import { registryConversationsForEntryKey, registryLivenessRows, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { activeOrchestratorSeatsOrUnknown, revokedOrchestratorSeatConversationsOrUnknown } from "@/lib/orchestrator/seats";
import { procBackend } from "@/lib/proc";
import { descendantPids } from "@/lib/proc/memory";
import type { ProcessMemory } from "@/lib/proc/types";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, systemBootEpoch, type ProcessIdentityProbe } from "@/lib/processIdentity";
import type { StructuredHostKillRef } from "@/lib/resources";
import { RESOURCE_STRUCTURED_HOST_LIMIT } from "@/lib/types";

import { determined, mapDeterminable, undetermined, type Determinable } from "./determinable";
import { durableRuntimeEventTailSeq, hostTurnRecordIdentity } from "./eventStore";
import type { HandoffRow } from "./handoffQueue";
import { handoffQueue } from "./handoffQueueStore";
import { blockingHostActivityFlags } from "./hostActivityFlags";
import {
  hasStructuredDeliveryHost,
  releaseIdleStructuredHostEventWindows,
  structuredDeliveryHostForConversation,
  structuredDeliveryPublicationState,
} from "./structuredDeliveryController";
import {
  terminateStructuredHostTree,
  type StructuredHostTerminationOutcome,
} from "./structuredHostControl";
import { realtimeBoundConversationIds } from "./voiceViewBinding";
import { runtimeHostClient } from "./client";
import { reconcileUnregisteredAgentProcesses, type UnregisteredAgentOutcome } from "./unregisteredAgentProcesses";
import { OPEN_RETIREMENT_DELIVERIES, OPEN_SPAWN_RECEIPTS, TERMINAL_SPAWN_RECEIPTS } from "./retirementOperation";
import { pipelineRetirementReader, type PipelineRetirementStanding, type RetirementTarget } from "@/lib/pipelines/retirementEvidence";
import type { PipelineRetirementReason } from "@/lib/pipelines/hostRetirement";

/**
 * Automatic retirement of finished and idle structured hosts (#747).
 *
 * A structured host is created for a conversation and, until now, never ended:
 * the headless process reaper excludes every engine owner unconditionally, and
 * the release path is reachable from spawn failure, recovery, reconfigure and
 * account migration — never from a conversation simply finishing. The result
 * was 65 live hosts on one machine, spawns failing outright, and a manual sweep
 * that matched `/proc/<pid>/cwd` against closed pipelines by hand.
 *
 * Residency buys nothing: resumability comes from the on-disk transcript and a
 * host is restarted with an explicit resume of the stored session. So what a
 * retirement must protect is not the process but everything the process still
 * owes — an unfinished turn, an unanswered question, a queued message, a spawn
 * nobody has settled, an event tail the registry has not caught up with. That
 * is what {@link structuredHostRetirementVerdict} is: a conjunction where every
 * clause is a thing that would be lost, and where an unknown answer refuses,
 * because an unestablished fact is not an idle one.
 *
 * Four properties are load-bearing and easy to lose:
 *
 * - **An input that cannot be determined refuses, in one place.** Every source
 *   that can fail to answer returns a {@link Determinable}, so no clause ever
 *   sees a bare `null` it has to interpret, and
 *   {@link structuredHostRetirementVerdict} is the single site that turns an
 *   undetermined input into a decision. That decision is always the same one:
 *   the host is not retired, and the report names the clause that could not be
 *   determined. Three review rounds each found a different clause that had
 *   invented its own fallback and happened to resolve unknown in favour of
 *   killing; a fallback is now a thing a clause cannot express.
 * - **Ordinary staleness uses transcript modification time.** Finished stage
 *   attempts and terminal lanes waive the quiet interval once engine custody
 *   ends. All turn, delivery, attention and identity checks still apply.
 * - **The tree is terminated, never the process group alone.** Most MCP
 *   children put themselves in their own process group, so a group-only sweep
 *   would strand them and turn a host leak into an orphan leak. The termination
 *   ladder in {@link terminateStructuredHostTree} signals the descendant set by
 *   pid and reuses the identity fence #1203 built, so a retirement can never
 *   reach a replacement host that took the session key since the snapshot.
 * - **This runs in the process that holds the hosts, and nowhere else.**
 *   Ownership of a host and the live transports bound to its conversation are
 *   process-scoped state of the process that bound the structured delivery
 *   queue. Asked anywhere else they answer nothing, not "none", so a sweep
 *   there reads a bound call as unbound and an owned host as orphaned. See
 *   {@link startStructuredHostRetirement}.
 */

const DEFAULT_RETIREMENT_IDLE_HOURS = AGENT_STATE_POLICY.idleMs / 3_600_000;
export const DEFAULT_ORPHAN_RETIREMENT_IDLE_HOURS = 2;
/** How long a host may take to honour SIGTERM before its tree is force-killed.
    An unattended sweep can afford to wait far longer than the interactive kill
    does, so a host that is flushing its ledger gets to finish. */
const DEFAULT_RETIREMENT_GRACE_MS = 5_000;
const MAX_RETIREMENT_GRACE_MS = 60_000;
const TERMINATION_DEADLINE_MARGIN_MS = 10_000;

/**
 * How often the release that owns traffic sweeps.
 *
 * Far slower than the reconciliation controllers, and deliberately so: the
 * default quiet interval is one hour, so a few minutes of latency costs
 * nothing, while every tick reads `/proc` for each recorded host inside the
 * process that is also serving the operator's board.
 */
export const STRUCTURED_HOST_RETIREMENT_INTERVAL_MS = 5 * 60_000;

/** Retirements attempted per sweep, whatever the grace allows. Past this a
    sweep is doing enough at once that the next one can finish the job. */
const RETIREMENT_BATCH_CEILING = 8;
/** The share of one interval a sweep may spend inside termination ladders. The
    rest pays for the registry, `/proc` and transcript reads around them, and
    leaves the tick after it a clear start. */
const RETIREMENT_TERMINATION_BUDGET_RATIO = 0.5;

const APPLICATION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HISTORICAL_MCP_TRUST_LIMIT = 128;
const historicalMcpTrust = new Map<string, string>();
const historicalMcpTrustPending = new Set<string>();

function canonicalPath(filename: string): string | null {
  try { return fs.realpathSync(filename); } catch { return null; }
}

function packageFileVersion(filename: string): string | null {
  try {
    const stat = fs.statSync(filename, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch { return null; }
}

function warmHistoricalMcpTrust(actual: string, root: string, relative: string, revision: string, key: string): void {
  if (historicalMcpTrustPending.has(key)) return;
  historicalMcpTrustPending.add(key);
  const child = spawn("git", ["cat-file", "blob", `${revision}:${relative}`], {
    cwd: APPLICATION_ROOT, stdio: ["ignore", "pipe", "ignore"],
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let settled = false;
  const timer = setTimeout(() => child.kill(), 1_000);
  const finish = (trusted: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    historicalMcpTrustPending.delete(key);
    if (!trusted || packageFileVersion(actual) === null
      || packageFileVersion(actual) !== key.split("\0")[2]
      || packageFileVersion(path.join(root, "package.json")) !== key.split("\0")[3]) return;
    if (historicalMcpTrust.size >= HISTORICAL_MCP_TRUST_LIMIT) {
      const oldest = historicalMcpTrust.keys().next().value;
      if (oldest) historicalMcpTrust.delete(oldest);
    }
    historicalMcpTrust.set(key, createHash("sha256").update(fs.readFileSync(actual)).digest("hex"));
  };
  child.stdout.on("data", chunk => {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) { child.kill(); return; }
    chunks.push(Buffer.from(chunk));
  });
  child.once("error", () => finish(false));
  child.once("close", code => {
    const current = packageFileVersion(actual);
    const manifest = packageFileVersion(path.join(root, "package.json"));
    const output = Buffer.concat(chunks);
    const sameInput = `${actual}\0${revision}\0${current}\0${manifest}` === key;
    let matches = false;
    try { matches = code === 0 && sameInput && output.equals(fs.readFileSync(actual)); } catch { /* File changed or disappeared during verification. */ }
    finish(matches);
  });
}

export function trustedMcpEntry(filename: string): boolean {
  return trustedMcpFile(filename, "entry");
}

function trustedMcpFile(filename: string, kind: "entry" | "lifetime"): boolean {
  const actual = canonicalPath(filename);
  if (!actual) return false;
  const appRoot = canonicalPath(APPLICATION_ROOT);
  if (!appRoot) return false;
  const relativeFiles = kind === "entry"
    ? ["bin/mcp-server.mjs", "bin/legacy-mcp-server.mjs", "src/lib/mcp/entry.ts", "dist/mcp-server.mjs"]
    : ["bin/mcp-lifetime.mjs"];
  const shipped = relativeFiles
    .map(relative => canonicalPath(path.join(appRoot, relative)))
    .filter((candidate): candidate is string => candidate !== null);
  if (shipped.includes(actual)) return true;

  // An already-running agent may still use a launcher from the package it
  // started before an upgrade. The packed package records its source commit;
  // trust the old entry only when its bytes match that commit's Git blob in
  // this installation's repository. Package names and paths alone are easy
  // for a lookalike to copy.
  const packageEntry = relativeFiles.filter(relative => !relative.startsWith("dist/")).map(relative => ({
    relative, root: path.resolve(path.dirname(actual), ...Array(relative.split("/").length - 1).fill("..")),
  })).find(candidate => path.relative(candidate.root, actual).split(path.sep).join("/") === candidate.relative);
  if (packageEntry) {
    try {
      const manifestPath = path.join(packageEntry.root, "package.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        name?: unknown; gitHead?: unknown;
      };
      if (manifest.name === "delegatus-cli" && typeof manifest.gitHead === "string" && /^[a-f0-9]{40}$/.test(manifest.gitHead)) {
        const key = `${actual}\0${manifest.gitHead}\0${packageFileVersion(actual)}\0${packageFileVersion(manifestPath)}`;
        const digest = historicalMcpTrust.get(key);
        if (digest && createHash("sha256").update(fs.readFileSync(actual)).digest("hex") === digest) return true;
        if ([...historicalMcpTrust.keys()].some(previous => previous.startsWith(`${actual}\0${manifest.gitHead}\0`))) return false;
        warmHistoricalMcpTrust(actual, packageEntry.root, packageEntry.relative, manifest.gitHead, key);
      }
    } catch { /* Missing provenance or source objects leave the child protected. */ }
  }

  const stableRoot = process.env.LLV_MCP_RUNTIME_ROOT?.trim()
    || path.join(process.env.HOME?.trim() || os.homedir(), ".agents", "tools", "llv-mcp-runtime");
  const stableRelative = kind === "entry" ? "bin/mcp-server.mjs" : "bin/mcp-lifetime.mjs";
  const stableLauncher = canonicalPath(path.join(stableRoot, stableRelative));
  const sourceLauncher = canonicalPath(path.join(appRoot, stableRelative));
  if (actual === stableLauncher && sourceLauncher) {
    try {
      if (createHash("sha256").update(fs.readFileSync(actual)).digest("hex")
        === createHash("sha256").update(fs.readFileSync(sourceLauncher)).digest("hex")) return true;
    } catch { return false; }
  }

  // Managed MCP bundles are copied to a private state-owned release directory.
  // Their on-disk manifest binds the release id and bundle digest.
  if (kind !== "entry") return false;
  const releases = canonicalPath(statePath("mcp-runtime/releases"));
  if (!releases || !actual.startsWith(`${releases}${path.sep}`)) return false;
  const relative = path.relative(releases, actual).split(path.sep);
  if (relative.length !== 3 || !/^deploy-[a-f0-9]{24}$/.test(relative[0]!)
    || relative[1] !== "dist" || relative[2] !== "mcp-server.mjs") return false;
  try {
    const releaseRoot = path.join(releases, relative[0]!);
    const manifest = JSON.parse(fs.readFileSync(path.join(releaseRoot, "runtime-release.json"), "utf8")) as {
      source?: unknown; releaseId?: unknown; artifactDigest?: unknown;
    };
    const digest = createHash("sha256").update(fs.readFileSync(actual)).digest("hex");
    return manifest.source === "managed" && manifest.releaseId === relative[0]
      && typeof manifest.artifactDigest === "string" && manifest.artifactDigest === digest;
  } catch { return false; }
}

/** Only the launcher forms that run a shipped stdio server are idle MCPs.
 * Preloads run before the entry; an arbitrary one may itself be active work.
 * Native caller hooks and extra script arguments also retain the host.
 */
export function trustedMcpCommand(argv: readonly string[]): boolean {
  const runtime = path.basename(argv[0] ?? "");
  if (!/^(?:bun|bun-container|node)$/.test(runtime)) return false;
  let script = 1;
  if (argv[script] === "--preload") {
    if (runtime === "node" || !trustedMcpFile(argv[script + 1] ?? "", "lifetime")) return false;
    script += 2;
  }
  return argv.length === script + 1 && trustedMcpEntry(argv[script] ?? "");
}

/**
 * How many retirements one sweep attempts, sized against the grace it will
 * actually run with.
 *
 * Each termination waits out its own ladder — the graceful window plus the
 * deadline margin — so a fixed batch only bounds a sweep for the grace it was
 * chosen against. At the 60 s maximum an eight-host batch is ~9 minutes of
 * ladders against a 5-minute tick, which is the overrun the bound exists to
 * prevent. Everything skipped is reported as deferred and picked up by the
 * following sweep; nothing is lost, it only takes another interval.
 */
export function structuredHostRetirementBatch(
  graceMs: number,
  intervalMs: number = STRUCTURED_HOST_RETIREMENT_INTERVAL_MS,
): number {
  const perHostMs = Math.max(1, graceMs + TERMINATION_DEADLINE_MARGIN_MS);
  const budgetMs = intervalMs * RETIREMENT_TERMINATION_BUDGET_RATIO;
  /* One is the floor: a single ladder can outlast any budget, and a sweep that
     retires nothing at all would leak hosts forever to protect a schedule. */
  return Math.max(1, Math.min(RETIREMENT_BATCH_CEILING, Math.floor(budgetMs / perHostMs)));
}

const REPORT_FILE = () => statePath("host-retirement-report.json");
const JOURNAL_FILE = () => statePath("host-retirement-journal.ndjson");
const CURSOR_FILE = () => statePath("host-retirement-cursor.json");
const CURSOR_V2_FILE = () => statePath("host-retirement-cursor-v2.json");
const JOURNAL_ROTATE_BYTES = 4 * 1024 * 1024;
const LEGACY_RETIREMENT_KEY = /^(claude|codex|copilot):[0-9a-f-]{36}$/i;
const ANTIGRAVITY_RETIREMENT_KEY = /^antigravity:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isLegacyRetirementKey(key: string | null): boolean {
  return key === null || LEGACY_RETIREMENT_KEY.test(key);
}

function isExtendedRetirementKey(key: string | null): boolean {
  return isLegacyRetirementKey(key)
    || (typeof key === "string" && ANTIGRAVITY_RETIREMENT_KEY.test(key) && !key.includes(".."));
}

function cursorFileSignature(filename: string): string | null {
  try {
    const stat = fs.statSync(filename, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

/** A key survives row removal and insertion, unlike an offset in a shrinking list. */
function readRetirementCursor(): string | null {
  let value: unknown;
  let v1Exists = true;
  try {
    const fd = fs.openSync(CURSOR_FILE(), "r");
    try {
      const buffer = Buffer.alloc(257);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length > 256) throw new Error("retirement cursor exceeds its byte budget");
      value = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    } finally { fs.closeSync(fd); }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      v1Exists = false;
      value = { version: 1, afterKey: null };
    } else {
      throw new Error(`retirement cursor could not be read: ${safeReason(error)}`);
    }
  }
  const v1Key = parseRetirementCursor(value);
  if (v1Key === null) {
    const v2Key = readRetirementCursorV2(v1Exists ? cursorFileSignature(CURSOR_FILE()) : null);
    if (v2Key !== null) return v2Key;
  }
  return v1Key;
}

function readRetirementCursorV2(expectedV1Signature: string | null): string | null {
  try {
    const fd = fs.openSync(CURSOR_V2_FILE(), "r");
    let raw: unknown;
    try {
      const buffer = Buffer.alloc(513);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length > 512) return null;
      raw = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    } finally { fs.closeSync(fd); }
    const cursor = raw as { version?: unknown; afterKey?: unknown; v1Signature?: unknown } | null;
    if (cursor?.version !== 2) return null;
    if (typeof cursor.afterKey !== "string" || !isExtendedRetirementKey(cursor.afterKey)) return null;
    if ((cursor.v1Signature ?? null) !== expectedV1Signature) return null;
    return cursor.afterKey;
  } catch {
    return null;
  }
}

function writeRetirementCursor(afterKey: string | null): void {
  if (isLegacyRetirementKey(afterKey)) {
    const cursor = { version: 1, afterKey };
    parseRetirementCursor(cursor);
    atomicWrite(CURSOR_FILE(), cursor);
    try { fs.unlinkSync(CURSOR_V2_FILE()); } catch { /* absent */ }
    return;
  }
  if (!isExtendedRetirementKey(afterKey)) {
    throw new Error("retirement cursor is invalid");
  }
  // Keep `host-retirement-cursor.json` strictly v1-compatible (`afterKey: null`)
  // so rollback to a previous release never fails cursor validation, while
  // recording Antigravity's exact cursor in the additive v2 sidecar bound to v1's signature.
  const v1Cursor = { version: 1, afterKey: null };
  parseRetirementCursor(v1Cursor);
  atomicWrite(CURSOR_FILE(), v1Cursor);
  const v1Signature = cursorFileSignature(CURSOR_FILE());
  atomicWrite(CURSOR_V2_FILE(), { version: 2, afterKey, v1Signature });
}

function parseRetirementCursor(value: unknown): string | null {
  const cursor = value as { version?: unknown; afterKey?: unknown } | null;
  if (cursor?.version !== 1 || !(cursor.afterKey === null
    || typeof cursor.afterKey === "string" && isExtendedRetirementKey(cursor.afterKey))) {
    throw new Error("retirement cursor is invalid");
  }
  return cursor.afterKey;
}

export interface StructuredHostRetirementPss {
  /** Null when any process could not be measured; never an RSS substitute. */
  bytes: number | null;
  measuredProcesses: number;
}

function observedPidAlive(pid: number): Determinable<boolean> {
  if (process.platform !== "linux") return determined(procBackend.pidAlive(pid));
  try { fs.statSync(`/proc/${pid}`); return determined(true); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? determined(false)
      : undetermined(`process presence could not be established (${code ?? "unknown"})`);
  }
}

async function treePss(pids: readonly number[]): Promise<StructuredHostRetirementPss> {
  let bytes = 0;
  let measuredProcesses = 0;
  const signal = AbortSignal.timeout(1_000);
  if (process.platform === "linux") for (const pid of pids) {
    try {
      const match = /^Pss:\s+(\d+) kB$/m.exec(await fs.promises.readFile(`/proc/${pid}/smaps_rollup`, { encoding: "utf8", signal }));
      if (match) { bytes += Number(match[1]) * 1024; measuredProcesses++; }
    } catch { /* Missing or unreadable processes leave the total unknown. */ }
  }
  return { bytes: measuredProcesses === pids.length ? bytes : null, measuredProcesses };
}

/** Receipt states that settle a launch. Anything else still names work whose
    outcome depends on this host being there. */
const TERMINAL_RECEIPT_STATES = TERMINAL_SPAWN_RECEIPTS;
/** A launch receipt older than this that never settled was abandoned: the
    production registry held 64 of them from July, and they could keep named
    hosts from retiring. Every launch step that
    can still complete does so within minutes (`starting` alone is leased for
    two), and a host that is idle past the transcript threshold with its
    transcript on disk has already proven it can resume, so a day is far past
    any launch that is still waiting. A receipt whose age cannot be read is not
    called abandoned. */
export const RETIREMENT_ABANDONED_RECEIPT_MS = 24 * 3_600_000;

function receiptAbandoned(createdAt: string, nowMs: number): boolean {
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && nowMs - created > RETIREMENT_ABANDONED_RECEIPT_MS;
}
/** The only two host states the predicate admits. Every other one — starting,
    live, handoff, unhosted — is either working or mid-transition. */
const RETIRABLE_HOST_STATUSES = new Set<AgentHostStatus>(["idle", "dead"]);

export const STRUCTURED_HOST_RETIREMENT_CLAUSES = [
  "seat-free",
  "turn-settled",
  "attention-settled",
  "host-idle-or-dead",
  "no-active-flags",
  "handoff-queue-drained",
  "no-open-operation",
  "events-flushed",
  "no-realtime-binding",
  "resumable",
  "transcript-idle",
  "process-identity",
] as const;

export type StructuredHostRetirementClause = typeof STRUCTURED_HOST_RETIREMENT_CLAUSES[number];

/**
 * Where one host stands with the orchestrator seat — the third answer #1245
 * needed and a boolean could not carry.
 *
 * Rotation is authority-only: `executeOrchestratorRotation` records a
 * revocation and leaves the predecessor's session, host and Viewer access
 * exactly as they were, while the registry membership row that says
 * "orchestrator" is epoch-stamped and never removed. So a rotated-away seat
 * read as `live` here forever, and `seat-free` — the very first clause —
 * refused it forever. It then defeated `transcript-idle` too, by the activity
 * that should have disqualified it: a seat that schedules itself writes its
 * transcript every few minutes and is never idle. Both readings came from the
 * same missing distinction, which is why one field carries it rather than two.
 *
 * - `none` — no seat evidence at all, the ordinary host.
 * - `live` — a seat somebody is still seated in. Blocks retirement outright.
 * - `revoked` — a seat whose authority the durable store has ended. It is not
 *   a live seat, and its recency is not evidence of anything worth keeping.
 */
export type StructuredHostSeatStanding = "none" | "live" | "revoked";

/**
 * Everything the predicate reads about one host, gathered before any of it is
 * judged, so the audit can report the facts alongside the verdict.
 *
 * Every field a source might fail to answer is a {@link Determinable}, and it
 * is the reader that says so, at the point it failed, with the reason. A field
 * that is a plain value comes out of the registry snapshot the sweep already
 * holds and cannot be unknown; a determined `null` inside one is a real,
 * established absence, which is the distinction an overloaded `| null` lost.
 */
export interface StructuredHostRetirementSubject {
  pipelineStanding?: Determinable<PipelineRetirementStanding>;
  key: SessionKey;
  keyId: string;
  conversationId: string | null;
  title: string | null;
  role: string | null;
  stage: string | null;
  cwd: string;
  transcriptPath: string;
  process: ProcessIdentity;
  scope?: AgentScopeIdentity | null;
  observedProcessDead?: boolean;
  status: AgentHostStatus;
  activeTurnRef: string | null;
  /** Undetermined when no conversation record establishes a turn state. */
  turnBusy: Determinable<boolean>;
  pendingAttention: readonly string[];
  activeFlags: readonly string[];
  pendingAction: string | null;
  structuredHostOperationId: string | null;
  /** The launch stamp outlives its receipt's work; null means the stamped
      receipt is missing or there is no stamp. */
  structuredHostOperationReceiptState: SpawnReceipt["state"] | null;
  structuredHostOperationReceiptAbandoned: boolean;
  nativeTurnSettled?: boolean;
  codexTurnLedger?: string;
  abandonedTurn?: boolean;
  /** Undetermined when the handoff queue could not be read: an unreadable
      queue is not a drained one. */
  undeliveredHandoffEntries: Determinable<number>;
  openOperations: number;
  /** The registry's persisted cursor: the flushed one. */
  eventCursor: number;
  /** The ledger's durable tail: the session's own cursor. Undetermined when the
      ledger exists but could not be read to its last complete record. */
  durableEventTail: Determinable<number>;
  /** The recorded owner, the one process that persists {@link eventCursor},
      when the agent-state liveness check proves it dead and this process does
      not hold the host either. Absent while an owner is alive, unrecorded or
      unverifiable. */
  deadOwner?: ProcessIdentity;
  /** Undetermined when this process cannot establish whether a live transport
      is bound — a state the sweep refuses on rather than reads as "no call". */
  realtimeBound: Determinable<boolean>;
  /** Undetermined when neither the registry nor the durable seat store
      establishes where this host stands with the seat. */
  seat: Determinable<StructuredHostSeatStanding>;
  /** The transcript's modification time, a determined `null` when the host
      names none or it is genuinely gone, and undetermined when the path could
      not be read at all. */
  transcriptFile: Determinable<{ mtimeMs: number } | null>;
  /** Undetermined when the kernel will not say what is on the pid now. */
  observedStartIdentity: Determinable<string>;
  /** Undetermined when the kernel will not identify the current boot. */
  observedBootEpoch: Determinable<string>;
}

export type StructuredHostRetirementVerdict =
  | { retire: true; passed: StructuredHostRetirementClause[]; startIdentity: string }
  | {
      retire: false;
      clause: StructuredHostRetirementClause;
      reason: string;
      /** Set when the clause refused because it could not establish its input,
          as opposed to establishing one that blocks. */
      undetermined?: true;
    };

/**
 * What one clause says about one subject: a determined `null` passes, a
 * determined string is the reason it refuses, and an undetermined answer is a
 * clause that could not read its own input. No clause decides what the third
 * case means — {@link structuredHostRetirementVerdict} does, once, for all of
 * them.
 */
type ClauseAnswer = Determinable<string | null>;

const PASSES: ClauseAnswer = determined(null);
const refuses = (reason: string): ClauseAnswer => determined(reason);

/** Whether the durable seat store has ENDED this host's authority. Undetermined
    is never revoked: `seat-free` has already refused on it by the time any
    later clause asks, and a waiver granted on an unread store would be exactly
    the invented fallback this predicate refuses to let a clause express. */
function seatWasRevoked(subject: StructuredHostRetirementSubject): boolean {
  return subject.seat.determined && subject.seat.value === "revoked";
}

/** The identity the kill is fenced to, or the reason there is none to fence to.
 *
 * The fence #1203 built binds a kill to the identity the record stored, and
 * only to that. A stored null is not a gap to fill: the hosts write it
 * precisely when they concluded their own pid was recycled or unverifiable, so
 * substituting today's observation would compare an observation against itself
 * and hand an unattended sweep a tree it never identified. Refusing costs one
 * leaked host; substituting can cost an unrelated process tree.
 */
function recordedStartIdentity(subject: StructuredHostRetirementSubject): Determinable<string> {
  return subject.process.startIdentity === null
    ? undetermined(`the registry stored no kernel identity for pid ${subject.process.pid}`)
    : determined(subject.process.startIdentity);
}

function recordedBootEpoch(subject: StructuredHostRetirementSubject): Determinable<string> {
  return typeof subject.process.bootEpoch === "string" && subject.process.bootEpoch
    ? determined(subject.process.bootEpoch)
    : undetermined(`the registry stored no boot epoch for pid ${subject.process.pid}`);
}

/** The flush a dead owner left impossible, or null when nothing is owed or an
    owner can still pay it. Read off the same subject `events-flushed` passed. */
function unflushedEvents(subject: StructuredHostRetirementSubject): StructuredHostUnflushedEvents | null {
  const owner = subject.deadOwner;
  if (!owner || !subject.durableEventTail.determined) return null;
  const tail = subject.durableEventTail.value;
  if (subject.eventCursor >= tail) return null;
  const first = subject.eventCursor + 1;
  return {
    cursor: subject.eventCursor,
    tail,
    ownerPid: owner.pid,
    reason: `the owner process ${owner.pid} is dead, so ${first === tail ? `event ${tail}` : `events ${first}-${tail}`} can never be flushed`,
  };
}

type RetirementVerdictOptions = { now: number; idleMs: number; orphanIdleMs?: number; preservePipelineWaiver?: boolean };

function qualifiesForPipelineWaiver(standing: StructuredHostRetirementSubject["pipelineStanding"]): boolean {
  return standing?.determined === true && standing.value !== null && standing.value !== "held";
}

/**
 * The clauses, each a function of the subject alone. Order comes from
 * {@link STRUCTURED_HOST_RETIREMENT_CLAUSES}, so the list and the checks cannot
 * disagree about what the predicate is.
 *
 * `seat-free` runs first because it is the clause an unestablished fact fails
 * first: with no conversation record neither the seat nor the turn can be
 * established, and with no readable seat store the live authority itself is
 * silent. An unestablished seat is excluded rather than assumed free — the
 * mistake #1199's review already caught once, and an orchestrator is exactly
 * the host that sits quiet for hours between operator messages, so it would
 * pass every other clause.
 *
 * THE REVOKED-SEAT RULE (#1245) is one rule read in two of these clauses,
 * because a revocation says two things at once and both have to land or
 * neither is worth saying. `seat-free` stops calling a revoked seat live: the
 * epoch-stamped membership row a rotation leaves behind is a record of the
 * seat that ended, not evidence of one somebody holds. `transcript-idle` waives
 * its threshold for the same host: what that clause measures is whether
 * anything would be lost by stopping, and a seat whose authority has been
 * revoked can lose nothing it is still entitled to do — the observed failure
 * was a predecessor whose own self-scheduled monitor kept its transcript warm
 * and so kept it permanently ineligible for the sweep that should have ended
 * it. Every other clause still applies unchanged, so the predecessor's turn
 * still has to settle, its questions still have to be answered and its queue
 * still has to drain: the rule removes a seat's protection, never a turn's.
 */
const CLAUSE_CHECKS: Record<
  StructuredHostRetirementClause,
  (subject: StructuredHostRetirementSubject, options: RetirementVerdictOptions) => ClauseAnswer
> = {
  "seat-free": (subject) => mapDeterminable(subject.seat,
    (standing) => (standing === "live" ? "the host holds a live orchestrator seat" : null)),

  "turn-settled": (subject) => {
    if (subject.activeTurnRef !== null) return refuses(`turn ${subject.activeTurnRef} is in flight`);
    if (!subject.turnBusy.determined && subject.structuredHostOperationId
      && subject.structuredHostOperationReceiptState
      && !TERMINAL_RECEIPT_STATES.has(subject.structuredHostOperationReceiptState)
      && !subject.structuredHostOperationReceiptAbandoned) {
      return refuses(`launch ${subject.structuredHostOperationId} has not settled (${subject.structuredHostOperationReceiptState}); no turn is recorded yet`);
    }
    return mapDeterminable(subject.turnBusy, (busy) => (busy ? "the conversation turn has not settled" : null));
  },

  "attention-settled": (subject) => (subject.pendingAttention.length > 0
    ? refuses(`${subject.pendingAttention.length} question(s) await an operator answer`)
    : PASSES),

  "host-idle-or-dead": (subject) => (RETIRABLE_HOST_STATUSES.has(subject.status)
    ? PASSES
    : refuses(`the host status is ${subject.status}`)),

  /* Capability advertisements are not activity: every Claude host carries
     `structured-image-v1` (and the multi-agent denial's tool set) for its whole
     life, and every Codex host its app-server's native queue, injection and
     turn-profile support, so reading the raw array refuses every host forever
     and retires nothing at all. Anything the classifier does not recognise still
     counts as activity and still refuses. */
  "no-active-flags": (subject) => {
    const activityFlags = blockingHostActivityFlags(subject.activeFlags);
    return activityFlags.length > 0 ? refuses(`the host is flagged ${activityFlags.join(", ")}`) : PASSES;
  },

  "handoff-queue-drained": (subject) => mapDeterminable(subject.undeliveredHandoffEntries,
    (count) => (count > 0 ? `${count} undelivered handoff entr(ies) name this key` : null)),

  "no-open-operation": (subject) => {
    if (subject.pendingAction !== null) {
      const stamp = subject.structuredHostOperationId ? ` for operation ${subject.structuredHostOperationId}` : "";
      return refuses(`a ${subject.pendingAction} action is pending${stamp}`);
    }
    if (subject.structuredHostOperationId !== null
      && !TERMINAL_RECEIPT_STATES.has(subject.structuredHostOperationReceiptState ?? "")
      && !subject.structuredHostOperationReceiptAbandoned
      && !(subject.nativeTurnSettled && subject.structuredHostOperationReceiptState === null)) {
      return refuses(`operation ${subject.structuredHostOperationId} has no settlement proof (registry: ${subject.structuredHostOperationReceiptState ?? "absent"})`);
    }
    return subject.openOperations > 0
      ? refuses(`${subject.openOperations} spawn receipt(s) are pending or non-terminal`)
      : PASSES;
  },

  /* A lag is a flush still owed, and only the owner can pay it. Once the
     recorded owner is proven dead nobody can persist the cursor, so the wait
     would last forever: the flush is settled as impossible instead, and the
     retirement records which events it left behind ({@link unflushedEvents}).
     An unreadable ledger still refuses, because then nobody knows which. */
  "events-flushed": (subject) => mapDeterminable(subject.durableEventTail,
    (tail) => (subject.eventCursor < tail && !subject.deadOwner
      ? `the flushed cursor ${subject.eventCursor} is behind the session's ${tail}`
      : null)),

  "no-realtime-binding": (subject) => mapDeterminable(subject.realtimeBound,
    (bound) => (bound ? "a realtime session is bound to this conversation" : null)),

  /* Resumability is the whole reason retirement is safe, so it is proven, not
     assumed: the session key IS the resume token, and the transcript it names
     has to be on disk right now. */
  "resumable": (subject) => {
    if (subject.transcriptPath === "") return refuses("the host names no transcript to resume from");
    return mapDeterminable(subject.transcriptFile,
      (stat) => (stat === null ? "the transcript is not present on disk" : null));
  },

  "transcript-idle": (subject, options) => {
    const pipeline = subject.pipelineStanding;
    return mapDeterminable(subject.transcriptFile, (stat) => {
      /* Order puts `resumable` first, so an absent transcript has already
         refused; saying it again here keeps the clause true on its own terms
         rather than relying on the clause before it. */
      if (stat === null) return "the transcript is not present on disk";
      if (pipeline?.determined && pipeline.value === "held") return "the pipeline still owns work on this host";
      if (qualifiesForPipelineWaiver(pipeline)) return null;
      if (options.preservePipelineWaiver) return "the pipeline no longer releases this host for prompt retirement";
      /* The revoked-seat waiver (#1245). Recency is evidence that a host is
         doing something, and this is the one host whose doing something is the
         problem: rotation ends its authority and nothing else, so it kept
         ticking, kept writing, and kept clearing this threshold's floor by the
         activity that disqualified it. The waiver is narrow on purpose — it is
         read off a determined revocation and nothing weaker, and every clause
         that protects work in flight still had to pass to get here. */
      if (seatWasRevoked(subject)) return null;
      const idleMs = options.now - stat.mtimeMs;
      const threshold = subject.deadOwner ? options.orphanIdleMs ?? options.idleMs : options.idleMs;
      return idleMs < threshold
        ? `the transcript was written ${Math.max(0, Math.round(idleMs / 1_000))}s ago`
        : null;
    });
  },

  "process-identity": (subject) => {
    const recordedStart = recordedStartIdentity(subject);
    if (!recordedStart.determined) return recordedStart;
    const recordedBoot = recordedBootEpoch(subject);
    if (!recordedBoot.determined) return recordedBoot;
    if (subject.scope && subject.observedProcessDead && subject.observedBootEpoch.determined
      && subject.scope.bootEpoch === subject.observedBootEpoch.value) return PASSES;
    if (!subject.observedStartIdentity.determined) return subject.observedStartIdentity;
    if (!subject.observedBootEpoch.determined) return subject.observedBootEpoch;
    const observedStartIdentity = subject.observedStartIdentity.value;
    const observedBootEpoch = subject.observedBootEpoch.value;
    const probe: ProcessIdentityProbe = {
      pidAlive: () => true,
      processIdentity: () => observedStartIdentity,
      bootEpoch: () => observedBootEpoch,
    };
    return processIdentityStatus(subject.process, probe) === "alive"
      ? PASSES
      : refuses(`pid ${subject.process.pid} is no longer the recorded host`);
  },
};

/**
 * The conjunction, and the one place an undetermined input becomes a decision.
 *
 * Clause order is check order, and the first refusal is the reported one, so a
 * subject that fails several still names a single cause the operator can act
 * on. A clause that could not establish its input refuses exactly like one that
 * established a blocking answer, and says which of the two it was: an
 * unestablished fact is not an idle one, and no clause gets to decide that for
 * itself.
 */
export function structuredHostRetirementVerdict(
  subject: StructuredHostRetirementSubject,
  options: RetirementVerdictOptions,
): StructuredHostRetirementVerdict {
  const passed: StructuredHostRetirementClause[] = [];
  for (const clause of STRUCTURED_HOST_RETIREMENT_CLAUSES) {
    const answer = CLAUSE_CHECKS[clause](subject, options);
    if (!answer.determined) return { retire: false, clause, reason: answer.why, undetermined: true };
    if (answer.value !== null) return { retire: false, clause, reason: answer.value };
    passed.push(clause);
  }
  /* Re-resolved rather than carried out of the loop: the same reader the
     `process-identity` clause used, so the identity the kill is fenced to is
     the identity the clause passed on. */
  const startIdentity = recordedStartIdentity(subject);
  if (!startIdentity.determined) {
    return { retire: false, clause: "process-identity", reason: startIdentity.why, undetermined: true };
  }
  return { retire: true, passed, startIdentity: startIdentity.value };
}

export interface StructuredHostRetirementReclaim {
  rssBytes: number;
  swapBytes: number;
  processes: number;
}

/** A flush settled as impossible because its owner died (`events-flushed`). */
export interface StructuredHostUnflushedEvents {
  /** The cursor the dead owner last persisted. */
  cursor: number;
  /** The ledger's durable tail when the host was retired. */
  tail: number;
  ownerPid: number;
  reason: string;
}

export interface StructuredHostRetirementRecord {
  reason?: "abandoned turn" | PipelineRetirementReason;
  /** Set when the host retired with events its dead owner never flushed. */
  unflushedEvents?: StructuredHostUnflushedEvents;
  key: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  sessionId: string;
  conversationId: string | null;
  title: string | null;
  role: string | null;
  stage: string | null;
  cwd: string;
  /** How long the transcript had been quiet when the sweep decided. */
  idleMs: number;
  /** The clauses that qualified this host, in the order they were checked. */
  passed: StructuredHostRetirementClause[];
  /** Set when the revoked-seat rule (#1245) is what let this host through, so
      a retirement seconds after a rotation is legible as the rotation
      finishing rather than as the idle threshold having been ignored. */
  seatRevoked?: true;
  /** How the tree was ended: through the runtime that held the host, by the
      signal ladder, or not at all because it had already exited. */
  via: Extract<StructuredHostTerminationOutcome, { ok: true }>["via"];
  pids: number[];
  reclaimed: StructuredHostRetirementReclaim;
  pss?: StructuredHostRetirementPss;
}

export interface StructuredHostRetirementRefusal {
  key: string;
  conversationId: string | null;
  clause: StructuredHostRetirementClause;
  reason: string;
  /** Set when the clause refused because its input could not be established.
      This is the audit's answer to "which clause could not be determined", and
      it is why an undetermined input is loud rather than silent: the host is
      kept, and the reason it was kept is the reader that failed. */
  undetermined?: true;
  /** Set when the host qualified on evaluation and stopped qualifying in the
      re-check taken one step before the signal — a turn that started, a seat
      that was taken, a message that arrived while earlier candidates in the
      same sweep were being terminated. */
  changed?: true;
  /** The flags a `no-active-flags` refusal read as activity, so a flag the
      classifier does not know is named in the record rather than found by
      reading the host's state (#2137). */
  flags?: string[];
}

export interface StructuredHostRetirementFailure {
  key: string;
  conversationId: string | null;
  error: string;
  remaining: number[];
}

export interface StructuredHostRetirementReport {
  version: 1;
  startedAt: string;
  finishedAt: string;
  idleHours: number;
  /** Hosts the sweep looked at. Zero is a real answer, and it is what
      distinguishes a sweep that found nothing from a sweep that never ran. */
  evaluated: number;
  /** Qualifying hosts left for the next tick by the per-sweep batch bound. */
  deferred: number;
  /** Why the sweep evaluated nothing at all: this process does not hold the
      structured hosts, so it can establish neither their live transports nor
      their ownership. Null when the sweep ran. */
  standDown: "rebinding" | "unbound" | null;
  retired: StructuredHostRetirementRecord[];
  refused: StructuredHostRetirementRefusal[];
  /** How many `no-active-flags` refusals each flag took part in. A flag on
      every refused host is the one to look at: an advertisement nobody named
      refuses every host that carries it, forever (#2137). */
  refusedByFlag: Record<string, number>;
  /** Proven live identities refused by the live-host predicate. Older reports
      omit this census; unverified identities are never counted as live. */
  liveRefused?: { count: number; byClause: Partial<Record<StructuredHostRetirementClause, number>> };
  failed: StructuredHostRetirementFailure[];
  unregisteredAgents?: UnregisteredAgentOutcome[];
  reclaimed: StructuredHostRetirementReclaim;
  /** Optional for reports persisted by earlier releases. */
  progress?: {
    beforeKey: string | null;
    afterKey: string | null;
    wrapped: boolean;
    candidates: number;
    /** Candidates still owed a turn past the continuation checkpoint. */
    unvisited: number;
    /** Registry age beyond the checkpoint; never kill authority. */
    oldestUnvisited: { key: string; updatedAt: string } | null;
  };
  gone?: { key: string; conversationId: string | null; process: ProcessIdentity; unflushedEvents?: StructuredHostUnflushedEvents }[];
  /** Scopes of exited hosts this sweep stopped, with the tasks they held. */
  scopesStopped?: StructuredHostRetirementLeftoverStop[];
  /** Agent scopes still holding processes after this sweep while their agent
      is gone or unrecorded, or holding an alarming number of tasks. */
  leftoverScopes?: AgentScopeLeftover[];
}

export interface StructuredHostRetirementLeftoverStop {
  key: string;
  conversationId: string | null;
  unit: string;
  /** pids.current before the stop; null when it could not be read. */
  tasks: number | null;
}

/**
 * The sweep's reads, every one of them injectable.
 *
 * Each reader that can fail to answer returns a {@link Determinable}: the
 * "unknown" shape is the seam's own contract, not something the sweep infers
 * from a null at the far end of it. A reader that cannot fail returns a plain
 * value, and that difference is the type telling the truth about the source.
 *
 * The sources behind these — `/proc`, the handoff queue, the seat store, the
 * event ledger, `stat` — each keep their own idiom for "I could not answer".
 * Each is translated exactly once, in the default reader below, and never
 * again: past this boundary there is one way to say unknown and one place that
 * decides what it means.
 */
type GoneHostReconciliation =
  | { status: "gone" }
  | { status: "changed"; reason: string; clause?: StructuredHostRetirementClause }
  | { status: "failed"; reason: string };

export interface StructuredHostRetirementDependencies {
  signal?: AbortSignal;
  onStep?: (step: string) => void;
  requireAgentState?: boolean;
  publicationState?: () => "ready" | "rebinding" | "unbound";
  snapshot?: () => RegistryFile;
  /** Undetermined when the queue could not be read: silence is not a drained
      queue, and reading it as one strands the message it still holds. */
  handoffRows?: () => Determinable<readonly HandoffRow[]>;
  handoffHasPending?: (conversationId: string) => Determinable<boolean>;
  durableEventTail?: (sessionId: string) => Determinable<number>;
  realtimeBound?: (conversationId: string) => Determinable<boolean>;
  /** Undetermined when the durable seat store could not be established — the
      sweep refuses rather than reading silence as "no seats". */
  orchestratorSeatConversations?: () => Determinable<ReadonlySet<string>>;
  /** The other half of the same store: seats whose authority has been revoked
      (#1245). Undetermined on the same terms, and for the same reason. */
  revokedSeatConversations?: () => Determinable<ReadonlySet<string>>;
  /** A determined `null` is a transcript that is genuinely not there; an
      unreadable path is undetermined. */
  transcriptStat?: (pathname: string) => Determinable<{ mtimeMs: number } | null>;
  processIdentity?: (pid: number) => Determinable<string>;
  pidAlive?: (pid: number) => Determinable<boolean>;
  /** Scope observation on the gone path. An unreadable scope retains its
      custody; a loaded one is stopped only through `stopScope`. */
  scopeLoadState?: (scope: AgentScopeIdentity) => Promise<string>;
  /** Stops a gone host's still-loaded scope once the retirement verdict passes
      for its row. Production uses the systemd stop; a caller that supplies its
      own `snapshot` and no `stopScope` never stops a scope. */
  stopScope?: typeof stopAgentScope;
  /** Tasks the scope holds, for the report; the kernel's pids.current by default. */
  scopeTasks?: (scope: AgentScopeIdentity) => number | null;
  /** Pids a kept scope holds, named in its refusal; the scope's cgroup by
      default. A caller with its own `snapshot` and no reader names none. */
  scopeProcesses?: (scope: AgentScopeIdentity) => Promise<number[]>;
  /** The registry file whose released scopes this sweep accounts for; the
      serving registry's by default, none with an injected `snapshot`. */
  releasedScopesOf?: string;
  /** Agent scopes the kernel shows now; production scans the agent slices.
      A caller that supplies its own `snapshot` and none of these scans nothing. */
  agentScopes?: () => readonly AgentScopeObservation[];
  reconcileGone?: (entry: RegistryFile["entries"][string]) => Promise<GoneHostReconciliation>;
  readCursor?: () => string | null;
  writeCursor?: (afterKey: string | null) => void;
  treePss?: (pids: readonly number[]) => StructuredHostRetirementPss | Promise<StructuredHostRetirementPss>;
  bootEpoch?: () => Determinable<string>;
  processMemory?: (pids: Iterable<number>) => Map<number, ProcessMemory>;
  ppidMap?: () => Map<number, number>;
  owned?: (key: SessionKey) => boolean;
  /** Liveness of the recorded owner; the agent state's own check by default. */
  ownerProcess?: (identity: ProcessIdentity) => "alive" | "dead" | "unverified";
  terminate?: (ref: StructuredHostKillRef) => Promise<StructuredHostTerminationOutcome>;
  record?: (report: StructuredHostRetirementReport) => void;
  now?: () => number;
  idleMs?: number;
  orphanIdleMs?: number;
  graceMs?: number;
  batch?: number;
}

/** Idle threshold for the automatic sweep, or null when the operator has
    turned it off with `LLV_HOST_RETIREMENT_IDLE_HOURS=0`. */
export function structuredHostRetirementIdleMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
  defaultHours = DEFAULT_RETIREMENT_IDLE_HOURS,
): number | null {
  const raw = env.LLV_HOST_RETIREMENT_IDLE_HOURS;
  if (raw === undefined || raw.trim() === "") return defaultHours * 3_600_000;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0) {
    console.warn(`[host retirement] LLV_HOST_RETIREMENT_IDLE_HOURS is not a duration; using ${defaultHours}h`);
    return defaultHours * 3_600_000;
  }
  return hours === 0 ? null : hours * 3_600_000;
}

export function structuredHostRetirementGraceMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  /* Unset and blank are the same statement — "the operator said nothing" —
     and `Number("")` is 0, which would silently mean "escalate to SIGKILL
     immediately" and lose the graceful window the default exists for. */
  const raw = env.LLV_HOST_RETIREMENT_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_RETIREMENT_GRACE_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_RETIREMENT_GRACE_MS;
  return Math.min(value, MAX_RETIREMENT_GRACE_MS);
}

/**
 * The transcript the resume would read, or the reason its state is unknown.
 *
 * A transcript that is genuinely gone is an established fact and refuses at
 * `resumable`; a path that could not be read — a permission error, an
 * unreachable mount — is not the same fact, and collapsing the two would let a
 * transient read error present as "this conversation has no history left".
 */
function transcriptStat(pathname: string): Determinable<{ mtimeMs: number } | null> {
  try {
    const stats = fs.statSync(pathname);
    return determined(stats.isFile() ? { mtimeMs: stats.mtimeMs } : null);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? determined(null)
      : undetermined(`the transcript could not be read (${code ?? "unknown"})`);
  }
}

/**
 * Conversations a live voice call or a hosted realtime thread is bound to.
 *
 * Both ledgers are process-scoped, because both describe a transport that does
 * not survive the Viewer — which is exactly why this can only be read from the
 * process that holds the hosts. Asked anywhere else it does not answer "no
 * call", it answers nothing, and null is what the predicate refuses on.
 */
function defaultRealtimeBound(conversationId: string): Determinable<boolean> {
  try {
    if (realtimeBoundConversationIds().has(conversationId)) return determined(true);
    const host = structuredDeliveryHostForConversation(conversationId) as
      { currentRealtimeSessionId?: () => string | null } | null;
    return determined(typeof host?.currentRealtimeSessionId === "function"
      ? host.currentRealtimeSessionId() !== null
      : false);
  } catch (error) {
    return undetermined(`the realtime binding could not be read: ${safeReason(error)}`);
  }
}

/**
 * Conversations holding a live orchestrator seat, or null when the durable seat
 * store could not be established.
 *
 * The reader the authority path uses answers an unreadable file as an EMPTY
 * one, because authority fails closed on an absent seat. Here the same silence
 * would mean the opposite — every live orchestrator reads as seat-free, and an
 * orchestrator is precisely the host that sits quiet for hours between operator
 * messages, so it passes every other clause. This reads the source that can
 * still say "unknown", and unknown refuses.
 */
function defaultOrchestratorSeatConversations(): Determinable<ReadonlySet<string>> {
  let seats: Set<string>;
  try {
    const active = activeOrchestratorSeatsOrUnknown();
    if (active === null) return undetermined("the orchestrator seat store could not be established");
    const resolveAlias = registryConversationAlias();
    seats = new Set(active.flatMap((seat) => (seat.conversationId ? [resolveAlias(seat.conversationId)] : [])));
  } catch (error) {
    return undetermined(`the orchestrator seat store could not be read: ${safeReason(error)}`);
  }
  return determined(seats);
}

/**
 * A raw conversation id mapped onto the identity the registry canonicalized it
 * to, for the two durable seat reads either side of it.
 *
 * Both are joined against `conversation.id` from the registry snapshot, which
 * IS canonical; the seat file keeps whatever id each row was written with. A
 * migration between the two is enough to make a revoked seat read as live —
 * the sweep would then refuse it forever, which is the exact failure #1245
 * exists to end — so the join resolves through the same aliasing the authority
 * resolver takes from its sources.
 */
function registryConversationAlias(): (conversationId: string) => string {
  const registry = agentRegistry();
  return (conversationId) => registry.canonicalConversationId(conversationId as `conversation_${string}`);
}

/**
 * Conversations whose seat authority the durable store has ended, or null when
 * that store could not be established.
 *
 * Read separately from the live seats above, and unknown here refuses exactly
 * as unknown there does: the two answers combine in {@link seatStanding}, and a
 * silence read as "revoked by nobody" would keep a rotated-away orchestrator
 * alive, while a silence read as "revoked" would retire a seated one. Neither
 * is a guess this may make, so it does not.
 */
function defaultRevokedSeatConversations(): Determinable<ReadonlySet<string>> {
  let revoked: ReturnType<typeof revokedOrchestratorSeatConversationsOrUnknown>;
  try {
    revoked = revokedOrchestratorSeatConversationsOrUnknown(registryConversationAlias());
  } catch (error) {
    return undetermined(`the orchestrator revocation record could not be read: ${safeReason(error)}`);
  }
  return revoked === null
    ? undetermined("the orchestrator revocation record could not be established")
    : determined(revoked);
}

/** An error reduced to something an audit line can carry. */
function safeReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function atomicWrite(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  writeJsonDurably(filename, value);
}

/**
 * What the journal keeps from one sweep.
 *
 * Every action is kept whole — which host, why it qualified, what it
 * reclaimed — while refusals are kept as a count per clause, and the
 * `no-active-flags` ones also as a count per flag. A machine holding
 * 65 hosts refuses 65 times a minute, and writing each of those out in full
 * would push the actions that matter out of a rotated journal within hours. The
 * last sweep's refusals stay in full in the report file beside it.
 *
 * Clauses that could not be DETERMINED are counted separately, because the two
 * mean opposite things about the machine: a refusal is the predicate working,
 * an undetermined clause is a reader that stopped answering, and a ledger,
 * queue or seat store that has gone quiet would otherwise hide inside a
 * refusal count that looks entirely healthy.
 */
export function structuredHostRetirementJournalRecord(
  report: StructuredHostRetirementReport,
): Omit<StructuredHostRetirementReport, "refused"> & {
  refusedByClause: Record<string, number>;
  undeterminedByClause: Record<string, number>;
} {
  const { refused, ...rest } = report;
  const refusedByClause: Record<string, number> = {};
  const undeterminedByClause: Record<string, number> = {};
  for (const item of refused) {
    refusedByClause[item.clause] = (refusedByClause[item.clause] ?? 0) + 1;
    if (item.undetermined) undeterminedByClause[item.clause] = (undeterminedByClause[item.clause] ?? 0) + 1;
  }
  return { ...rest, refusedByClause, undeterminedByClause };
}

/**
 * The audit trail. Every sweep appends a journal record whether or not it
 * retired anything — a sweep that found nothing must be distinguishable from a
 * sweep that never ran — and the console only speaks when the sweep acted, so
 * a machine holding live agent sessions is not narrated at once a minute.
 */
function recordRetirementReport(report: StructuredHostRetirementReport): void {
  try {
    atomicWrite(REPORT_FILE(), report);
  } catch (error) {
    console.error("[host retirement] report could not be written", error);
  }
  try {
    const filename = JOURNAL_FILE();
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(filename).size > JOURNAL_ROTATE_BYTES) fs.renameSync(filename, `${filename}.1`);
    } catch { /* first write */ }
    fs.appendFileSync(filename, `${JSON.stringify(structuredHostRetirementJournalRecord(report))}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.error("[host retirement] journal could not be appended", error);
  }
  for (const retired of report.retired) {
    const why = (retired.reason ? `, ${retired.reason}` : retired.seatRevoked ? ", revoked seat" : "")
      + (retired.unflushedEvents ? `, ${retired.unflushedEvents.reason}` : "");
    console.warn(`[host retirement] retired ${retired.key} (${retired.role ?? "no role"}, idle ${Math.round(retired.idleMs / 60_000)}m${why}) via ${retired.via}: ${retired.reclaimed.processes} process(es), ${Math.round(retired.reclaimed.rssBytes / 1_048_576)} MiB resident + ${Math.round(retired.reclaimed.swapBytes / 1_048_576)} MiB swapped reclaimed`);
  }
  for (const failure of report.failed) {
    console.warn(`[host retirement] failed ${failure.key}: ${failure.error}`);
  }
  for (const stopped of report.scopesStopped ?? []) {
    console.warn(`[host retirement] stopped ${stopped.unit} of exited host ${stopped.key}: ${stopped.tasks ?? "unknown"} task(s) left behind`);
  }
  for (const leftover of report.leftoverScopes ?? []) {
    console.warn(`[host retirement] agent scope ${leftover.unit} holds ${leftover.tasks} task(s) (${leftover.reason}${leftover.key ? `, ${leftover.key}` : ""})`);
  }
  /* One aggregated line, not one per host: a broken seat store or ledger makes
     every candidate undetermined at once, and the operator needs the clause
     named, not the population enumerated once every five minutes. */
  const clauses = Object.entries(structuredHostRetirementJournalRecord(report).undeterminedByClause);
  if (clauses.length > 0) {
    const named = clauses.map(([clause, count]) => `${clause} (${count})`).join(", ");
    const example = report.refused.find((item) => item.undetermined)?.reason ?? "";
    console.warn(`[host retirement] kept hosts whose clauses could not be determined: ${named} — ${example}`);
  }
}

/**
 * Per-sweep counts of the work a key still owes, indexed once instead of
 * rescanned per host: with 512 hosts and a registry holding every receipt the
 * machine has ever issued, a per-host scan is quadratic on a pass that runs
 * once a minute.
 *
 * A row is counted under exactly one token — its session key when it names one,
 * its conversation otherwise — so a candidate that sums both tokens never
 * double-counts the same row.
 */
class RetirementWorkIndex {
  private readonly counts = new Map<string, number>();

  private add(token: string | null): void {
    if (token !== null) this.counts.set(token, (this.counts.get(token) ?? 0) + 1);
  }

  addKey(keyId: string): void { this.add(`key:${keyId}`); }
  addConversation(conversationId: string | null): void {
    this.add(conversationId === null ? null : `conv:${conversationId}`);
  }

  count(keyId: string, conversationId: string | null): number {
    return (this.counts.get(`key:${keyId}`) ?? 0)
      + (conversationId === null ? 0 : this.counts.get(`conv:${conversationId}`) ?? 0);
  }
}

/**
 * Messages a key still owes a delivery for. Two durable places hold them and
 * both are the same clause: the handoff queue's own rows, and the registry's
 * held deliveries — a message accepted for a conversation whose host had not
 * taken it yet. Retiring under either strands the message.
 *
 * What blocks is an UNDELIVERED entry, in every status. A row's status
 * describes where its ownership transfer stands, not whether a message is
 * outstanding: `collectHandoffCandidates` enqueues one row per hosted
 * conversation and a claim leaves an idle-turn row `claimed` until the next
 * hand-over, so a status test would refuse the entire hosted population the
 * moment the queue had a writer. The unreplayed pending delivery is the thing
 * a retirement would strand, so that is the whole test.
 */
function undeliveredHandoffIndex(
  rows: Determinable<readonly HandoffRow[]>,
  file: RegistryFile,
): Determinable<RetirementWorkIndex> {
  /* A queue that could not be read is not a drained one. The registry's held
     deliveries would still be readable here, and counting only those would
     produce a confident zero for a key whose queued message is sitting in the
     source that failed. */
  return mapDeterminable(rows, (readable) => {
    const index = new RetirementWorkIndex();
    const addConversations = (origin: Parameters<typeof resolveConversationAlias>[1], runtime?: typeof origin) => {
      const canonicalOrigin = retirementConversation(file, origin);
      const canonicalRuntime = runtime && retirementConversation(file, runtime);
      index.addConversation(canonicalOrigin);
      if (canonicalRuntime && canonicalRuntime !== canonicalOrigin) index.addConversation(canonicalRuntime);
    };
    for (const row of readable) {
      const replayed = new Set(row.replayedDeliveryIds ?? []);
      if (!(row.pendingDeliveries ?? []).some((delivery) => !replayed.has(delivery.deliveryId))) continue;
      if (row.engine === "claude" || row.engine === "codex" || row.engine === "copilot" || row.engine === "antigravity") index.addKey(`${row.engine}:${row.engineSessionId}`);
      else index.addConversation(row.conversationId);
    }
    for (const delivery of registryRowsMatching(file, "heldDeliveries", "state", OPEN_RETIREMENT_DELIVERIES)) {
      addConversations(delivery.conversationId, delivery.runtimeConversationId);
    }
    for (const owner of registryRowsMatching(file, "deliveryOperationOwners", "custodyState", "pending")) {
      if (!owner.terminalState) addConversations(owner.conversationId, owner.runtimeConversationId);
    }
    return index;
  });
}

function retirementConversation(file: RegistryFile, id: RegistryFile["conversations"][string]["id"]) {
  return file.conversationAliases ? resolveConversationAlias(file, id) : id;
}

/** Spawn receipts that named a key or its conversation and have not settled.
    Recent receipts protect the launch. Old receipts no longer block by
    themselves; the delivery and other live-work clauses still protect work
    that remains unfinished. */
function openOperationIndex(file: RegistryFile, nowMs: number): RetirementWorkIndex {
  const index = new RetirementWorkIndex();
  for (const receipt of registryRowsMatching(file, "receipts", "state", OPEN_SPAWN_RECEIPTS)) {
    if (TERMINAL_RECEIPT_STATES.has(receipt.state)) continue;
    if (receiptAbandoned(receipt.createdAt, nowMs)) continue;
    if (receipt.key !== null) index.addKey(sessionKeyId(receipt.key));
    else index.addConversation(receipt.conversationId);
  }
  return index;
}

/**
 * Everything one evaluation of the predicate needs that comes out of durable
 * state, indexed once. Rebuilt whenever the sweep re-reads, because a re-check
 * whose queue and receipts come from the planning pass would re-check nothing.
 */
interface RetirementInputs {
  nowMs: number;
  requireAgentState: boolean;
  file: RegistryFile;
  conversationsBySession: Map<string, RegistryFile["conversations"][string]>;
  undelivered: Determinable<RetirementWorkIndex>;
  openOperations: RetirementWorkIndex;
  /** The seat file is one read per pass, not one per host: a candidate list is
      bounded but not small, and this is a file. Undetermined when it could not
      be read at all, which is a refusal rather than an empty set. */
  seatConversations: Determinable<ReadonlySet<string>>;
  /** Revoked seats, on the same terms and from the same pass. */
  revokedConversations: Determinable<ReadonlySet<string>>;
}

/** Per-host facts that come from a durable read the whole pass shares. */
interface RetirementSources {
  requireAgentState?: boolean;
  snapshot: () => RegistryFile;
  handoffRows: () => Determinable<readonly HandoffRow[]>;
  seatConversations: () => Determinable<ReadonlySet<string>>;
  revokedConversations: () => Determinable<ReadonlySet<string>>;
}

function retirementInputs(sources: RetirementSources, nowMs: number, keys: readonly string[]): RetirementInputs {
  const file = sources.snapshot();
  const conversationsBySession = new Map<string, RegistryFile["conversations"][string]>();
  for (const key of keys) {
    if (!file.entries[key]) continue;
    // The indexed selector preserves collection order. The complete reader's
    // last matching conversation wins, even when generations overlap.
    const conversation = registryConversationsForEntryKey(file, key).at(-1);
    if (conversation) conversationsBySession.set(key, conversation);
  }
  return {
    nowMs,
    requireAgentState: sources.requireAgentState ?? false,
    file,
    conversationsBySession,
    undelivered: undeliveredHandoffIndex(sources.handoffRows(), file),
    openOperations: openOperationIndex(file, nowMs),
    seatConversations: sources.seatConversations(),
    revokedConversations: sources.revokedConversations(),
  };
}

/** The live facts the predicate reads off the machine rather than out of a
    durable store. Every one is re-read on the re-check, because every one of
    them can change under it. */
interface RetirementReaders {
  pipelineStanding: (target: RetirementTarget) => Determinable<PipelineRetirementStanding>;
  durableEventTail: (sessionId: string) => Determinable<number>;
  realtimeBound: (conversationId: string) => Determinable<boolean>;
  transcriptStat: (pathname: string) => Determinable<{ mtimeMs: number } | null>;
  processIdentity: (pid: number) => Determinable<string>;
  bootEpoch: () => Determinable<string>;
  ownerProcess: (identity: ProcessIdentity) => "alive" | "dead" | "unverified";
  ownedHere: (key: SessionKey) => boolean;
}

/** The recorded owner when it is proven dead, the reading #4095 already uses
    for an absent owner: a start identity bound to its boot domain, so a reused
    pid reads as dead and a legacy claim without a boot domain stays
    unverified. A host this process still holds has a live writer whatever the
    stale claim says. */
function deadRecordedOwner(entry: RegistryFile["entries"][string], readers: RetirementReaders): ProcessIdentity | undefined {
  const owner = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
  if (!owner || readers.ownedHere(entry.key)) return undefined;
  return readers.ownerProcess(owner) === "dead" ? owner : undefined;
}

/** Candidate rows: registry-recorded structured hosts only. */
function retirementCandidates(file: RegistryFile) {
  return registryLivenessRows(file).entries
    .filter((entry) => Boolean(recordedScopeProcess(entry.structuredHost))
      && (entry.key.engine === "claude" || entry.key.engine === "codex" || entry.key.engine === "copilot" || entry.key.engine === "antigravity"))
    .sort((left, right) => {
      const a = sessionKeyId(left.key), b = sessionKeyId(right.key);
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

/**
 * Where this conversation stands with the orchestrator seat, or unknown when
 * that cannot be established.
 *
 * A registry orchestrator membership is durable evidence that a seat was HELD.
 * The seat store is the live authority on whether it still is, so when it
 * cannot be read a conversation with no membership row is unknown — never free.
 *
 * The revocation record is asked only of a conversation that has seat evidence
 * at all, and that ordering is the whole point: nothing can revoke a seat an
 * ordinary host never held, so an unreadable revocation record costs those
 * hosts nothing, and the one host it can decide is the one whose answer
 * matters.
 *
 * `conversationId` is the registry's canonical id, and both sets are keyed the
 * same way (see {@link registryConversationAlias}) — a raw seat-file id on
 * either side would miss the join for a migrated identity.
 */
function seatStanding(
  conversationId: string,
  memberships: readonly { kind: string }[],
  seatConversations: Determinable<ReadonlySet<string>>,
  revokedConversations: Determinable<ReadonlySet<string>>,
): Determinable<StructuredHostSeatStanding> {
  const held: Determinable<boolean> = memberships.some((membership) => membership.kind === "orchestrator")
    ? determined(true)
    : mapDeterminable(seatConversations, (seats) => seats.has(conversationId));
  if (!held.determined) return held;
  if (!held.value) return determined("none");
  return mapDeterminable(revokedConversations,
    (revoked) => (revoked.has(conversationId) ? "revoked" : "live"));
}

/** A capture adds stop custody without reopening the native turn.
 * Keep the global whole-entry CAS revision intact and admit only these three
 * fields when reusing this sweep's already verified central evidence. */
function sameRetirementEvidence(
  entry: RegistryFile["entries"][string],
  original: RegistryFile["entries"][string],
): boolean {
  const inputs = (value: typeof entry) => {
    const { updatedAt: _updated, structuredTerminationSurvivors: _survivors,
      structuredTerminationCaptureId: _capture, ...rest } = value;
    return rest;
  };
  return isDeepStrictEqual(inputs(entry), inputs(original));
}

/** Read only this tree, including children spawned by non-leader threads.
 * Unknown children and commands protect work. Only the shipped MCP entry
 * points are exempt; children of those servers are still checked themselves.
 * Re-run at every authorization boundary, alongside owner/transcript checks.
 */
export function treeHasOnlyMcpChildren(identity: ProcessIdentity, captured?: readonly ProcessIdentity[]): boolean {
  if (process.platform !== "linux") return false;
  const status = observeAgentProcess(identity);
  if (status === "unverified" || status === "dead" && !captured) return false;
  const pending = status === "alive" ? [identity] : [];
  // After the ladder ends the root, detached children remain bound to the
  // original captured identities. Never recapture a reused PID as our child.
  for (const child of captured ?? []) {
    if (child.pid === identity.pid) continue;
    const childStatus = observeAgentProcess(child);
    if (childStatus === "unverified") return false;
    if (childStatus === "alive") pending.push(child);
  }
  const visited = new Set<number>();
  let taskReads = 0;
  try {
    while (pending.length) {
      const member = pending.pop()!;
      const pid = member.pid;
      if (visited.has(pid)) continue;
      if (visited.size >= 512) return false;
      visited.add(pid);
      const memberStatus = observeAgentProcess(member);
      if (memberStatus === "dead") continue;
      if (memberStatus !== "alive") return false;
      try {
        if (pid !== identity.pid) {
          const argv = procBackend.readArgv(pid);
          if (!trustedMcpCommand(argv)) {
            if (observeAgentProcess(member) === "dead") continue;
            return false;
          }
        }
        for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
          if (++taskReads > 4096) return false;
          const children = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim();
          if (children) for (const child of children.split(/\s+/)) {
            const childPid = Number(child);
            if (!Number.isSafeInteger(childPid) || childPid <= 0 || pending.length >= 512) return false;
            pending.push(captureProcessIdentity(childPid));
          }
        }
      } catch {
        // Exit during a proc read is safe only for this recorded identity.
        // Captured members continue to be checked after the root disappears.
        if (observeAgentProcess(member) !== "dead") return false;
      }
    }
    const finalStatus = observeAgentProcess(identity);
    return finalStatus === "alive" || finalStatus === "dead" && captured !== undefined;
  } catch { return false; }
}

function retirementSubject(
  entry: RegistryFile["entries"][string],
  inputs: RetirementInputs,
  readers: RetirementReaders,
  proof?: RegistryFile["entries"][string],
): StructuredHostRetirementSubject {
  const columns = entry.structuredHost!;
  const hostProcess = recordedScopeProcess(columns)!;
  const key = entry.key;
  const keyId = sessionKeyId(key);
  const conversation = inputs.conversationsBySession.get(keyId) ?? null;
  const conversationId = conversation?.id ?? null;
  const memberships = conversation ? inputs.file.memberships[conversation.id] ?? [] : [];
  const pipeline = memberships.find((membership) => membership.kind === "pipeline") ?? null;
  const generation = conversation?.generations.find((candidate) => candidate.id === key.sessionId) ?? null;
  const launchId = entry.structuredHostOperationId ?? null;
  const launchReceipt = launchId === null ? null : inputs.file.receipts[launchId] ?? null;
  const canonicalId = conversationId && retirementConversation(inputs.file, conversationId);
  let pipelineStanding = readers.pipelineStanding({
    conversations: canonicalId ? conversationIdsResolvingTo(inputs.file, canonicalId) : [],
    engine: key.engine, sessionId: key.sessionId, agentPath: entry.artifactPath, launchId,
  });
  const finishedStage = qualifiesForPipelineWaiver(pipelineStanding);

  const central = cachedAgentObservation(subjectId(entry))
    ?? inputs.file.agentStates?.[subjectId(entry)]
    ?? (entry.key.engine === "antigravity" ? readAgentProjection(agentRegistry(), subjectId(entry)) : undefined);
  let centralSettled: boolean | null = null;
  let abandonedTurn = false;
  let openNativeTurnId: string | null = null;
  let codexTurnLedger: string | undefined;
  let currentAttention: readonly string[] | null = null;
  let centralWhy = central ? "central registry revision changed" : "central projection unavailable";
  const retainedProof = proof && central?.facts.revision === entryRevision(proof)
    && sameRetirementEvidence(entry, proof);
  if (central && (central.facts.revision === entryRevision(entry) || retainedProof)) {
    const facts = central.facts;
    // A missing boundary can describe abandoned work on an ownerless active
    // row. An oversized idle checkpoint must acquire actual settlement proof.
    const unknownBySize = entry.key.engine === "codex" && !facts.turn.determined && NATIVE_SIZE_REFUSALS.has(facts.turn.why)
      && facts.turn.evidence.source === "native-transcript";
    const oversizedIdle = unknownBySize && entry.status === "idle" && columns.activeTurnRef === null;
    const ledger = entry.key.engine === "codex" && facts.turn.determined && facts.turn.evidence.source === "operation-ledger"
      ? facts.turn.evidence.ref : undefined;
    if ((facts.turn.determined || unknownBySize) && facts.transcript.determined && facts.owner.determined && facts.attention.determined && facts.obligations.determined) {
      try {
        const owner = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
        const ownerValid = facts.owner.value === "held" ? hasStructuredDeliveryHost(entry.key)
          : facts.owner.value === "absent" && (entry.claimOwner === null || owner !== null && observeAgentProcess(owner) === "dead");
        if (ledger !== undefined && (entry.status !== "idle" || columns.activeTurnRef !== null || hostTurnRecordIdentity(key.sessionId) !== ledger)) {
          centralWhy = "Codex host ledger settlement changed";
        } else if (ownerValid && fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })) === facts.transcript.value.signature) {
          codexTurnLedger = ledger;
          const memory = conversationId ? structuredDeliveryHostForConversation(conversationId)?.agentStateMemory?.() : null;
          const turnOpen = facts.turn.determined ? facts.turn.value.state === "open" : null;
          if (facts.turn.determined && facts.turn.value.state === "open") openNativeTurnId = facts.turn.value.nativeId;
          centralSettled = turnOpen === false
            && !facts.obligations.value.some(obligation => obligation.startsWith("background:"))
            && (!memory || memory.activeTurnRef === null);
          currentAttention = memory?.pendingAttention ?? facts.attention.value;
          // Between passes the conversation can reopen without changing
          // the entry or the transcript. A terminal observation cannot
          // overrule newer work or a host still flushing its turn.
          if (conversation?.generations.at(-1)?.id === key.sessionId
            && conversation.turn.state === "busy" && turnOpen === false
            && central.busyConversationRevision !== conversationRevision(inputs.file, entry)) {
            centralSettled = false;
          }
          if (memory?.terminalPending) { centralSettled = null; centralWhy = "turn settlement pending"; }
          if (memory?.attentionUnverified) { centralSettled = null; centralWhy = "current attention cannot be verified"; }
          if (centralSettled === false && turnOpen !== false && !oversizedIdle && facts.owner.value === "absent"
            && facts.obligations.value.length === 0 && currentAttention.length === 0
            && inputs.nowMs - facts.transcript.value.mtimeMs >= AGENT_STATE_POLICY.abandonedTurnMs
            && treeHasOnlyMcpChildren(hostProcess, retainedProof ? entry.structuredTerminationSurvivors : undefined)) {
            abandonedTurn = true;
            centralSettled = true;
          }
          if (finishedStage && (abandonedTurn || facts.turn.determined && facts.turn.value.state === "absent")) {
            pipelineStanding = determined(null);
          }
          // Otherwise a turn unknown by size stays unknown, never busy.
          if (!memory && !abandonedTurn && !facts.turn.determined) { centralSettled = null; centralWhy = facts.turn.why; }
        } else centralWhy = "central owner or transcript evidence changed";
      } catch { centralWhy = "central transcript identity unavailable"; }
    } else centralWhy = "central turn, transcript or ownership unverified";
  }

  return {
    pipelineStanding,
    key,
    keyId,
    conversationId,
    title: generation?.launchProfile.title ?? null,
    role: conversation?.agentRole ?? pipeline?.role ?? generation?.launchProfile.role ?? null,
    stage: pipeline?.stageId ?? pipeline?.slot ?? null,
    cwd: entry.cwd || generation?.launchProfile.cwd || "",
    transcriptPath: entry.artifactPath || "",
    process: hostProcess,
    scope: recordedAgentScope(columns),
    observedProcessDead: !procBackend.pidAlive(hostProcess.pid),
    status: centralSettled === true ? "idle" : entry.status,
    activeTurnRef: centralSettled === true ? null : openNativeTurnId ?? columns.activeTurnRef,
    turnBusy: !central && inputs.requireAgentState ? undetermined("central agent state is unavailable") : central ? centralSettled === null ? undetermined(centralWhy) : determined(!centralSettled) : conversation === null
      ? undetermined("no conversation record establishes this host's turn state")
      : conversation.turn.state === "unknown"
        ? undetermined("the conversation's turn state is unknown")
        : determined(conversation.turn.state === "busy"),
    pendingAttention: currentAttention ?? columns.pendingAttention,
    activeFlags: columns.activeFlags,
    pendingAction: entry.pendingAction,
    structuredHostOperationId: launchId,
    structuredHostOperationReceiptState: launchReceipt?.state ?? null,
    nativeTurnSettled: centralSettled === true && central?.facts.turn.determined === true
      && central.facts.turn.value.state === "closed" && (central.facts.turn.evidence.source === "native-transcript" || codexTurnLedger !== undefined)
      && central.facts.obligations.determined && central.facts.obligations.value.length === 0,
    ...(codexTurnLedger === undefined ? {} : { codexTurnLedger }),
    abandonedTurn,
    structuredHostOperationReceiptAbandoned: launchReceipt !== null
      && receiptAbandoned(launchReceipt.createdAt, inputs.nowMs),
    undeliveredHandoffEntries: mapDeterminable(inputs.undelivered,
      (index) => index.count(keyId, canonicalId)),
    openOperations: inputs.openOperations.count(keyId, conversationId),
    eventCursor: columns.eventCursor,
    durableEventTail: readers.durableEventTail(key.sessionId),
    deadOwner: deadRecordedOwner(entry, readers),
    realtimeBound: conversationId === null
      ? undetermined("the host names no conversation, so no realtime binding can be looked up")
      : readers.realtimeBound(conversationId),
    seat: conversation === null
      ? undetermined("no conversation record establishes whether this host holds a seat")
      : seatStanding(conversation.id, memberships, inputs.seatConversations, inputs.revokedConversations),
    transcriptFile: entry.artifactPath
      ? readers.transcriptStat(entry.artifactPath)
      : determined(null),
    observedStartIdentity: readers.processIdentity(hostProcess.pid),
    observedBootEpoch: readers.bootEpoch(),
  };
}

/**
 * Hands a fact to the interactive kill gate in the shape that gate speaks.
 *
 * `structuredHostKillRefusal` has its own "unknown", a null, and it refuses on
 * one exactly as this predicate does — so an undetermined fact crossing as null
 * is fail-closed on the far side too. Both of these are determined by the time
 * a subject qualifies; this keeps the conversion total without a cast.
 */
function killRefFact<T>(input: Determinable<T>): T | null {
  return input.determined ? input.value : null;
}

/** The transcript time a qualified subject was measured against. Determined and
    present by construction — every clause has already passed — so the fallback
    is a type narrowing rather than a decision. */
function qualifiedTranscriptMtimeMs(subject: StructuredHostRetirementSubject): number | null {
  return subject.transcriptFile.determined ? subject.transcriptFile.value?.mtimeMs ?? null : null;
}

function needsPipelineWaiver(subject: StructuredHostRetirementSubject, at: number, idleMs: number): boolean {
  const mtime = qualifiedTranscriptMtimeMs(subject);
  return mtime !== null && at - mtime < idleMs && !seatWasRevoked(subject)
    && qualifiesForPipelineWaiver(subject.pipelineStanding);
}

/**
 * One pass over every structured host the registry records.
 *
 * Only recorded hosts are candidates. A process the scan finds with no registry
 * row behind it has no conversation, no cursor and no queue to check, so the
 * predicate cannot be applied to it at all — and a sweep that killed what it
 * could not evaluate would be the failure mode this exists to prevent. The
 * runtime container, its supervisors and the Viewer's own chain are never
 * recorded as structured hosts, and {@link terminateStructuredHostTree} refuses
 * the Viewer's own ancestry a second time.
 *
 * Two things about WHERE and WHEN this runs are load-bearing:
 *
 * - **It runs only in the process that holds the hosts.** A voice binding, a
 *   hosted realtime thread and host ownership all live in that process and
 *   nowhere else. Asked from any other process they do not answer "none", they
 *   answer nothing — so a sweep there would read a bound call as unbound and
 *   an owned host as orphaned, skip the graceful lifecycle shutdown entirely
 *   and go straight to signals. `publicationState` is that fence, and it is
 *   checked before a single candidate is read.
 * - **A qualification is re-proved one step before the signal.** The batch
 *   ahead of a candidate may spend a grace ladder each, so its clauses can be
 *   a minute or more old by the time its turn comes. Every volatile fact is
 *   re-read from durable state and from the machine, and a host that stopped
 *   qualifying is reported with the clause that changed instead of killed.
 */
/** Records one refusal, naming and counting the flags when the clause that
    refused is `no-active-flags`. */
function refuse(
  report: StructuredHostRetirementReport,
  subject: StructuredHostRetirementSubject,
  verdict: Extract<StructuredHostRetirementVerdict, { retire: false }>,
  changed: boolean,
  live = false,
): void {
  if (live && report.liveRefused) {
    report.liveRefused.count++;
    report.liveRefused.byClause[verdict.clause] = (report.liveRefused.byClause[verdict.clause] ?? 0) + 1;
  }
  const flags = verdict.clause === "no-active-flags" ? blockingHostActivityFlags(subject.activeFlags) : [];
  for (const flag of flags) report.refusedByFlag[flag] = (report.refusedByFlag[flag] ?? 0) + 1;
  report.refused.push({
    key: subject.keyId,
    conversationId: subject.conversationId,
    clause: verdict.clause,
    reason: verdict.reason,
    ...(verdict.undetermined ? { undetermined: true as const } : {}),
    ...(changed ? { changed: true as const } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  });
}

export async function runStructuredHostRetirementSweep(
  dependencies: StructuredHostRetirementDependencies = {},
): Promise<StructuredHostRetirementReport> {
  // A census can be between two subjects. Missing or changed evidence
  // refuses that subject alone. Never join the serving reconciler here.
  const { signal, onStep } = dependencies;
  signal?.throwIfAborted();
  const now = dependencies.now ?? Date.now;
  const startedAtMs = now();
  /* An off switch must never read as "retire anything idle at all": a direct
     caller with the sweep disabled still gets the conservative interval. */
  const idleMs = dependencies.idleMs
    ?? structuredHostRetirementIdleMs()
    ?? DEFAULT_RETIREMENT_IDLE_HOURS * 3_600_000;
  const orphanIdleMs = dependencies.orphanIdleMs ?? dependencies.idleMs
    ?? structuredHostRetirementIdleMs(process.env, DEFAULT_ORPHAN_RETIREMENT_IDLE_HOURS)
    ?? DEFAULT_ORPHAN_RETIREMENT_IDLE_HOURS * 3_600_000;
  const graceMs = dependencies.graceMs ?? structuredHostRetirementGraceMs();
  const batch = dependencies.batch ?? structuredHostRetirementBatch(graceMs);
  const snapshot = dependencies.snapshot ?? (() => agentRegistry().readOnlySnapshot());
  const handoffRows = dependencies.handoffRows ?? (() => {
    try { return determined(handoffQueue().rows()); }
    catch (error) { return undetermined(`the handoff queue could not be read: ${safeReason(error)}`); }
  });
  const sources: RetirementSources = {
    requireAgentState: dependencies.requireAgentState ?? !dependencies.snapshot,
    snapshot,
    handoffRows,
    seatConversations: dependencies.orchestratorSeatConversations ?? defaultOrchestratorSeatConversations,
    revokedConversations: dependencies.revokedSeatConversations ?? defaultRevokedSeatConversations,
  };
  const owned = dependencies.owned ?? hasStructuredDeliveryHost;
  let pipelineReader: Awaited<ReturnType<typeof pipelineRetirementReader>> | null = null;
  // Refresh after waits. The synchronous authorizers still validate the current
  // projection when they read the target and check process and registry custody.
  const refreshPipelineEvidence = async () => {
    signal?.throwIfAborted();
    onStep?.("pipeline-evidence");
    try { pipelineReader = await pipelineRetirementReader({ now: now(), idleMs }); }
    catch { pipelineReader = null; }
  };
  const readers: RetirementReaders = {
    pipelineStanding: target => {
      try {
        if (!pipelineReader) return undetermined("pipeline retirement evidence is unavailable");
        return determined(pipelineReader.sweepStanding(target));
      } catch (error) { return undetermined(safeReason(error)); }
    },
    ownerProcess: dependencies.ownerProcess ?? observeAgentProcess,
    ownedHere: owned,
    durableEventTail: dependencies.durableEventTail ?? ((sessionId: string) => durableRuntimeEventTailSeq(sessionId)),
    realtimeBound: dependencies.realtimeBound ?? defaultRealtimeBound,
    transcriptStat: dependencies.transcriptStat ?? transcriptStat,
    processIdentity: dependencies.processIdentity ?? ((pid: number) => {
      const identity = procBackend.processIdentity(pid);
      return identity === null
        ? undetermined(`no kernel identity can be observed for pid ${pid}`)
        : determined(identity);
    }),
    bootEpoch: dependencies.bootEpoch ?? (() => {
      const epoch = systemBootEpoch();
      return epoch === null ? undetermined("the kernel boot epoch could not be read") : determined(epoch);
    }),
  };
  const memoryOf = dependencies.processMemory ?? ((pids: Iterable<number>) => procBackend.processMemory(pids));
  const ppids = dependencies.ppidMap ?? (() => procBackend.ppidMap());
  const client = dependencies.snapshot ? null : runtimeHostClient();
  // Keep the original capture even if a concurrent release clears its durable
  // copy. Empty termination diagnostics alone do not prove a tree has exited.
  const captures = new Map<string, {
    identities: readonly ProcessIdentity[];
    readLatest: () => readonly ProcessIdentity[];
    authorizeGone: () => { error: string; clause?: StructuredHostRetirementClause } | null;
    preservePipelineWaiver: boolean;
  }>();
  const terminate = dependencies.terminate ?? ((ref: StructuredHostKillRef, originalInputs: RetirementInputs,
    transcriptSignature: string | null, originalSubject: StructuredHostRetirementSubject, preservePipelineWaiver: boolean) => {
    // Retain the evidence that first qualified this target. Reading a
    // new snapshot here could adopt a reopened turn as the original target.
    const observed = originalInputs.file.entries[`${ref.engine}:${ref.sessionId}`];
    const scope = recordedAgentScope(observed?.structuredHost);
    const originalTurn = originalInputs.conversationsBySession.get(`${ref.engine}:${ref.sessionId}`)?.turn;
    const originalGenerationPath = originalInputs.conversationsBySession.get(`${ref.engine}:${ref.sessionId}`)
      ?.generations.find(generation => generation.id === ref.sessionId)?.path;
    const expectedRoot: ProcessIdentity = { pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch };
    const authorize = (gone = false) => {
      const denied = (condition: string, clause?: StructuredHostRetirementClause) =>
        ({ status: 409 as const, error: `scope retirement target changed: ${condition}`, clause });
      if (publicationState() !== "ready") return denied("publication");
      const inputs = retirementInputs(sources, now(), [`${ref.engine}:${ref.sessionId}`]);
      const entry = inputs.file.entries[`${ref.engine}:${ref.sessionId}`];
      if (!entry) return denied("entry missing");
      const cleared = gone && entry.host === null && entry.status === "dead" && entry.claimOwner === null
        && !recordedScopeProcess(entry.structuredHost) && !recordedAgentScope(entry.structuredHost)
        && (entry.structuredHost === null || entry.structuredHost?.signalDomain?.retired === true);
      // Scope settlement can remove the transient unit while keeping the same
      // root and writer epoch. Accept that exact transition only on the gone
      // path; reconcileGone separately proves the unit is unloaded.
      const settledRoot = recordedScopeProcess(entry.structuredHost);
      const settledScope = gone && scope !== null && recordedAgentScope(entry.structuredHost) === null
        && settledRoot !== null && sameRecordedProcessIdentity(settledRoot,
          { pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch });
      const currentProcess = recordedScopeProcess(entry.structuredHost) ?? (cleared ? entry.hostExitProcess : null);
      if (!currentProcess || !sameRecordedProcessIdentity(currentProcess, { pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch })) return denied("process identity");
      if (entry.claimEpoch !== observed?.claimEpoch) return denied("claimEpoch");
      if (entry.claimOwner !== observed?.claimOwner && !(gone && entry.claimOwner === null)) return denied("claimOwner");
      if (!cleared && entry.structuredHost?.writerClaimEpoch !== observed?.structuredHost?.writerClaimEpoch) return denied("writerClaimEpoch");
      if (!cleared && !settledScope && !sameAgentScope(recordedAgentScope(entry.structuredHost), scope)) return denied("scope");
      const conversation = inputs.conversationsBySession.get(`${ref.engine}:${ref.sessionId}`);
      if (entry.artifactPath !== observed.artifactPath
        || conversation?.generations.find(generation => generation.id === ref.sessionId)?.path !== originalGenerationPath) return denied("transcript path");
      try {
        if (transcriptSignature === null
          || fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })) !== transcriptSignature) return denied("transcript signature changed");
      } catch { return denied("transcript identity unavailable"); }
      const turn = conversation?.turn;
      if (!isDeepStrictEqual(turn, originalTurn)) return denied("verdict turn-settled: conversation turn changed");
      if (originalSubject.codexTurnLedger !== undefined && hostTurnRecordIdentity(originalSubject.key.sessionId) !== originalSubject.codexTurnLedger) {
        return denied("verdict turn-settled: Codex host ledger settlement changed");
      }
      if (gone) {
        const originalConversation = originalInputs.conversationsBySession.get(`${ref.engine}:${ref.sessionId}`);
        const generations = (value: typeof conversation) => value?.generations.map(({ id, path }) => ({ id, path }));
        if (!isDeepStrictEqual(generations(conversation), generations(originalConversation))) return denied("generation");
        if (entry.status !== observed.status && !["idle", "dead", "unhosted"].includes(entry.status)
          || entry.pendingAction !== observed.pendingAction
          || entry.structuredHostOperationId !== observed.structuredHostOperationId
          || !cleared && (entry.structuredHost?.activeTurnRef !== null && entry.structuredHost?.activeTurnRef !== observed.structuredHost?.activeTurnRef
            || blockingHostActivityFlags(entry.structuredHost?.activeFlags ?? []).length > 0
            || (entry.structuredHost?.pendingAttention.length ?? 0) > 0
              && !isDeepStrictEqual(entry.structuredHost?.pendingAttention, observed.structuredHost?.pendingAttention))) return denied("live work");
        const memory = conversation ? structuredDeliveryHostForConversation(conversation.id)?.agentStateMemory?.() : null;
        if (memory && (memory.activeTurnRef !== null || memory.attentionUnverified || memory.pendingAttention.length > 0)) return denied("live memory");
        const subject = retirementSubject(cleared ? observed : entry, inputs, readers, observed);
        // The same custody may release its claim after the captured tree exits.
        // Keep its proven dead writer for event settlement, after the epoch,
        // process and scope guards above; a replacement claim never gets here.
        // Recheck liveness and local ownership before granting the settlement.
        if (entry.claimOwner === null && originalSubject.deadOwner
          && !readers.ownedHere(entry.key) && readers.ownerProcess(originalSubject.deadOwner) === "dead") {
          subject.deadOwner = originalSubject.deadOwner;
        }
        // The original native closure still binds the unchanged transcript and
        // turn. Queue, seat, event and operation evidence must be current.
        subject.nativeTurnSettled = originalSubject.nativeTurnSettled;
        for (const clause of STRUCTURED_HOST_RETIREMENT_CLAUSES) {
          if (clause === "process-identity" || clause === "turn-settled" || clause === "host-idle-or-dead") continue;
          const answer = CLAUSE_CHECKS[clause](subject, { now: now(), idleMs, orphanIdleMs, preservePipelineWaiver });
          if (!answer.determined || answer.value !== null) return denied(`verdict ${clause}: ${answer.determined ? answer.value : answer.why}`, clause);
        }
        return null;
      }
      const verdict = structuredHostRetirementVerdict(retirementSubject(entry, inputs, readers,
        observed), { now: now(), idleMs, orphanIdleMs, preservePipelineWaiver });
      if (!verdict.retire) return denied(`verdict ${verdict.clause}: ${verdict.reason}`);
      return null;
    };
    // A failed capture must keep the cause observed inside writer admission,
    // even if that condition changes again while its promise settles.
    let captureRefusal: ReturnType<typeof authorize> = null;
    const persistCapturedTree = (identities: readonly ProcessIdentity[]) => {
      captures.set(`${ref.engine}:${ref.sessionId}`, {
        identities: identities.map(identity => ({ ...identity })),
        readLatest: () => {
          const entry = agentRegistry().hostEntry({ engine: ref.engine, sessionId: ref.sessionId! });
          const root = recordedScopeProcess(entry?.structuredHost) ?? entry?.hostExitProcess ?? null;
          return entry && root && sameRecordedProcessIdentity(root, expectedRoot)
            ? (entry.structuredTerminationSurvivors ?? []).map(identity => ({ ...identity })) : [];
        },
        authorizeGone: () => authorize(true),
        preservePipelineWaiver,
      });
      return ref.sessionId !== null && agentRegistry().deliveryWriteOrBusy({ label: "registry.idle-stop-capture" }, () => {
        captureRefusal = authorize();
        if (captureRefusal) return false;
        return agentRegistry().recordStructuredTerminationSurvivors(
          { engine: ref.engine, sessionId: ref.sessionId! },
          { pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch },
          identities,
        );
      });
    };
    return terminateStructuredHostTree(ref, {
      releaseSignal: signal,
      authorize: () => captureRefusal ?? authorize(),
      ...(preservePipelineWaiver ? { authorizeAsync: async () => { await refreshPipelineEvidence(); return null; } } : {}),
      stopOrigin: { path: "idle-retirement-sweep", operationId: `${startedAtMs}:${ref.sessionId}` },
      orphanAlarmRegistry: agentRegistry(),
      keepReleasedScopes: true,
      graceMs,
      // Registration and explicit stops share this reservation. A busy
      // host can wait for the next sweep without occupying the whole batch.
      fenceWaitMs: 750,
      deadlineMs: graceMs + TERMINATION_DEADLINE_MARGIN_MS,
      persistCapturedTree: preservePipelineWaiver ? async identities => {
        await refreshPipelineEvidence();
        return persistCapturedTree(identities);
      } : persistCapturedTree,
    });
  });
  const record = (report: StructuredHostRetirementReport) => {
    signal?.throwIfAborted();
    (dependencies.record ?? recordRetirementReport)(report);
  };
  const publicationState = () => signal?.aborted ? "unbound" : (dependencies.publicationState ?? structuredDeliveryPublicationState)();
  const pidAlive = dependencies.pidAlive ?? observedPidAlive;
  const measurePss = dependencies.treePss ?? treePss;
  const processStatus = (process: ProcessIdentity, alive = pidAlive(process.pid)) => {
    if (!dependencies.pidAlive && !dependencies.processIdentity && !dependencies.bootEpoch) return observeAgentProcess(process);
    if (!alive.determined) return "unverified";
    if (!alive.value) return "dead";
    const start = readers.processIdentity(process.pid);
    const boot = readers.bootEpoch();
    return processIdentityStatus(process, {
      pidAlive: () => true,
      processIdentity: () => start.determined ? start.value : null,
      bootEpoch: () => boot.determined ? boot.value : null,
    });
  };
  const capturedTreeExited = (identities: readonly ProcessIdentity[], root: ProcessIdentity) => {
    const boot = readers.bootEpoch();
    return boot.determined && identities.some(identity => sameRecordedProcessIdentity(identity, root))
      && identities.every(identity => {
        if (identity.bootEpoch !== boot.value || processStatus(identity) !== "dead") return false;
        const alive = pidAlive(identity.pid);
        if (!alive.determined) return false;
        if (!alive.value) return true;
        const start = readers.processIdentity(identity.pid);
        return !!identity.startIdentity && start.determined && start.value !== identity.startIdentity;
      });
  };
  const scopeLoadState = dependencies.scopeLoadState
    ?? ((scope: AgentScopeIdentity) => agentScopeCommand(["show", "--value", "-p", "LoadState", scope.unit]));
  const stopScope = dependencies.stopScope ?? (dependencies.snapshot ? null : stopAgentScope);
  const scopeProcesses = dependencies.scopeProcesses ?? (dependencies.snapshot ? null : agentScopeProcesses);
  const scopeTasks = dependencies.scopeTasks ?? ((scope: AgentScopeIdentity) => agentScopeTaskCount(scope.unit));
  const leftoverScopesStopped: StructuredHostRetirementLeftoverStop[] = [];
  /* The engine has exited, yet its scope is still loaded: processes the agent
     started outlived it (a detached shell loop left 2,515 spinning children
     in one scope on 2026-12-19, and every sweep after the agent's retirement
     only observed that scope). The scope is stopped, every member included,
     when the same verdict that would retire a live host passes for this row
     now (its exit stands in for the host-idle and identity clauses), and the
     row still records exactly this root, this scope and this custody. Anything
     else keeps the scope and reports why. */
  const stopLeftoverScope = async (observed: RegistryFile["entries"][string], scope: AgentScopeIdentity,
    expected: ProcessIdentity): Promise<GoneHostReconciliation | null> => {
    const kept = async (reason: string): Promise<GoneHostReconciliation> =>
      ({ status: "failed", reason: `agent scope is still loaded; its leftover processes were kept: ${reason}${
        scopeProcesses ? `; ${await describeAgentScope(scope, scopeProcesses)}` : ""}` });
    if (!stopScope) return { status: "failed", reason: "agent scope is still loaded or its boot identity differs" };
    const key = sessionKeyId(observed.key);
    const custody = (): string | null => {
      if (publicationState() !== "ready") return "retirement publication is no longer ready";
      const entry = snapshot().entries[key];
      const process = recordedScopeProcess(entry?.structuredHost);
      if (!entry || !process || !sameRecordedProcessIdentity(process, expected)) return "the row no longer records this host";
      if (!sameAgentScope(recordedAgentScope(entry.structuredHost), scope)) return "the row no longer records this scope";
      if (entry.claimEpoch !== observed.claimEpoch || entry.claimOwner !== observed.claimOwner && entry.claimOwner !== null
        || entry.structuredHost?.writerClaimEpoch !== observed.structuredHost?.writerClaimEpoch) return "host custody changed";
      if (processStatus(process) !== "dead") return "host exit can no longer be verified";
      return null;
    };
    const before = custody();
    if (before) return kept(before);
    const inputs = retirementInputs(sources, now(), [key]);
    const entry = inputs.file.entries[key];
    if (!entry) return kept("the row no longer records this host");
    const subject = retirementSubject(entry, inputs, readers, observed);
    for (const clause of STRUCTURED_HOST_RETIREMENT_CLAUSES) {
      // Proven above for the gone path: the recorded root exited on this boot,
      // which a runtime release also records as an unhosted status.
      if (clause === "process-identity" || clause === "host-idle-or-dead") continue;
      const answer = CLAUSE_CHECKS[clause](subject, { now: now(), idleMs, orphanIdleMs });
      if (!answer.determined) return kept(`verdict ${clause}: ${answer.why}`);
      if (answer.value !== null) return kept(`verdict ${clause}: ${answer.value}`);
    }
    const tasks = scopeTasks(scope);
    try {
      await stopScope(scope, { authorize: () => {
        const changed = custody();
        if (changed) throw new Error(changed);
      } });
    } catch (error) {
      return kept(safeReason(error));
    }
    leftoverScopesStopped.push({ key, conversationId: subject.conversationId, unit: scope.unit, tasks });
    return null;
  };
  /* A resume left these scopes behind so it could proceed beside the work
     still running there. Their processes stay while the conversation is in use:
     its newest generation must hold no engine, claim or action, and every
     retirement clause that speaks for the conversation must pass. Clauses about
     a host's own turn and event cursor have no host left to ask about. */
  const releasedScopeHeld = (record: ReleasedAgentScope): boolean => {
    if (publicationState() !== "ready") return true;
    const file = snapshot();
    if (sameAgentScope(recordedAgentScope(file.entries[record.key]?.structuredHost), record.scope)) return true;
    const conversation = registryConversationsForEntryKey(file, record.key).at(-1);
    const newest = conversation?.generations.at(-1)?.id;
    if (!conversation || !newest) return true;
    const key = `${conversation.engine}:${newest}`;
    const entry = file.entries[key];
    if (!entry || entry.status !== "dead" && entry.status !== "unhosted" || entry.claimOwner !== null || entry.pendingAction !== null
      || recordedScopeProcess(entry.structuredHost) && processStatus(recordedScopeProcess(entry.structuredHost)!) !== "dead"
      || (entry.structuredTerminationSurvivors?.length ?? 0) > 0) return true;
    const inputs = retirementInputs({ ...sources, snapshot: () => file }, now(), [key]);
    const subject = retirementSubject({ ...entry, structuredHost: { kind: "claude-broker", endpoint: "stdio:released", eventCursor: 0,
      protocolVersion: null, writerClaimEpoch: entry.claimEpoch, activeTurnRef: null, pendingAttention: [], activeFlags: [],
      process: record.root } }, inputs, readers);
    return (["seat-free", "handoff-queue-drained", "no-open-operation", "no-realtime-binding", "resumable", "transcript-idle"] as const)
      .some(clause => {
        const answer = CLAUSE_CHECKS[clause](subject, { now: now(), idleMs, orphanIdleMs });
        return !answer.determined || answer.value !== null;
      });
  };
  /** Released scopes that still hold processes after this sweep, as census rows. */
  const settleReleasedScopes = async (registryFile: string): Promise<RecordedAgentScope[]> => {
    const remaining: RecordedAgentScope[] = [];
    for (const record of await releasedAgentScopes(registryFile)) {
      const { key, scope, root } = record;
      try {
        const boot = readers.bootEpoch();
        const collected = boot.determined && scope.bootEpoch !== null && (differentKernelBoot(scope.bootEpoch, boot.value)
          || scope.bootEpoch === boot.value && await scopeLoadState(scope) === "not-found");
        if (!collected) {
          if (!stopScope || releasedScopeHeld(record)) { remaining.push({ key, unit: scope.unit, root }); continue; }
          const tasks = scopeTasks(scope);
          await stopScope(scope, { authorize: () => {
            if (releasedScopeHeld(record)) throw new Error("the conversation is in use again");
          } });
          leftoverScopesStopped.push({ key, conversationId: registryConversationsForEntryKey(snapshot(), key).at(-1)?.id ?? null, unit: scope.unit, tasks });
        }
        signal?.throwIfAborted();
        await forgetReleasedAgentScope(registryFile, scope.unit);
      } catch (error) {
        remaining.push({ key, unit: scope.unit, root });
        console.error(`[host retirement] released scope ${scope.unit} of ${key} kept: ${safeReason(error)}`);
      }
    }
    return remaining;
  };
  const reconcileGone = dependencies.reconcileGone ?? (async (observed: RegistryFile["entries"][string]): Promise<GoneHostReconciliation> => {
    const registry = agentRegistry();
    const expected = recordedScopeProcess(observed.structuredHost);
    const scope = recordedAgentScope(observed.structuredHost);
    const boot = readers.bootEpoch();
    const capture = captures.get(sessionKeyId(observed.key));
    const captureRefusal = () => {
      if (!capture) return null;
      if (!expected || !capturedTreeExited([...capture.identities, ...capture.readLatest()], expected)) {
        return { status: "failed" as const, reason: "captured tree exit cannot be verified in its original boot and namespace" };
      }
      const denied = capture.authorizeGone();
      return denied ? { status: "changed" as const, reason: denied.error, clause: denied.clause } : null;
    };
    const beforeScope = captureRefusal();
    if (beforeScope) return beforeScope;
    if (!expected || processStatus(expected) !== "dead") return { status: "failed", reason: "host exit can no longer be verified" };
    if (scope) {
      if (!scope.bootEpoch || !boot.determined) return { status: "failed", reason: "scope boot identity cannot be verified" };
      // A previous kernel cannot retain its transient unit, and a current
      // unit reusing its name is unrelated: neither receives any command.
      if (!differentKernelBoot(scope.bootEpoch, boot.value)) {
        if (scope.bootEpoch !== boot.value) return { status: "failed", reason: "agent scope is still loaded or its boot identity differs" };
        if (await scopeLoadState(scope) !== "not-found") {
          const refused = await stopLeftoverScope(observed, scope, expected);
          if (refused) return refused;
        }
      }
    }
    if (capture?.preservePipelineWaiver) await refreshPipelineEvidence();
    // Admission waits asynchronously under the registry's deadline, with an origin.
    return registry.deliveryWriteOrBusy({ label: "registry.idle-reconcile-gone" }, (): GoneHostReconciliation => {
      if (publicationState() !== "ready") return { status: "failed", reason: "retirement publication is no longer ready" };
      const currentBoot = readers.bootEpoch();
      if (scope && (!boot.determined || !currentBoot.determined || currentBoot.value !== boot.value)) {
        return { status: "failed", reason: "scope boot identity changed during reconciliation" };
      }
      const afterAdmission = captureRefusal();
      if (afterAdmission) return afterAdmission;
      const current = registry.hostEntry(observed.key);
      const process = recordedScopeProcess(current?.structuredHost);
      // A concurrent retirement already performed the one registry transition.
      // Its exit identity, epoch and closed conversation were checked above.
      if (capture && current && !process && (current.structuredTerminationSurvivors?.length ?? 0) === 0) return { status: "gone" };
      const custodyChanged = (entry: typeof current) => {
        const identity = recordedScopeProcess(entry?.structuredHost);
        return !entry || !identity || !sameRecordedProcessIdentity(identity, expected)
          || !(capture && scope !== null && recordedAgentScope(entry.structuredHost) === null
            || sameAgentScope(recordedAgentScope(entry.structuredHost), scope))
          || entry.claimOwner !== observed.claimOwner && !(capture && entry.claimOwner === null) || entry.claimEpoch !== observed.claimEpoch
          || entry.structuredHost?.writerClaimEpoch !== observed.structuredHost?.writerClaimEpoch;
      };
      const changed = { status: "changed" as const, reason: "already-exited host custody was cleared or replaced" };
      if (!current || !process || custodyChanged(current)) {
        // Another owner may have finished cleanup or installed a successor.
        // Neither grants this sweep authority to mutate the current row.
        return changed;
      }
      if (processStatus(process) !== "dead") return { status: "failed", reason: "host exit can no longer be verified" };
      const retained = current.structuredTerminationSurvivors ?? [];
      if (retained.some(identity => processIdentityStatus(identity) !== "dead")) {
        return { status: "failed", reason: "retained descendant is alive or its exit cannot be verified" };
      }
      const retired = registry.terminateStructuredHost(observed.key, expected, retained, {
        process: expected, claimOwner: current.claimOwner, claimEpoch: observed.claimEpoch,
        writerClaimEpoch: observed.structuredHost?.writerClaimEpoch ?? null,
      }, capture && scope !== null && recordedAgentScope(current.structuredHost) === null ? null : scope);
      if (retired) return { status: "gone" };
      // Another writer can win after our read and before the registry CAS.
      // A lost CAS proves no cleanup failure until its current custody is read.
      if (custodyChanged(registry.hostEntry(observed.key))) return changed;
      return { status: "failed", reason: "registry retirement refused retained custody" };
    });
  });

  const report: StructuredHostRetirementReport = {
    version: 1,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: "",
    idleHours: idleMs / 3_600_000,
    evaluated: 0,
    deferred: 0,
    standDown: null,
    retired: [],
    refused: [],
    refusedByFlag: {},
    liveRefused: { count: 0, byClause: {} },
    failed: [],
    reclaimed: { rssBytes: 0, swapBytes: 0, processes: 0 },
    gone: [],
  };

  await refreshPipelineEvidence();
  const publication = publicationState();
  if (publication !== "ready") {
    /* Not an error and not "nothing to do": this process cannot speak for the
       hosts, so it evaluates none of them. The journal still gets the record,
       because a sweep that stood down must be distinguishable from one that
       never ran. */
    report.standDown = publication;
    report.finishedAt = new Date(now()).toISOString();
    record(report);
    return report;
  }

  const file = snapshot();
  const all = retirementCandidates(file);
  const beforeKey = (dependencies.readCursor ?? readRetirementCursor)();
  const next = beforeKey === null ? 0 : all.findIndex(entry => sessionKeyId(entry.key) > beforeKey);
  const start = next < 0 ? 0 : next;
  const count = Math.min(all.length, RESOURCE_STRUCTURED_HOST_LIMIT);
  const candidates = Array.from({ length: count }, (_, index) => all[(start + index) % all.length]!);
  const planned = retirementInputs({ ...sources, snapshot: () => file }, startedAtMs, candidates.map(entry => sessionKeyId(entry.key)));
  report.evaluated = candidates.length;

  const attempts: Array<{ index: number } & (
    { gone: typeof candidates[number] } | { subject: StructuredHostRetirementSubject; transcriptSignature: string | null }
  )> = [];
  let qualified = 0;
  let continuationCount = candidates.length;
  for (const [index, entry] of candidates.entries()) {
    const publication = publicationState();
    if (publication !== "ready") {
      report.standDown = publication;
      continuationCount = Math.min(continuationCount, index);
      break;
    }
    const process = recordedScopeProcess(entry.structuredHost)!;
    const alive = pidAlive(process.pid);
    const identity = processStatus(process, alive);
    if (identity === "dead") {
      // Gone identities reconcile before live-work clauses. This path never
      // enters runtime release, native release or a signal ladder; a scope
      // still loaded is stopped only when the full verdict passes for its row.
      attempts.push({ index, gone: entry });
      continue;
    }
    const subject = retirementSubject(entry, planned, readers);
    if (!alive.determined) {
      refuse(report, subject, { retire: false, clause: "process-identity", reason: alive.why, undetermined: true }, false);
      continue;
    }
    const verdict = structuredHostRetirementVerdict(subject, { now: startedAtMs, idleMs, orphanIdleMs });
    if (!verdict.retire) {
      refuse(report, subject, verdict, false, identity === "alive");
      continue;
    }
    if (qualified >= batch) {
      report.deferred += 1;
      // These hosts qualified but were never admitted to an attempt. Keep the
      // checkpoint before the first one, even if the admitted batch all refuses.
      continuationCount = Math.min(continuationCount, index);
      continue;
    }
    // A refreshed projection may describe a different, already closed file.
    // Keep the first eligible file identity through every subsequent await.
    let transcriptSignature: string | null = null;
    try { transcriptSignature = fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })); }
    catch { /* The default authorizer refuses before capture or any effect. */ }
    qualified++;
    attempts.push({ index, subject, transcriptSignature });
  }

  const persist = dependencies.writeCursor ?? writeRetirementCursor;
  let attempted = 0;
  const reconcileGoneAndReport = async (entry: RegistryFile["entries"][string], conversationId: string | null,
    unflushed: StructuredHostUnflushedEvents | null, stoppedBySweep = false): Promise<boolean> => {
    const process = recordedScopeProcess(entry.structuredHost)!;
    const key = sessionKeyId(entry.key);
    try {
      onStep?.("gone");
      const outcome = await reconcileGone(entry);
      if (outcome.status === "gone") {
        if (!stoppedBySweep) report.gone!.push({ key, conversationId, process, ...(unflushed ? { unflushedEvents: unflushed } : {}) });
        return true;
      } else if (outcome.status === "changed") report.refused.push({ key, conversationId,
        clause: outcome.clause ?? "process-identity", reason: outcome.reason, changed: true });
      else report.failed.push({ key, conversationId,
        error: `host already exited; cleanup failed: ${outcome.reason}`, remaining: [] });
    } catch (error) {
      report.failed.push({ key, conversationId, error: `host already exited; cleanup failed: ${safeReason(error)}`, remaining: [] });
    }
    return false;
  };
  // Keep gone and live attempts in cursor order. A stalled await consumes
  // its own turn, never the turns of peers still waiting in this batch.
  let parents: Map<number, number> | null = null;
  for (const attempt of attempts) {
    if (attempt.index >= continuationCount) break;
    const publication = publicationState();
    if (publication !== "ready") { report.standDown = publication; break; }
    attempted = attempt.index + 1;
    persist(sessionKeyId(candidates[attempt.index]!.key));
    if ("gone" in attempt) {
      const entry = attempt.gone;
      const key = sessionKeyId(entry.key);
      const subject = retirementSubject(entry, planned, readers);
      await reconcileGoneAndReport(entry, planned.conversationsBySession.get(key)?.id ?? null, unflushedEvents(subject));
      continue;
    }
    const { subject: planning, transcriptSignature } = attempt;
    // Kernel PSS accounting may be slow. Do it off the event loop and re-prove
    // every live fact after the await, before handing any authority to a stop.
    parents ??= ppids();
    const tree = descendantPids(planning.process.pid, parents);
    const measured = memoryOf(tree);
    onStep?.("measure-pss");
    const pss = await withViewerOperation("hosts.retirement", () => measurePss(tree));
    await refreshPipelineEvidence();
    const afterMeasurement = publicationState();
    if (afterMeasurement !== "ready") { report.standDown = afterMeasurement; break; }
    /* The re-check. Everything durable is re-read, and so is every fact that
       lives on the machine rather than in the registry: an earlier termination
       in this same sweep may have taken a grace ladder, and the checks that
       admitted this host are that much older than the signal about to be sent
       (the race `structuredHostKillRefusal` exists for on the interactive
       path). A row that vanished in the meantime is nothing to retire. */
    const current = retirementInputs(sources, now(), [planning.keyId]);
    const fresh = current.file.entries[planning.keyId] ?? null;
    const freshProcess = recordedScopeProcess(fresh?.structuredHost);
    const observed = file.entries[planning.keyId]!;
    if (fresh === null || !freshProcess
      || !sameRecordedProcessIdentity(freshProcess, planning.process)
      || !sameAgentScope(recordedAgentScope(fresh.structuredHost), planning.scope ?? null)
      || fresh.claimEpoch !== observed.claimEpoch || fresh.claimOwner !== observed.claimOwner
      || fresh.structuredHost?.writerClaimEpoch !== observed.structuredHost?.writerClaimEpoch) {
      report.refused.push({
        key: planning.keyId,
        conversationId: planning.conversationId,
        clause: "process-identity",
        reason: "the registry no longer records this host",
        changed: true,
      });
      continue;
    }
    // Planning may have observed a live host before the asynchronous memory
    // read. Its disappearance cannot admit a scope stop or a native release.
    const subject = retirementSubject(fresh, current, readers);
    if (processStatus(freshProcess) === "dead") {
      await reconcileGoneAndReport(fresh, planning.conversationId, unflushedEvents(subject));
      continue;
    }
    if (!isDeepStrictEqual(current.conversationsBySession.get(planning.keyId)?.turn,
      planned.conversationsBySession.get(planning.keyId)?.turn)) {
      refuse(report, subject, { retire: false, clause: "turn-settled", reason: "conversation turn changed" }, true);
      continue;
    }
    if (planning.codexTurnLedger !== undefined && planning.codexTurnLedger !== subject.codexTurnLedger) {
      refuse(report, subject, { retire: false, clause: "turn-settled", reason: "Codex host ledger settlement changed", undetermined: true }, true);
      continue;
    }
    const checkedAt = now();
    const plannedWithWaiver = needsPipelineWaiver(planning, startedAtMs, idleMs);
    const verdict = structuredHostRetirementVerdict(subject, { now: checkedAt, idleMs, orphanIdleMs,
      preservePipelineWaiver: plannedWithWaiver });
    if (!verdict.retire) {
      refuse(report, subject, verdict, true, processStatus(subject.process) === "alive");
      continue;
    }
    const hostProcess = subject.process;
    const transcriptMtimeMs = qualifiedTranscriptMtimeMs(subject);

    /* Measured before anything is signalled: a tree that is already gone
       reports nothing, and a reclaim claimed after the kill would be zero. */
    const reclaimed: StructuredHostRetirementReclaim = { rssBytes: 0, swapBytes: 0, processes: measured.size };
    for (const usage of measured.values()) {
      reclaimed.rssBytes += usage.rssBytes;
      reclaimed.swapBytes += usage.swapBytes;
    }

    const ref: StructuredHostKillRef = {
      kind: "structured",
      pid: hostProcess.pid,
      startIdentity: verdict.startIdentity,
      bootEpoch: hostProcess.bootEpoch ?? null,
      engine: subject.key.engine,
      sessionId: subject.key.sessionId,
      conversationId: subject.conversationId,
      /* The gate's question is "is this a LIVE seat", and a revoked one is not:
         the same distinction the predicate just made, handed across in the two
         values that gate speaks. */
      seat: subject.seat.determined ? subject.seat.value === "live" : null,
      turnBusy: killRefFact(subject.turnBusy),
      owned: owned(subject.key),
      lastActiveAt: transcriptMtimeMs === null ? null : new Date(transcriptMtimeMs).toISOString(),
    };

    let outcome: StructuredHostTerminationOutcome;
    try {
      onStep?.("terminate");
      outcome = await terminate(ref, planned, transcriptSignature, subject,
        plannedWithWaiver || needsPipelineWaiver(subject, checkedAt, idleMs));
    } catch (error) {
      const reason = safeReason(error);
      report.failed.push({ key: subject.keyId, conversationId: subject.conversationId,
        error: processStatus(hostProcess) === "dead" ? `host already exited; cleanup failed: ${reason}` : reason, remaining: [] });
      continue;
    }
    const unflushed = unflushedEvents(subject);
    if (outcome.ok && outcome.via === "already-exited") {
      report.gone!.push({ key: subject.keyId, conversationId: subject.conversationId, process: hostProcess,
        ...(unflushed ? { unflushedEvents: unflushed } : {}) });
      continue;
    }
    let stop: Pick<StructuredHostRetirementRecord, "via" | "pids"> | null = outcome.ok ? outcome : null;
    if (!outcome.ok) {
      const capture = captures.get(subject.keyId);
      if (capture?.preservePipelineWaiver) await refreshPipelineEvidence();
      // The host can finish while termination awaits its runtime or writer.
      // Reconcile only a tree with no unresolved members; the gone path must
      // still prove scope collection and current registry custody itself.
      const exited = processStatus(hostProcess) === "dead";
      const staleIdentityRefusal = outcome.status === 409 && outcome.stale === true;
      const [refusal, cleanupFailure] = outcome.error.split("; runtime cleanup failed:");
      const runtimeCleanupFailure = cleanupFailure !== undefined || outcome.error.startsWith("runtime cleanup failed:");
      const registryCasRefusal = outcome.status === 409 && refusal === "structured host changed before registry retirement";
      // Runtime release can clear a claim or mark the scoped custody unhosted.
      // Reconcile current custody after exit: the same target can settle gone,
      // and a replacement gets a terminal changed result without being stopped.
      const scopeTargetRefusal = outcome.status === 409
        && ["scope retirement target changed",
          "scope retirement target changed: process identity",
          "scope retirement target changed: claimOwner",
          "scope retirement target changed: verdict host-idle-or-dead: the host status is unhosted"]
          .includes(refusal!);
      // The sweep's exit observations must agree with the termination ladder.
      const durableCapture = capture?.readLatest() ?? [];
      const capturedIdentities = capture ? [...capture.identities, ...durableCapture,
        ...(fresh.structuredTerminationSurvivors ?? [])] : [];
      const capturedTreeGone = !!capture && exited && outcome.survivors.length === 0
        && capturedTreeExited(capturedIdentities, hostProcess);
      // Registry cleanup has its own authority checks. A late refusal can
      // prevent cleanup without undoing an observed stop of the captured tree.
      if (capturedTreeGone && outcome.stoppedVia) {
        stop = { via: outcome.stoppedVia, pids: [...new Set(capturedIdentities.map(identity => identity.pid))] };
      }
      const missingIdentityRefusal = outcome.status === 409 && capture
        && /^scope retirement target changed: verdict process-identity: no kernel identity can be observed for pid \d+$/.test(refusal!);
      const concurrentCloseRefusal = missingIdentityRefusal && (stop !== null || !capture.authorizeGone());
      const noUnresolvedMembers = outcome.remaining.length === 0 && outcome.survivors.length === 0;
      const confirmedExit = capturedTreeGone && (stop !== null || !capture.authorizeGone());
      if (exited && (staleIdentityRefusal || registryCasRefusal || scopeTargetRefusal || concurrentCloseRefusal
        || runtimeCleanupFailure && capturedTreeGone && outcome.stoppedVia !== undefined) && (confirmedExit || noUnresolvedMembers)) {
        const reconciled = await reconcileGoneAndReport(fresh, subject.conversationId, unflushed, stop !== null);
        if (stop && capture) {
          // Writer admission may have added identities while cleanup waited.
          const finalIdentities = [...capturedIdentities, ...capture.readLatest()];
          if (capturedTreeExited(finalIdentities, hostProcess)) {
            stop.pids = [...new Set(finalIdentities.map(identity => identity.pid))];
          } else {
            stop = null;
            if (reconciled) report.failed.push({ key: subject.keyId, conversationId: subject.conversationId,
              error: "captured tree exit cannot be verified in its original boot and namespace", remaining: [] });
          }
        }
        // Stop credit follows the captured process identities. Reconciliation
        // still reports registry or scope refusal separately after full exit.
        if (capturedTreeGone && outcome.stoppedVia && runtimeCleanupFailure) {
          report.failed.push({ key: subject.keyId, conversationId: subject.conversationId,
            error: `host already exited; cleanup failed: ${outcome.error}`, remaining: outcome.remaining });
        }
      } else {
        report.failed.push({ key: subject.keyId, conversationId: subject.conversationId,
          error: exited ? `host already exited; cleanup failed: ${outcome.error}` : outcome.error, remaining: outcome.remaining });
      }
    }
    if (!stop) continue;
    const standing = subject.pipelineStanding?.determined ? subject.pipelineStanding.value : null;
    const reason = subject.abandonedTurn ? "abandoned turn" : standing === "held" ? null : standing;
    report.retired.push({
      ...(reason ? { reason } : {}),
      ...(unflushed ? { unflushedEvents: unflushed } : {}),
      key: subject.keyId,
      engine: subject.key.engine,
      sessionId: subject.key.sessionId,
      conversationId: subject.conversationId,
      title: subject.title,
      role: subject.role,
      stage: subject.stage,
      cwd: subject.cwd,
      idleMs: transcriptMtimeMs === null ? 0 : startedAtMs - transcriptMtimeMs,
      passed: verdict.passed,
      ...(seatWasRevoked(subject) ? { seatRevoked: true as const } : {}),
      via: stop.via,
      pids: stop.pids,
      reclaimed,
      pss,
    });
    report.reclaimed.rssBytes += reclaimed.rssBytes;
    report.reclaimed.swapBytes += reclaimed.swapBytes;
    report.reclaimed.processes += reclaimed.processes;
    /* The next candidate's tree is re-derived: this kill changed the table. */
    parents = null;
  }

  signal?.throwIfAborted();
  if (report.standDown) continuationCount = attempted;
  const visited = new Set(candidates.slice(0, continuationCount).map(entry => sessionKeyId(entry.key)));
  const unvisited = all.filter(entry => !visited.has(sessionKeyId(entry.key)));
  const oldest = unvisited.reduce<typeof unvisited[number] | null>((oldest, entry) =>
    oldest === null || entry.updatedAt < oldest.updatedAt ? entry : oldest, null);
  const afterKey = continuationCount ? sessionKeyId(candidates[continuationCount - 1]!.key) : all.length ? beforeKey : null;
  report.progress = { beforeKey, afterKey, wrapped: beforeKey !== null && (next < 0 || start + continuationCount > all.length),
    candidates: all.length, unvisited: unvisited.length,
    oldestUnvisited: oldest ? { key: sessionKeyId(oldest.key), updatedAt: oldest.updatedAt } : null };

  if (!report.standDown && (!attempted || attempted < continuationCount)) persist(afterKey);

  if (client && publicationState() === "ready") {
    onStep?.("unregistered");
    report.unregisteredAgents = await reconcileUnregisteredAgentProcesses({
      registry: agentRegistry(), client, now, idleMs, treeIdle: treeHasOnlyMcpChildren,
      ready: () => publicationState() === "ready",
      noLocalWork: (key, conversationId) => {
        if (owned(key) || structuredDeliveryHostForConversation(conversationId)) return false;
        const seats = sources.seatConversations();
        const voice = readers.realtimeBound(conversationId);
        if (!seats.determined || seats.value.has(conversationId) || !voice.determined || voice.value) return false;
        const handoff = dependencies.handoffHasPending
          ? dependencies.handoffHasPending(conversationId)
          : (() => {
              try { return determined(handoffQueue().hasPendingForConversation(conversationId)); }
              catch { return undetermined("handoff queue could not be queried by conversation"); }
            })();
        return handoff.determined && !handoff.value;
      },
    }).catch(error => {
      console.error("[host retirement] unregistered agent reconciliation deferred", safeReason(error));
      return [];
    });
  }
  const releasedScopesOf = dependencies.releasedScopesOf ?? (dependencies.snapshot ? null : agentRegistry().filename);
  let released: RecordedAgentScope[] = [];
  if (releasedScopesOf && publicationState() === "ready") {
    onStep?.("released-scopes");
    try { released = await settleReleasedScopes(releasedScopesOf); }
    catch (error) { console.error("[host retirement] released scopes deferred", safeReason(error)); }
  }
  if (leftoverScopesStopped.length > 0) report.scopesStopped = leftoverScopesStopped;
  // The census runs after every stop, so a scope reported here is one this
  // sweep left loaded. It reads the kernel and the start snapshot only.
  const census = dependencies.agentScopes ?? (dependencies.snapshot ? null : () => scanAgentScopes());
  if (census && publicationState() === "ready") {
    try {
      const recorded = [...released, ...all.flatMap(entry => {
        try {
          const scope = recordedAgentScope(entry.structuredHost);
          return scope ? [{ key: sessionKeyId(entry.key), unit: scope.unit, root: recordedScopeProcess(entry.structuredHost) }] : [];
        } catch { return []; }
      })];
      const { leftovers, unrecorded } = classifyAgentScopes(census(), recorded, {
        rootExited: root => processStatus(root) === "dead", unrecordedBefore: unrecordedScopesBefore,
      });
      unrecordedScopesBefore = unrecorded;
      report.leftoverScopes = leftovers.map(leftover => ({ ...leftover,
        conversationId: leftover.key ? registryConversationsForEntryKey(file, leftover.key).at(-1)?.id ?? null : null }));
    } catch (error) {
      console.error("[host retirement] agent scope census deferred", safeReason(error));
    }
  }
  report.finishedAt = new Date(now()).toISOString();
  record(report);
  return report;
}

/** Units the previous census saw with no row recording them; see classifyAgentScopes. */
let unrecordedScopesBefore: ReadonlySet<string> = new Set();

/**
 * The seam behind the timer — the only thing in the Viewer that ends a host
 * without an operator gesture.
 *
 * It is deliberately the whole policy: whether the sweep is enabled at all, and
 * that a failing sweep never blocks the tick around it. The call site is one
 * line so the two cannot drift.
 */
export async function reconcileStructuredHostRetirement(dependencies: {
  env?: Readonly<Record<string, string | undefined>>;
  sweep?: (idleMs: number) => Promise<StructuredHostRetirementReport>;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
} = {}): Promise<StructuredHostRetirementReport | null> {
  const idleMs = structuredHostRetirementIdleMs(dependencies.env ?? process.env);
  if (idleMs === null) return null;
  const sweep = dependencies.sweep
    ?? ((value: number) => runStructuredHostRetirementSweep({
      idleMs: value, signal: dependencies.signal, onStep: dependencies.onStep,
      orphanIdleMs: structuredHostRetirementIdleMs(dependencies.env ?? process.env, DEFAULT_ORPHAN_RETIREMENT_IDLE_HOURS) ?? undefined,
    }));
  try {
    return await sweep(idleMs);
  } catch (error) {
    console.error("[host retirement] sweep failed", error);
    return null;
  }
}

const retirementHost = globalThis as typeof globalThis & {
  __llvStructuredHostRetirementTimer?: ReturnType<typeof setInterval>;
  __llvRetirementAbort?: AbortController;
};

/**
 * Starts the sweep in the process that holds the structured hosts.
 *
 * This is not a free choice of call site. Host ownership, a live voice binding
 * and a hosted realtime thread are all process-scoped state of the process that
 * bound the delivery queue. Swept from the account-migration inventory sidecar
 * — a separate OS process — every one of those reads answers "none" for
 * everything, which turns two clauses of the predicate vacuous and makes the
 * graceful lifecycle shutdown unreachable, so every retirement would go
 * straight to signals. So the sweep starts with the release that owns traffic,
 * like every other controller that speaks for live hosts, and stands down at
 * the top of {@link runStructuredHostRetirementSweep} if it ever finds itself
 * somewhere that cannot answer.
 */
export function startStructuredHostRetirement(ports: {
  scheduleInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  sweep?: (signal: AbortSignal) => Promise<unknown>;
  deadlineMs?: number;
  intervalMs?: number;
} = {}): void {
  if (retirementHost.__llvStructuredHostRetirementTimer) return;
  const schedule = ports.scheduleInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
  const sweep = async (signal: AbortSignal, onStep: (step: string) => void) => {
    await reconcileStructuredHostRetirement({ signal, onStep });
    signal.throwIfAborted();
    // Auxiliary maintenance has its own potentially slow runtime calls.
    // Always give qualified hosts the first chance at the interval.
    if (process.env.LLV_STATE_OWNER === "viewer" && process.env.NODE_ENV !== "test") {
      onStep("spawn-markers");
      const { settleStaleSpawnMarkerBatch } = await import("./structuredSpawn");
      signal.throwIfAborted();
      await settleStaleSpawnMarkerBatch(agentRegistry(), runtimeHostClient(), { assertActive: () => signal.throwIfAborted() });
    }
    signal.throwIfAborted();
    onStep("event-windows");
    await releaseIdleStructuredHostEventWindows(signal);
  };
  const timer = schedule(() => {
    if (retirementHost.__llvRetirementAbort) return;
    const controller = retirementHost.__llvRetirementAbort = new AbortController();
    const { signal } = controller;
    let step = "sweep";
    const deadlineMs = ports.deadlineMs ?? STRUCTURED_HOST_RETIREMENT_INTERVAL_MS * 0.9;
    const deadline = setTimeout(() => controller.abort(new Error(`deadline during ${step} after ${deadlineMs}ms`)), deadlineMs);
    deadline.unref?.();
    const release = () => {
      clearTimeout(deadline);
      if (retirementHost.__llvRetirementAbort === controller) delete retirementHost.__llvRetirementAbort;
    };
    void withViewerOperation("hosts.retirement", async () => {
      const cancelled = Promise.withResolvers<never>();
      const abort = () => cancelled.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        const work = ports.sweep ? ports.sweep(signal) : sweep(signal, name => { step = name; });
        await Promise.race([work.finally(release), cancelled.promise]);
      } finally {
        signal.removeEventListener("abort", abort);
        release();
      }
    }).catch(error => console.error("[host retirement] sweep failed", error));
  }, ports.intervalMs ?? STRUCTURED_HOST_RETIREMENT_INTERVAL_MS);
  timer.unref?.();
  retirementHost.__llvStructuredHostRetirementTimer = timer;
}

/** Test seam: the timer is process-global, so a suite must be able to start
    from an unstarted one without reaching into module internals. */
export function stopStructuredHostRetirement(): void {
  const timer = retirementHost.__llvStructuredHostRetirementTimer;
  if (timer) clearInterval(timer);
  retirementHost.__llvStructuredHostRetirementTimer = undefined;
  retirementHost.__llvRetirementAbort?.abort();
}
