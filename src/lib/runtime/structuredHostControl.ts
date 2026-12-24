import { invalidateAgentState } from "@/lib/agentState/invalidation";
import { projectAgentStateDisplay } from "@/lib/agentState/model";
import { cachedAgentObservation } from "@/lib/agentState/projectionCache";
import { entryRevision, readAgentProjection, subjectId } from "@/lib/agentState/store";
import type { BackgroundCommandSpare } from "./backgroundCommandSpare";
import { releasedAgentScopes, stopReleasedAgentScopes } from "./agentScopeLeftovers";
import { agentScopeCommand, differentKernelBoot, recordedAgentScope, recordedScopeProcess, sameAgentScope, stopAgentScope, type AgentScopeIdentity } from "./agentScope";
import { recordHostStop, withHostStopOrigin, type HostStopOrigin } from "./hostExit";
import fs from "node:fs";
import { recordedOwnerHeld } from "@/lib/recordedChecks/store";
import { withRecordedHostFence } from "@/lib/recordedChecks/hostFence";
import { branchSharesRootHost } from "@/lib/conversation/branchControl";

import { agentRegistry, structuredClaimIdentity, type ProcessIdentity, type RegistryFile, type StructuredHostCustody } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { hotRegistryRows, registryConversationsForEntryKey, registryHasEntryKeyIndex } from "@/lib/agent/sqliteRegistryStore";
import { procBackend } from "@/lib/proc";
import { descendantPids } from "@/lib/proc/memory";
import { linuxProcessGroupId } from "@/lib/processGroup";
import {
  captureProcessIdentity,
  processIdentityStatus,
  sameRecordedProcessIdentity,
  systemBootEpoch,
  type ProcessIdentityProbe,
  type ProcessIdentityStatus,
} from "@/lib/processIdentity";
import { RESOURCE_STRUCTURED_HOST_LIMIT } from "@/lib/types";
import type { StructuredHostKillRef, StructuredHostRecord } from "@/lib/resources";

import { dropHostTree, stoppingHostTree, watchHostTree, type StoppingTreeProbe } from "./stoppingTree";
import { hasStructuredDeliveryHost, terminateStructuredDeliveryHost } from "./structuredDeliveryController";

/**
 * The two things the resources rail needs from the structured transport:
 * what hosts exist right now, and how to end one.
 *
 * Both live here because both need the registry, and the collector that builds
 * the payload runs in a contained worker that must never open it. The viewer
 * reads the inventory, hands it to the collector, and later resolves a kill
 * against the snapshot that came back.
 */

/** Structured hosts the registry knows about, newest first and bounded. */
export function readStructuredHostRecords(dependencies: {
  snapshot?: () => RegistryFile;
  owned?: (key: SessionKey) => boolean;
  now?: () => number;
} = {}): StructuredHostRecord[] {
  const file = (dependencies.snapshot ?? (() => agentRegistry().readOnlySnapshot()))();
  const owned = dependencies.owned ?? hasStructuredDeliveryHost;
  // Archived entries have no structured process. Select hosts before opening
  // conversation payloads, including when the inventory is empty.
  const entries = hotRegistryRows(file, "entries").map(([, entry]) => entry)
    .filter((entry) => Boolean(entry.structuredHost?.process)
      && (entry.key.engine === "claude" || entry.key.engine === "codex" || entry.key.engine === "copilot" || entry.key.engine === "antigravity"))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, RESOURCE_STRUCTURED_HOST_LIMIT);
  if (!entries.length) return [];

  const sessionIds = new Set(entries.map((entry) => entry.key.sessionId));
  let conversations: RegistryFile["conversations"][string][];
  if (registryHasEntryKeyIndex(file)) {
    const selected = new Map<string, RegistryFile["conversations"][string]>();
    for (const id of sessionIds) {
      // Keep the inventory's existing raw-session matching and last-owner
      // precedence across engines; the index itself uses qualified keys.
      for (const engine of ["claude", "codex", "copilot", "antigravity"] as const) {
        for (const conversation of registryConversationsForEntryKey(file, `${engine}:${id}`)) {
          selected.set(conversation.id, conversation);
        }
      }
    }
    conversations = Object.keys(file.conversations).flatMap((id) => {
      const conversation = selected.get(id);
      return conversation ? [conversation] : [];
    });
  } else conversations = Object.values(file.conversations);
  const conversationsBySession = new Map<string, RegistryFile["conversations"][string]>();
  for (const conversation of conversations) {
    for (const generation of conversation.generations) {
      if (sessionIds.has(generation.id)) conversationsBySession.set(generation.id, conversation);
    }
  }

  return entries.map((entry) => {
    const process = entry.structuredHost!.process!;
    const conversation = conversationsBySession.get(entry.key.sessionId) ?? null;
    const generation = conversation?.generations.find((candidate) => candidate.id === entry.key.sessionId) ?? null;
    const memberships = conversation ? file.memberships[conversation.id] ?? [] : [];
    const pipeline = memberships.find((membership) => membership.kind === "pipeline") ?? null;
    const candidate = cachedAgentObservation(subjectId(entry))
      ?? file.agentStates?.[subjectId(entry)]
      ?? (entry.key.engine === "antigravity" && !dependencies.snapshot ? readAgentProjection(agentRegistry(), subjectId(entry)) : undefined);
    const central = candidate?.facts.revision === entryRevision(entry) ? candidate : null;
    const display = central ? projectAgentStateDisplay(central, (dependencies.now ?? Date.now)()) : null;
    if (!dependencies.snapshot && (!display || display.quality === "unverified")) invalidateAgentState(agentRegistry().filename, entry.key);
    return {
      agentState: display ? display
        : { subject: subjectId(entry), state: null, reason: "central agent state is unavailable", quality: "unverified", evaluatedAt: 0, revision: 0 },
      id: sessionKeyId(entry.key),
      engine: entry.key.engine,
      sessionId: entry.key.sessionId,
      pid: process.pid,
      startIdentity: process.startIdentity,
      bootEpoch: process.bootEpoch ?? null,
      cwd: entry.cwd || generation?.launchProfile.cwd || "",
      path: entry.artifactPath || null,
      conversationId: conversation?.id ?? null,
      title: generation?.launchProfile.title ?? null,
      role: conversation?.agentRole ?? pipeline?.role ?? generation?.launchProfile.role ?? null,
      model: generation?.launchProfile.model ?? null,
      stage: pipeline?.stageId ?? pipeline?.slot ?? null,
      seat: conversation === null ? null : memberships.some((membership) => membership.kind === "orchestrator"),
      turnBusy: display?.quality === "verified" && central?.facts.turn.determined && !central.verdict.missing.includes("turn") ? central.facts.turn.value.state === "open" : null,
      owned: owned(entry.key),
    } satisfies StructuredHostRecord;
  });
}

/** The Viewer generation that claimed a host, as the registry recorded it in
    `claimOwner` (`structured-host:<json identity>`, the format the registry's
    own claim writer produces), and what the kernel says about it now. */
export interface StructuredHostOwnerGeneration {
  identity: ProcessIdentity | null;
  status: ProcessIdentityStatus | "unrecorded";
}

/** One line for a report: which generation started the host and whether it
    is still there. */
export function describeStructuredHostOwnerGeneration(owner: StructuredHostOwnerGeneration): string {
  if (!owner.identity) return "the registry records no owner generation for this host";
  const verdict = owner.status === "alive"
    ? "is still running"
    : owner.status === "dead"
      ? "no longer exists"
      : "cannot be verified";
  return `the Viewer generation that started it (pid ${owner.identity.pid}) ${verdict}`;
}

export type StructuredHostRegistryRef =
  | { ok: true; ref: StructuredHostKillRef; owner: StructuredHostOwnerGeneration }
  /** The row cannot authorize a signal. Nothing has been signalled. */
  | { ok: false; error: string; owner: StructuredHostOwnerGeneration };

/**
 * A kill reference taken from the durable registry row alone — never from
 * process discovery — for a caller that has no channel to the runtime host
 * generation the row names (#1501). The row is the association: the engine
 * process the Viewer spawned or adopted (`structuredHost.process`, with its
 * start identity and boot epoch) and the generation that claimed it
 * (`claimOwner`). Resource callers bind to the current generation. A durable
 * kill can name its conversation explicitly to retain its admitted predecessor
 * target through succession. Missing identity fields refuse here, before
 * the termination's own fence, so the report can say which field the row lacks.
 */
export function structuredHostKillRefFromRegistry(
  key: SessionKey,
  dependencies: {
    snapshot?: () => RegistryFile;
    owned?: (key: SessionKey) => boolean;
    identityProbe?: ProcessIdentityProbe;
    /** A durable kill's admitted conversation; permits its older generations. */
    conversationId?: ViewerConversationId;
  } = {},
): StructuredHostRegistryRef {
  const file = (dependencies.snapshot ?? (() => agentRegistry().readOnlySnapshot()))();
  const entry = file.entries[sessionKeyId(key)] ?? null;
  const ownerIdentity = entry?.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
  const owner: StructuredHostOwnerGeneration = {
    identity: ownerIdentity,
    status: ownerIdentity ? processIdentityStatus(ownerIdentity, dependencies.identityProbe) : "unrecorded",
  };
  if (!entry) return { ok: false, error: "the registry has no row for this session", owner };
  const process = recordedScopeProcess(entry.structuredHost);
  if (!process) return { ok: false, error: "the registry row names no host process", owner };
  if (key.engine !== "claude" && key.engine !== "codex" && key.engine !== "copilot" && key.engine !== "antigravity") {
    return { ok: false, error: `a ${key.engine} session has no structured host to end`, owner };
  }
  if (typeof process.startIdentity !== "string" || process.startIdentity.length === 0) {
    return { ok: false, error: `host process identity is unknown (pid ${process.pid} was recorded without a start identity)`, owner };
  }
  if (typeof process.bootEpoch !== "string" || process.bootEpoch.length === 0) {
    return { ok: false, error: `host boot epoch is unknown (pid ${process.pid} was recorded without one)`, owner };
  }
  /* Asked again after every await and before every signal of a termination, so
     it reads the rows of this session alone, never the whole history. */
  const conversation = registryConversationsForEntryKey(file, sessionKeyId(key))
    .find((candidate) => dependencies.conversationId
      ? candidate.id === dependencies.conversationId
      : candidate.generations.at(-1)?.id === key.sessionId) ?? null;
  if (!conversation) {
    return { ok: false, error: "the registry row is not the current generation of any conversation", owner };
  }
  const memberships = file.memberships[conversation.id] ?? [];
  return {
    ok: true,
    owner,
    ref: {
      kind: "structured",
      pid: process.pid,
      startIdentity: process.startIdentity,
      bootEpoch: process.bootEpoch,
      engine: key.engine,
      sessionId: key.sessionId,
      conversationId: conversation.id,
      seat: memberships.some((membership) => membership.kind === "orchestrator"),
      turnBusy: conversation.turn.state === "unknown" ? null : conversation.turn.state === "busy",
      owned: (dependencies.owned ?? hasStructuredDeliveryHost)(key),
      lastActiveAt: entry.updatedAt,
    },
  };
}

/**
 * What the registry says about one host *right now*, for the checks a bulk
 * kill must not take from a snapshot that may be minutes old.
 */
interface CurrentStructuredHostState {
  seat: boolean | null;
  turnBusy: boolean | null;
  /** Transcript mtime in ms, the same "no activity for the threshold" clock
      the dialog shows; null when nothing names a transcript to read. */
  lastActiveMs: number | null;
}

export interface StructuredHostKillGateDependencies {
  snapshot?: () => RegistryFile;
  transcriptMtimeMs?: (path: string) => number | null;
  processIdentity?: (pid: number) => string | null;
  now?: () => number;
}

function transcriptMtimeMs(path: string): number | null {
  try {
    return fs.statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function currentStructuredHostState(
  key: SessionKey,
  expected: Readonly<ProcessIdentity>,
  dependencies: StructuredHostKillGateDependencies,
): CurrentStructuredHostState | null {
  const file = (dependencies.snapshot ?? (() => agentRegistry().readOnlySnapshot()))();
  const entry = file.entries[sessionKeyId(key)] ?? null;
  const process = entry?.structuredHost?.process ?? null;
  if (process === null || !sameRecordedProcessIdentity(process, expected)) return null;
  const candidates = registryConversationsForEntryKey(file, sessionKeyId(key));
  const conversation = candidates.find(candidate => candidate.generations.at(-1)?.id === key.sessionId) ?? candidates[0] ?? null;
  if (!entry && !conversation) return null;
  const memberships = conversation ? file.memberships[conversation.id] ?? [] : [];
  const artifactPath = entry?.artifactPath || null;
  const turnBusy = conversation === null || conversation.turn.state === "unknown" ? null : conversation.turn.state === "busy";

  return {
    seat: conversation === null ? null : memberships.some((membership) => membership.kind === "orchestrator"),
    turnBusy,
    lastActiveMs: artifactPath ? (dependencies.transcriptMtimeMs ?? transcriptMtimeMs)(artifactPath) : null,
  };
}

/** Which gesture is asking, because they promise different things: a row kill
    is the operator naming one host, "kill idle" promises the host is settled
    and quiet, and "kill all" promises only that untouched seats survive. */
export type StructuredHostKillIntent =
  | { kind: "row" }
  | { kind: "idle"; hours: number }
  | { kind: "all" };

/**
 * The last snapshot says what may be killed; this says whether it still may.
 *
 * The rail polls every 30 s and its observation may be minutes old, so a host
 * that has since taken the orchestrator seat, started a turn or written to its
 * transcript would otherwise be swept up by a bulk kill that was promised the
 * opposite. Every one of those facts is re-read from the registry here, one
 * step before the signal.
 */
export function structuredHostKillRefusal(
  ref: StructuredHostKillRef,
  intent: StructuredHostKillIntent,
  includeSeat: boolean,
  dependencies: StructuredHostKillGateDependencies = {},
): { status: 409; error: string } | null {
  const current = ref.sessionId === null
    ? null
    : currentStructuredHostState(
        { engine: ref.engine, sessionId: ref.sessionId },
        { pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch },
        dependencies,
      );
  /* A seat either side of the snapshot counts: one taken since collection is
     not in the ref, and one given up since may still be mid-handoff. */
  if ((current?.seat ?? false) || ref.seat) {
    if (!includeSeat) return { status: 409, error: "this host is a live orchestrator seat — tick it to include it" };
  }
  if (intent.kind !== "row" && ((ref.sessionId === null && ref.seat !== true)
    || ref.seat === null
    || (ref.sessionId !== null && (current === null || current.seat === null)))) {
    return { status: 409, error: "this host's orchestrator-seat status is unknown — kill it from its own row" };
  }
  if (intent.kind !== "idle") return null;
  if (current === null) {
    return { status: 409, error: "this host has no idle age to prove — kill it from its own row" };
  }
  if (current.turnBusy) {
    return { status: 409, error: "this host is mid-turn — refresh the resource list" };
  }
  if (current.turnBusy === null) {
    return { status: 409, error: "this host's turn state is unknown — kill it from its own row" };
  }
  if (current.lastActiveMs === null) {
    return { status: 409, error: "this host has no idle age to prove — kill it from its own row" };
  }
  const cutoff = (dependencies.now ?? Date.now)() - intent.hours * 3_600_000;
  if (current.lastActiveMs >= cutoff) {
    return { status: 409, error: "this host has been active since the resource list was taken" };
  }
  return null;
}

/** How long a host may take to honour SIGTERM before the tree is force-killed. */
const TERMINATION_GRACE_MS = 400;
/** How long the whole ladder may run before the survivors are reported as-is. */
const TERMINATION_DEADLINE_MS = 3_000;
const TERMINATION_POLL_MS = 25;

export type StructuredHostTerminationOutcome =
  | { ok: true; via: "runtime" | "process-group" | "already-exited"; pids: number[] }
  | {
      ok: false;
      status: 403 | 409 | 500;
      error: string;
      /** Pids that prevented completion: surviving authorized processes or a
          pid whose kernel identity changed before the next signal. */
      remaining: number[];
      /** The identity each surviving authorized process carried when the tree
          was snapshotted, so a caller can keep it and later prove the survivor
          gone (or still there) without trusting the pid alone (#1501). Empty
          when nothing authorized survived. */
      survivors: ProcessIdentity[];
      /** A runtime termination or signal was attempted; refusals must retain
          its effects even when authority is subsequently lost. */
      terminationStarted?: true;
      /** Runtime release succeeded or the kernel accepted a signal for the
          captured tree. Exit still has to be independently verified. */
      stoppedVia?: "runtime" | "process-group";
      /** The authority this target carried is spent: the pid is no longer the
          process the snapshot listed, so the target is consumed, not retried. */
      stale?: true;
    };

/** A `verified` termination found processes outside the captured tree still
    in the recorded scope and could not release it. Nothing was signalled there;
    the row keeps its scope and refuses a successor. */
export const VERIFIED_SCOPE_STILL_LOADED = "the agent scope still holds processes outside the recorded host tree; they were left running and the scope is retired once systemd collects it";

export interface StructuredHostTerminationDependencies {
  stopOrigin?: HostStopOrigin;
  /** Time left to acquire the recorded-check host fence. */
  fenceWaitMs?: number;
  /** The registry whose row this termination ends. Once the tree is proven
      gone, the row's orphan alarm, if one is recorded, is closed there: the
      host it warned about no longer runs. */
  orphanAlarmRegistry?: import("@/lib/agent/registry").AgentRegistry;
  processIdentity?(pid: number): string | null;
  bootEpoch?(): string | null;
  pidAlive?(pid: number): boolean;
  ppidMap?(): Map<number, number>;
  processGroupId?(pid: number): number | null;
  signal?(pid: number, signal: NodeJS.Signals): void;
  /** Persist every verified identity in the captured tree before any runtime
      release or process signal can make a child disappear from observation. */
  persistCapturedTree?(identities: readonly ProcessIdentity[]): boolean | Promise<boolean>;
  /** Undo that capture. Called once, and only when the termination was refused
      before its first effect: the runtime released nothing and nothing was
      signalled, so the row owes the capture nothing. */
  withdrawCapturedTree?(): void | Promise<void>;
  /** Told once, the moment this termination has had an effect: the runtime
      released the host, or the first signal is about to be sent. From here the
      row and the transcript change because of this termination, so a caller
      comparing them against what it observed beforehand stops comparing. */
  onFirstEffect?(): void;
  terminateOwnedHost?(key: SessionKey, expected: ProcessIdentity,
    authorizeAsync?: () => Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null>,
    onAccepted?: () => void): Promise<boolean>;
  retireRegistryEntry?(key: SessionKey, expected: ProcessIdentity, confirmed: readonly ProcessIdentity[], custody: StructuredHostCustody | null, confirmedScope?: AgentScopeIdentity | null,
    /** The root's whole process tree was captured and is confirmed gone. */
    treeConfirmed?: boolean): boolean | void | Promise<boolean | void>;
  /** Captured from the caller's registry before this termination can await. */
  registryCustody?: StructuredHostCustody | null;
  scope?: AgentScopeIdentity | null;
  stopScope?: typeof stopAgentScope;
  /** Which members of the recorded agent scope this termination may signal.
      `all` (the default, for an explicit stop) kills every process in the
      cgroup once the captured tree is gone. `verified` signals only the
      identities captured from the recorded root's tree and retained
      survivors: whatever else the scope still holds was started there but
      can no longer be proven part of this host (a detached test run outlives
      its exited engine for hours), so the scope is left to finish, and the
      row is retired once systemd has collected it or `releaseScope` has put
      it on record. Automatic recovery uses `verified`. */
  scopeMembers?: "all" | "verified";
  /** systemd LoadState of the recorded scope, read by `verified`. */
  scopeLoadState?(scope: AgentScopeIdentity): Promise<string>;
  /** `verified` only: asked when the recorded engine and its captured tree are
      gone and the scope is still loaded. True once the scope was put on record
      as released: the row then lets go of it, its processes run on, and a
      successor starts in its own scope. A throw refuses the termination. */
  releaseScope?(scope: AgentScopeIdentity): Promise<boolean>;
  /** What earlier engines of this conversation left running in scopes their
      rows released. An explicit stop ends it with the host, before the row is
      retired, so a refused one is retried as the same stop. An automatic stop
      that ends its own scope sets this and leaves it running; `verified`
      always does. */
  keepReleasedScopes?: boolean;
  /** `verified` only: the agent's own running background commands, which this
      termination leaves running. They are never captured or signalled. A
      function is asked once, only when the live engine has descendants, so a
      stop with nothing to spare reads no transcript. */
  spareBackgroundCommands?: BackgroundCommandSpare | null | (() => Promise<BackgroundCommandSpare | null>);
  /** Previously captured descendants whose root may have exited between retries. */
  retainedSurvivors?: readonly ProcessIdentity[];
  /** Another stop captured the whole tree from this live root before it
      signalled that root, and this termination finishes it. The tree still has
      to have been followed to its exit since. */
  retainedTreeStopped?: boolean;
  protectedPids?(): Set<number>;
  /** The caller's own authority over this target, asked again after every
      asynchronous boundary and one step before each signal (#1501): a seat
      taken, or the registry row rebound to another process, while the
      runtime path or the grace period was awaited must refuse the signal that
      follows. Returning a refusal ends the termination with nothing further
      sent. */
  authorize?(): { status: 403 | 409; error: string } | null;
  /** Durable authority, read before the synchronous signal/identity fences. */
  authorizeAsync?(): Promise<{ status: 403 | 409; error: string } | null>;
  sleep?(ms: number): Promise<void>;
  graceMs?: number;
  deadlineMs?: number;
}

/**
 * The viewer, the runtime host that started it, and the shell that started
 * that: the processes a kill must never reach whatever a snapshot claimed. A
 * host is spawned detached, so it can never be one of our own ancestors —
 * finding a pid here means the snapshot is wrong, and refusing is the answer.
 */
function ownAncestry(): Set<number> {
  const ancestry = new Set<number>([process.pid]);
  let pid: number | null = process.pid;
  for (let depth = 0; depth < 32 && pid !== null; depth += 1) {
    pid = procBackend.readPpid(pid);
    if (pid !== null) ancestry.add(pid);
  }
  return ancestry;
}

/** Whether a stop signalled this root's whole tree and all of it was followed
    to its exit. Unknown after a restart. */
export function structuredTreeWasStopped(root: Readonly<ProcessIdentity>): boolean {
  const tree = stoppingHostTree(root);
  return Boolean(tree?.stopped && tree.proven());
}

/** A signal that lost its race with an exiting process changed nothing; any
    other refusal (EPERM above all) means the tree outlived the attempt and
    the caller must hear about it rather than read success. */
function signalErrorCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : null;
}

/**
 * Ends one structured host and everything under it.
 *
 * Through the runtime's own lifecycle when it still holds *this* host — that
 * releases the engine host — and by process group when it does not, which is
 * the only thing that reaches a released or orphaned host (`conversation_action
 * kill` answers "structured runtime host is unavailable" for those, #1199).
 * Either way the sweep runs:
 * the `nsenter`/`setpriv`/shell wrapper and every descendant get SIGTERM once,
 * then SIGKILL once for whatever is still standing. The registry row is retired
 * only when the tree is confirmed gone, and only while it still names the pid
 * this kill was authorized for.
 */
export async function terminateStructuredHostTree(
  ref: StructuredHostKillRef,
  dependencies: StructuredHostTerminationDependencies = {},
): Promise<StructuredHostTerminationOutcome> {
  const outcome = await withRecordedHostFence(ref, () => terminateStructuredHostTreeFenced(ref, dependencies),
    { waitMs: dependencies.fenceWaitMs });
  if (outcome.ok && ref.sessionId && dependencies.orphanAlarmRegistry) {
    const key: SessionKey = { engine: ref.engine, sessionId: ref.sessionId };
    try {
      const { closeOrphanedHostAlarm } = await import("./orphanedHostAlarm");
      await closeOrphanedHostAlarm(dependencies.orphanAlarmRegistry, key);
    } catch (error) {
      console.error("[structured hosts] orphaned host alarm closure after a stop deferred", { key: sessionKeyId(key), error: String(error) });
    }
  }
  return outcome;
}

/** Ends what the exited engines of a conversation left running in scopes their
    rows released, and returns the units. For an explicit stop; throws when one
    could not be stopped, and that scope stays on record. */
export async function stopConversationReleasedScopes(
  registry: ReturnType<typeof agentRegistry>,
  conversationId: string,
  options: Parameters<typeof stopReleasedAgentScopes>[2],
): Promise<string[]> {
  return stopReleasedAgentScopes(registry.filename, ownsReleasedScope(registry, conversationId), options);
}

const ownsReleasedScope = (registry: ReturnType<typeof agentRegistry>, conversationId: string) => {
  const owner = registry.canonicalConversationId(conversationId as ViewerConversationId);
  return (key: string) => registryConversationsForEntryKey(registry.readOnlySnapshot(), key).at(-1)?.id === owner;
};

/** Whether a conversation has released scopes on record. Records that cannot
    be listed count as some: the stop then ends the host and reports them. */
async function hasReleasedScopes(registry: ReturnType<typeof agentRegistry>, conversationId: string): Promise<boolean> {
  try { return (await releasedAgentScopes(registry.filename)).some(({ key }) => ownsReleasedScope(registry, conversationId)(key)); }
  catch { return true; }
}

/** Finish a migration's revoked writer, including after a Viewer restart.
 * The archived row keeps its process identity until this stop is confirmed. */
export async function retireMigratedStructuredHost(
  registry: ReturnType<typeof agentRegistry>,
  conversationId: ViewerConversationId,
  key: SessionKey,
  operationId: string,
): Promise<void> {
  const snapshot = () => registry.startupHostSnapshot(key);
  const id = sessionKeyId(key);
  const file = snapshot();
  const entry = file.entries[id];
  if (!entry?.structuredWriterRetired || !entry.structuredHost) return;
  const process = recordedScopeProcess(entry.structuredHost);
  const scope = recordedAgentScope(entry.structuredHost);
  const custody = { claimEpoch: entry.claimEpoch, claimOwner: entry.claimOwner,
    writerClaimEpoch: entry.structuredHost.writerClaimEpoch, process };
  const authorize = () => {
    const current = snapshot();
    const row = current.entries[id];
    const conversation = current.conversations[conversationId];
    const root = recordedScopeProcess(row?.structuredHost);
    if (!conversation || conversation.engine !== key.engine
      || conversation.generations.at(-1)?.id === key.sessionId
      || !conversation.generations.some(generation => generation.id === key.sessionId && generation.archivedAt
        && generation.path === row?.artifactPath)
      || branchSharesRootHost(registry, conversation)
      || !row?.structuredWriterRetired || row.claimEpoch !== custody.claimEpoch
      || (row.claimOwner !== custody.claimOwner && row.claimOwner !== null)
      || row.structuredHost?.writerClaimEpoch !== custody.writerClaimEpoch
      || (root && process ? !sameRecordedProcessIdentity(root, process) : root !== process)
      || !sameAgentScope(recordedAgentScope(row.structuredHost), scope)) {
      return { status: 409 as const, error: "migrated structured host custody changed before retirement" };
    }
    return null;
  };
  const write = <T>(label: string, action: () => T) => registry.deliveryWriteOrBusy({ label, operationId }, action);
  if (!process) {
    if (scope) throw new Error("migrated structured scope has no recorded process identity");
    await write("migration.retire-writer", () => {
      if (authorize()) return;
      registry.terminateInactiveStructuredHost(conversationId, key);
    });
    return;
  }
  const built = structuredHostKillRefFromRegistry(key, { snapshot: () => file, conversationId });
  if (!built.ok) throw new Error(built.error);
  const ref = built.ref;
  const refusal = authorize();
  if (refusal) throw new Error(refusal.error);
  const source = "migration.retire-writer";
  let capture: ReturnType<typeof registry.captureStructuredTerminationSurvivors> = null;
  const outcome = await terminateStructuredHostTree(ref, {
    stopOrigin: { path: "migration-retire-writer", operationId },
    orphanAlarmRegistry: registry,
    fenceWaitMs: TERMINATION_DEADLINE_MS,
    keepReleasedScopes: true,
    registryCustody: custody,
    scope,
    retainedSurvivors: entry.structuredTerminationSurvivors,
    authorize,
    persistCapturedTree: identities => write(source, () => {
      if (authorize()) return false;
      capture = registry.captureStructuredTerminationSurvivors(key, ref, identities, source);
      return capture !== null;
    }),
    withdrawCapturedTree: () => write(source, () => {
      if (capture) registry.withdrawStructuredTerminationSurvivors(key, ref, capture, source);
    }),
    retireRegistryEntry: (key, expected, confirmed, expectedCustody, confirmedScope, treeConfirmed) => write(source, () =>
      registry.terminateStructuredHost(key, expected, confirmed, expectedCustody, confirmedScope, treeConfirmed)),
  });
  if (!outcome.ok) throw new Error(outcome.error);
}

async function terminateStructuredHostTreeFenced(
  ref: StructuredHostKillRef,
  dependencies: StructuredHostTerminationDependencies,
): Promise<StructuredHostTerminationOutcome> {
  const identityOf = dependencies.processIdentity ?? ((pid: number) => procBackend.processIdentity(pid));
  const alive = dependencies.pidAlive ?? ((pid: number) => procBackend.pidAlive(pid));
  const bootEpoch = dependencies.bootEpoch ?? systemBootEpoch;
  const identityProbe: ProcessIdentityProbe = { processIdentity: identityOf, pidAlive: alive, bootEpoch };
  const ppids = dependencies.ppidMap ?? (() => procBackend.ppidMap());
  const groupOf = dependencies.processGroupId ?? linuxProcessGroupId;
  const watchProbe: StoppingTreeProbe | null = dependencies.processIdentity || dependencies.pidAlive || dependencies.bootEpoch
    || dependencies.ppidMap || dependencies.processGroupId
    ? { ...identityProbe, ppidMap: ppids, processGroupId: groupOf, conclusive: true } : null;
  const signal = dependencies.signal ?? ((pid: number, value: NodeJS.Signals) => { process.kill(pid, value); });
  const { pid } = ref;
  const key: SessionKey | null = ref.sessionId ? { engine: ref.engine, sessionId: ref.sessionId } : null;
  const defaultRegistry = !dependencies.retireRegistryEntry && key ? agentRegistry() : null;
  const registryCustody = dependencies.registryCustody !== undefined
    ? dependencies.registryCustody
    : key && defaultRegistry
      ? (() => {
        const entry = defaultRegistry.readOnlySnapshot().entries[sessionKeyId(key)];
        return entry ? { claimEpoch: entry.claimEpoch, claimOwner: entry.claimOwner,
          writerClaimEpoch: entry.structuredHost?.writerClaimEpoch ?? null,
          process: recordedScopeProcess(entry.structuredHost) } : null;
      })()
      : null;
  const scope = dependencies.scope !== undefined ? dependencies.scope
    : key && defaultRegistry ? recordedAgentScope(defaultRegistry.readOnlySnapshot().entries[sessionKeyId(key)]?.structuredHost) : null;
  const retireRegistry = dependencies.retireRegistryEntry
    ?? ((target: SessionKey, expected: ProcessIdentity, confirmed: readonly ProcessIdentity[], custody: StructuredHostCustody | null, confirmedScope?: AgentScopeIdentity | null, treeConfirmed?: boolean) =>
      defaultRegistry!.deliveryWriteOrBusy({ label: "termination.retire" },
        () => defaultRegistry!.terminateStructuredHost(target, expected, confirmed, custody, confirmedScope, treeConfirmed)));
  const retire = (target: SessionKey, expected: ProcessIdentity, confirmed: readonly ProcessIdentity[], custody: StructuredHostCustody | null,
    treeStopped = false) => {
    // An emptied scope held every descendant. A released one still holds
    // processes this host started, whatever else was confirmed.
    const treeConfirmed = !scopeReleased && (scopeEnded || treeStopped);
    return scope || treeConfirmed ? retireRegistry(target, expected, confirmed, custody, scope, treeConfirmed)
      : retireRegistry(target, expected, confirmed, custody);
  };
  const terminateOwned = dependencies.terminateOwnedHost ?? terminateStructuredDeliveryHost;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const graceMs = dependencies.graceMs ?? TERMINATION_GRACE_MS;
  const deadlineMs = dependencies.deadlineMs ?? TERMINATION_DEADLINE_MS;

  if (!Number.isSafeInteger(pid) || pid <= 1) return { ok: false, status: 409, error: "host pid is invalid", remaining: [], survivors: [] };
  if (typeof ref.startIdentity !== "string" || ref.startIdentity.length === 0) {
    return { ok: false, status: 409, error: "host process identity is unknown — refresh the resource list", remaining: [], survivors: [] };
  }
  if (typeof ref.bootEpoch !== "string" || ref.bootEpoch.length === 0) {
    return { ok: false, status: 409, error: "host boot epoch is unknown — refresh the resource list", remaining: [], survivors: [] };
  }
  const expected: ProcessIdentity = { pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch };

  if (scope?.bootEpoch && scope.bootEpoch !== expected.bootEpoch) {
    return { ok: false, status: 409, error: "agent scope and host boot identities disagree", remaining: [], survivors: [] };
  }
  if (scope && defaultRegistry && (!registryCustody?.process
    || !sameRecordedProcessIdentity(registryCustody.process, expected))) {
    return { ok: false, status: 409, error: "structured scope belongs to a different host", remaining: [], survivors: [], stale: true };
  }
  const spareSource = dependencies.scopeMembers === "verified" ? dependencies.spareBackgroundCommands ?? null : null;
  let scopeEnded = false;
  let scopeReleased = false;
  const endScope = async (): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null> => {
    if (!scope || scopeEnded) return null;
    try {
      const denied = await dependencies.authorizeAsync?.();
      if (denied) throw new Error(denied.error);
      if (dependencies.scopeMembers === "verified") {
        // Observe collection; never signal the cgroup. Members outside the
        // captured tree are not proven to be this host's.
        const refusal = dependencies.authorize?.();
        if (refusal) throw new Error(refusal.error);
        const current = bootEpoch();
        if (!scope.bootEpoch) throw new Error("agent scope boot identity changed");
        // A previous kernel cannot retain its transient unit, and a current
        // unit reusing its name is unrelated: it receives no query either.
        if (!differentKernelBoot(scope.bootEpoch, current)) {
          if (scope.bootEpoch !== current) throw new Error("agent scope boot identity changed");
          const state = await (dependencies.scopeLoadState
            ?? ((target: AgentScopeIdentity) => agentScopeCommand(["show", "--value", "-p", "LoadState", target.unit])))(scope);
          if (state !== "not-found") {
            if (!await dependencies.releaseScope?.(scope)) throw new Error(VERIFIED_SCOPE_STILL_LOADED);
            scopeReleased = true;
          }
        }
        const deniedAfter = await dependencies.authorizeAsync?.() ?? dependencies.authorize?.();
        if (deniedAfter) throw new Error(deniedAfter.error);
        scopeEnded = true;
        return null;
      }
      await (dependencies.stopScope ?? stopAgentScope)(scope, { bootEpoch, authorizeAsync: async () => {
        const denied = await dependencies.authorizeAsync?.();
        if (denied) throw new Error(denied.error);
      }, authorize: () => {
        const refusal = dependencies.authorize?.();
        if (refusal) throw new Error(refusal.error);
        if (defaultRegistry && key) {
          const entry = defaultRegistry.readOnlySnapshot().entries[sessionKeyId(key)];
          const currentProcess = recordedScopeProcess(entry?.structuredHost);
          if (!entry || entry.claimEpoch !== registryCustody?.claimEpoch
            || entry.structuredHost?.writerClaimEpoch !== registryCustody?.writerClaimEpoch
            || !currentProcess || !sameRecordedProcessIdentity(currentProcess, expected)
            || !sameAgentScope(recordedAgentScope(entry.structuredHost), scope)) throw new Error("structured scope target changed");
        }
      } });
      scopeEnded = true;
      const refused = await dependencies.authorizeAsync?.() ?? dependencies.authorize?.();
      if (refused) throw new Error(refused.error);
      return null;
    } catch (error) {
      return { ok: false, status: 409, error: error instanceof Error ? error.message : "agent scope termination failed", remaining: [], survivors: [] };
    }
  };

  const releasedRegistry = dependencies.scopeMembers === "verified" || dependencies.keepReleasedScopes || !key ? null
    : dependencies.orphanAlarmRegistry ?? defaultRegistry;
  const releasedConversation = releasedRegistry && key
    ? ref.conversationId ?? registryConversationsForEntryKey(releasedRegistry.readOnlySnapshot(), sessionKeyId(key)).at(-1)?.id ?? null : null;
  /* Asked before the first effect. A released host gives its claim up by its
     own terminal write, and any wait between the ladder and the retirement lets
     that write in first: the row then refuses to retire and keeps naming the
     dead host. A stop with no released scope to end adds no such wait. */
  const releasedScopes = releasedRegistry && releasedConversation
    ? await hasReleasedScopes(releasedRegistry, releasedConversation) : false;
  const endScopes = !releasedScopes || !releasedRegistry || !releasedConversation ? endScope : async (): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null> => {
    const refused = await endScope();
    if (refused) return refused;
    try {
      await stopConversationReleasedScopes(releasedRegistry, releasedConversation, {
        stopScope: dependencies.stopScope,
        bootEpoch,
        authorizeAsync: async () => {
          const denied = await dependencies.authorizeAsync?.();
          if (denied) throw new Error(denied.error);
        },
        authorize: () => {
          const denied = dependencies.authorize?.();
          if (denied) throw new Error(denied.error);
        },
      });
      return null;
    } catch (error) {
      return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error), remaining: [], survivors: [] };
    }
  };

  const currentBoot = bootEpoch();
  if (scope?.bootEpoch && differentKernelBoot(scope.bootEpoch, currentBoot)) {
    // A reboot ended this scope and its old processes. Numeric PIDs, including
    // our own ancestors, may now name unrelated processes; never inspect or
    // signal those namesakes while discharging the old registry custody.
    const retained = dependencies.retainedSurvivors ?? [];
    if (retained.some(identity => !identity.bootEpoch || !differentKernelBoot(identity.bootEpoch, currentBoot))) {
      return { ok: false, status: 409, error: "retained process has no previous-kernel proof", remaining: [], survivors: [] };
    }
    const refused = await endScopes();
    if (refused) return refused;
    if (key && await retire(key, expected, retained, registryCustody) === false) {
      return { ok: false, status: 409, error: "structured host changed before registry retirement", remaining: [], survivors: [] };
    }
    return { ok: true, via: "already-exited", pids: retained.map(identity => identity.pid) };
  }
  if ((dependencies.protectedPids ?? ownAncestry)().has(pid)) {
    return { ok: false, status: 403, error: "this pid belongs to the viewer's own process chain", remaining: [], survivors: [] };
  }

  const initialStatus = processIdentityStatus(expected, identityProbe);
  /* A captured process that ran on after its root died can have started more.
     Only the watch of the stop that read this tree knows them. */
  const earlierTree = initialStatus === "dead" ? stoppingHostTree(expected) : null;
  earlierTree?.observe();
  const retainedSurvivors: ProcessIdentity[] = [...dependencies.retainedSurvivors ?? []];
  for (const member of earlierTree?.identities() ?? []) {
    if (member.pid !== pid && !retainedSurvivors.some(known => known.pid === member.pid)) retainedSurvivors.push(member);
  }
  const retainedTreeStopped = () => Boolean(earlierTree
    && (dependencies.retainedTreeStopped === true || earlierTree.stopped) && earlierTree.proven());
  if (initialStatus === "dead" && !alive(pid)) {
    const retained = retainedSurvivors;
    const stillUnresolved = retained.filter(identity => {
      try { return processIdentityStatus(identity, identityProbe) !== "dead" || alive(identity.pid); }
      catch { return true; }
    });
    if (stillUnresolved.length === 0) {
      const refused = await endScopes();
      if (refused) return refused;
      if (key && await retire(key, expected, retained, registryCustody, retainedTreeStopped()) === false) {
        return { ok: false, status: 409, error: "structured host changed before registry retirement", remaining: [], survivors: [] };
      }
      return { ok: true, via: "already-exited", pids: retained.map(identity => identity.pid) };
    }
  }
  if (initialStatus === "unverified") {
    return { ok: false, status: 409, error: "host process identity cannot be verified — refresh the resource list", remaining: [], survivors: [] };
  }
  /* The fence the whole endpoint rests on: this pid must still be the process
     the snapshot listed, or the kernel handed it to something else. */
  if (initialStatus === "dead" && alive(pid)) {
    return { ok: false, status: 409, error: "host has changed — refresh the resource list", remaining: [], survivors: [], stale: true };
  }

  /* Snapshot the tree before anything dies: a reparented child is invisible to
     a ppid walk taken after the root is gone. */
  const treeReadAt = performance.now();
  const processParents = ppids();
  const rootAlive = initialStatus === "alive";
  const tree = rootAlive ? descendantPids(pid, processParents) : [];
  /* A host is spawned detached, so it leads its own group. Signalling the
     group reaches reparented members that a descendant walk cannot see. Add
     every observed member to the identity snapshot before granting that wider
     signal; any observed member without a verifiable identity refuses the kill. */
  let groupLeader = rootAlive && groupOf(pid) === pid ? pid : null;
  if (groupLeader !== null) {
    const known = new Set(tree);
    for (const candidate of processParents.keys()) {
      if (!known.has(candidate) && groupOf(candidate) === groupLeader) {
        known.add(candidate);
        tree.push(candidate);
      }
    }
  }
  /* The agent's own running background commands leave the capture: they
     are never signalled, and the group signal is given up when one of them
     shares the engine's process group. */
  const spare = spareSource && tree.some(candidate => candidate !== pid)
    ? await (typeof spareSource === "function" ? spareSource() : spareSource) : null;
  const spared = spare ? spare.spared(tree, processParents) : new Set<number>();
  spared.delete(pid);
  let groupSignalAllowed = true;
  if (spared.size > 0) {
    if (groupLeader !== null && [...spared].some(candidate => groupOf(candidate) === groupLeader)) {
      groupLeader = null;
      groupSignalAllowed = false;
    }
    for (let index = tree.length - 1; index >= 0; index--) if (spared.has(tree[index]!)) tree.splice(index, 1);
  }
  const identities = new Map<number, ProcessIdentity>([[pid, expected]]);
  for (const retained of retainedSurvivors) {
    const prior = identities.get(retained.pid);
    if (prior && (prior.startIdentity !== retained.startIdentity || prior.bootEpoch !== retained.bootEpoch)) {
      return { ok: false, status: 409, error: `process ${retained.pid} identity changed before retry`, remaining: [retained.pid], survivors: [], stale: true };
    }
    identities.set(retained.pid, retained);
    if (!tree.includes(retained.pid)) tree.push(retained.pid);
  }
  for (const candidate of tree) {
    if (identities.has(candidate)) continue;
    const candidateIdentity = identityOf(candidate);
    if (candidateIdentity !== null) {
      if (candidate === pid && candidateIdentity !== ref.startIdentity) {
        return {
          ok: false,
          status: 409,
          error: "host process identity changed before signalling — refresh the resource list",
          remaining: [pid],
          survivors: [],
          stale: true,
        };
      }
      identities.set(candidate, captureProcessIdentity(candidate, identityProbe, candidateIdentity));
      continue;
    }
    if (alive(candidate)) {
      return {
        ok: false,
        status: 409,
        error: `process ${candidate} identity is unknown — refresh the resource list`,
        remaining: [candidate],
        survivors: [],
      };
    }
  }
  /* From here to the last exit the tree is watched, through every wait below:
     a captured process can start another one at any moment. A stop that spares
     commands proves no tree, and cannot tell a new command from a new helper. */
  const watch = spared.size > 0 ? null : earlierTree ?? watchHostTree(expected, tree.flatMap(candidate => {
    const identity = identities.get(candidate);
    return identity && !retainedSurvivors.includes(identity) ? [identity] : [];
  }), { readAt: treeReadAt, partial: !rootAlive, ...(watchProbe ? { probe: watchProbe } : {}) });
  watch?.include(retainedSurvivors);
  /* A partial termination can outlive this caller. Keep the complete captured
     identity set durable before the first effect, so a restart can finish the
     same kill without trying to rediscover reparented children. */
  const capturedIdentities = [...identities.values()];
  if (dependencies.persistCapturedTree && !await dependencies.persistCapturedTree(capturedIdentities)) {
    if (rootAlive) dropHostTree(expected);
    return {
      ok: false,
      status: 409,
      error: dependencies.authorize?.()?.error ?? "structured termination evidence could not be persisted",
      remaining: tree.filter(candidate => alive(candidate)),
      survivors: capturedIdentities.filter(identity => {
        try { return processIdentityStatus(identity, identityProbe) !== "dead"; }
        catch { return true; }
      }),
    };
  }
  let terminationStarted = false;
  let completed = false;
  let rootKilled = false;
  /* The tree is whole only when it was walked from the live root, nothing in
     it was spared and every member was followed to its exit. It counts as
     stopped only once this termination had an effect. */
  const wholeTreeStopped = () => rootAlive ? terminationStarted && watch?.proven() === true : retainedTreeStopped();
  const rootExited = () => {
    try { return processIdentityStatus(expected, identityProbe) === "dead"; } catch { return false; }
  };
  let stoppedVia: "runtime" | "process-group" | undefined;
  /* Asking the runtime is not an effect: an answer of false means it holds
     nothing of this host and ended nothing, so a refusal that follows still
     owes the row its capture back. */
  const markStarted = () => {
    if (terminationStarted) return;
    terminationStarted = true;
    dependencies.onFirstEffect?.();
  };
  const partialEvidence = () => {
    if (!terminationStarted) return { survivors: [] as ProcessIdentity[] };
    const survivors = [...identities.values()].filter((identity) => {
      try { return processIdentityStatus(identity, identityProbe) !== "dead"; }
      catch { return true; }
    });
    return { survivors, terminationStarted: true as const, ...(stoppedVia ? { stoppedVia } : {}) };
  };
  const identityRefusal = (): Extract<StructuredHostTerminationOutcome, { ok: false }> | null => {
    for (const [candidate, expectedIdentity] of identities) {
      const status = processIdentityStatus(expectedIdentity, identityProbe);
      // A process that exits between the reads of one status is unverified there and gone here.
      if (status === "alive" || !alive(candidate)) continue;
      return {
        ok: false,
        status: 409,
        error: status === "unverified"
          ? candidate === pid
            ? "host process identity cannot be verified before signalling — refresh the resource list"
            : `process ${candidate} identity cannot be verified before signalling — refresh the resource list`
          : candidate === pid
            ? "host process identity changed before signalling — refresh the resource list"
            : `process ${candidate} identity changed before signalling — refresh the resource list`,
        remaining: [candidate],
        ...partialEvidence(),
        ...(candidate === pid ? { stale: true as const } : {}),
      };
    }
    return null;
  };
  /* Identity says the pid is still the process; authority says this caller may
     still end it. Both are asked at the same points, and either refusal stops
     the ladder before the next signal. */
  const authorityRefusal = (): Extract<StructuredHostTerminationOutcome, { ok: false }> | null => {
    if (recordedOwnerHeld({ pid: ref.pid, startIdentity: ref.startIdentity, bootEpoch: ref.bootEpoch ?? null })) return {
      ok: false, status: 409, error: "recorded check still owns this native host", remaining: survivors(), ...partialEvidence(),
    };
    const refused = dependencies.authorize?.() ?? null;
    if (!refused) return null;
    return { ok: false, status: refused.status, error: refused.error, remaining: survivors(), ...partialEvidence() };
  };
  const readAuthority = async (): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null> => {
    const refused = await dependencies.authorizeAsync?.() ?? null;
    return refused ? { ok: false, status: refused.status, error: refused.error, remaining: survivors(), ...partialEvidence() } : null;
  };
  const survivors = () => tree.filter((candidate) => alive(candidate));
  /* Ownership is asked at kill time, never read off the snapshot: the seat may
     have been given up since it was taken, or given to a replacement host —
     which is why the process this kill was authorized for goes with the ask.
     False means nothing the runtime holds is ours to end through it: the
     released/orphaned case, which only the process group reaches. */
  let runtimeFailureReason: string | null = null;
  try {
    const refusedBeforeRuntime = await readAuthority() ?? authorityRefusal();
    if (refusedBeforeRuntime) return refusedBeforeRuntime;
    let runtimeFailure = false;
    if (key && rootAlive && (dependencies.retainedSurvivors?.length ?? 0) === 0) {
      try {
        if (await withHostStopOrigin(dependencies.stopOrigin ?? { path: "structured-host-kill", operationId: key.sessionId },
          () => terminateOwned(key, expected, async () => await readAuthority() ?? authorityRefusal(), () => {
            stoppedVia = "runtime";
            markStarted();
          }))) {
          stoppedVia = "runtime";
          markStarted();
        }
      } catch (error) {
        /* A release that threw may have ended the host before it failed. */
        markStarted();
        runtimeFailure = true;
        runtimeFailureReason = error instanceof Error ? error.message : String(error);
        const changed = identityRefusal();
        if (changed) return changed;
      }
    }

    /* The runtime path may await health/release work. The pid must cross the
       kernel identity fence again after that boundary: a session key may have
       been rebound while we waited, and a recycled group leader must never
       receive the fallback signal. The caller's authority crosses it too. */
    const refusedAfterRuntime = await readAuthority() ?? authorityRefusal();
    if (refusedAfterRuntime) return runtimeFailureReason
      ? { ...refusedAfterRuntime, error: `${refusedAfterRuntime.error}; runtime cleanup failed: ${runtimeFailureReason}` }
      : refusedAfterRuntime;
    const changedAfterRuntime = identityRefusal();
    if (changedAfterRuntime) return changedAfterRuntime;

    const refusals: string[] = [];
    const signalOnce = (target: number, value: NodeJS.Signals) => {
      markStarted();
      try {
        const changed = identityRefusal();
        if (changed) throw new Error(changed.error);
        signal(target, value);
        stoppedVia ??= "process-group";
        return true;
      } catch (error) {
        const code = signalErrorCode(error);
        /* ESRCH is the process exiting between the check and the signal. */
        if (code !== "ESRCH") refusals.push(`${value} on ${target < 0 ? `group ${-target}` : target}: ${code ?? "failed"}`);
        return false;
      }
    };
    /* Takes in what the tree started since it was last read, and puts it on
       record before any signal. */
    const absorbLate = async (): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | ProcessIdentity[]> => {
      watch?.observe();
      const late = (watch?.identities() ?? []).filter(identity => !identities.has(identity.pid));
      if (late.length === 0) return late;
      for (const identity of late) {
        identities.set(identity.pid, identity);
        tree.push(identity.pid);
      }
      if (dependencies.persistCapturedTree && !await dependencies.persistCapturedTree([...identities.values()])) {
        return { ok: false, status: 409, error: dependencies.authorize?.()?.error ?? "structured termination evidence could not be persisted", remaining: survivors(), ...partialEvidence() };
      }
      return late;
    };
    const signalLate = async (late: readonly ProcessIdentity[], value: NodeJS.Signals): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null> => {
      for (const identity of late) {
        if (!alive(identity.pid)) continue;
        const refused = await readAuthority() ?? authorityRefusal() ?? identityRefusal();
        if (refused) return refused;
        signalOnce(identity.pid, value);
      }
      return null;
    };
    /* Exactly one signal per process: the group signal already reaches every
       member, so only the descendants that left it (a child that called
       setsid, a reparented grandchild) are signalled individually. */
    const sweep = async (value: NodeJS.Signals): Promise<Extract<StructuredHostTerminationOutcome, { ok: false }> | null> => {
      const late = await absorbLate();
      if (!Array.isArray(late)) return late;
      const refused = await readAuthority() ?? authorityRefusal();
      if (refused) return refused;
      const changed = identityRefusal();
      if (changed) return changed;
      const withdraw = withHostStopOrigin(dependencies.stopOrigin ?? { path: "structured-host-kill", operationId: ref.sessionId ?? String(pid) },
        () => processIdentityStatus(expected, identityProbe) === "alive" ? recordHostStop(expected, value, "structured-host-kill") : undefined);
      let hostSignalled = false;
      try {
        // A freshly spawned detached child can still be between fork and
        // setsid during the first census. Receipt I/O and writer admission let
        // it finish that transition. Ask again before choosing the signal's
        // scope, while the recorded root still proves ownership of its group.
        if (groupLeader === null && groupSignalAllowed && processIdentityStatus(expected, identityProbe) === "alive" && groupOf(pid) === pid) {
          groupLeader = pid;
          let added = false;
          for (const candidate of ppids().keys()) {
            if (identities.has(candidate) || groupOf(candidate) !== groupLeader) continue;
            if (spared.has(candidate)) {
              // A spared command in the group: signal each captured process alone.
              groupLeader = null;
              groupSignalAllowed = false;
              break;
            }
            const identity = identityOf(candidate);
            if (identity === null) {
              if (alive(candidate)) return { ok: false, status: 409, error: `process ${candidate} identity is unknown before signalling`, remaining: survivors(), ...partialEvidence() };
              continue;
            }
            identities.set(candidate, captureProcessIdentity(candidate, identityProbe, identity));
            tree.push(candidate);
            added = true;
          }
          if (added && dependencies.persistCapturedTree && !await dependencies.persistCapturedTree([...identities.values()])) {
            return { ok: false, status: 409, error: dependencies.authorize?.()?.error ?? "structured termination evidence could not be persisted", remaining: survivors(), ...partialEvidence() };
          }
          const refused = await readAuthority() ?? authorityRefusal();
          if (refused) return refused;
          const changed = identityRefusal();
          if (changed) return changed;
        }
        const standing = survivors();
        if (groupLeader !== null && standing.some((candidate) => groupOf(candidate) === groupLeader)) {
          const includesRoot = standing.includes(pid) && groupOf(pid) === groupLeader;
          const sent = signalOnce(-groupLeader, value);
          if (includesRoot && sent) hostSignalled = true;
        }
        for (const candidate of standing) {
          if (groupLeader !== null && groupOf(candidate) === groupLeader) continue;
          const refused = await readAuthority() ?? authorityRefusal();
          if (refused) return refused;
          const changed = identityRefusal();
          if (changed) return changed;
          const sent = signalOnce(candidate, value);
          if (candidate === pid && sent) hostSignalled = true;
        }
        return null;
      } finally {
        if (!hostSignalled) withdraw?.();
        else if (value === "SIGKILL") rootKilled = true;
      }
    };

    const changedBeforeTerm = await sweep("SIGTERM");
    if (changedBeforeTerm) return changedBeforeTerm;
    const startedAt = Date.now();
    let escalated = false;
    for (;;) {
      // Read before the walk: a walk that follows the last exit also looks for
      // what the exited processes left behind.
      const standing = survivors().length > 0;
      const late = await absorbLate();
      if (!Array.isArray(late)) return late;
      if (!standing && late.length === 0) break;
      const refusedLate = await signalLate(late, escalated ? "SIGKILL" : "SIGTERM");
      if (refusedLate) return refusedLate;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= deadlineMs) break;
      if (!escalated && elapsed >= graceMs) {
        escalated = true;
        const changedBeforeKill = await sweep("SIGKILL");
        if (changedBeforeKill) return changedBeforeKill;
      }
      await sleep(TERMINATION_POLL_MS);
    }

    const changedBeforeResult = identityRefusal();
    if (changedBeforeResult) return changedBeforeResult;
    const remaining = survivors();
    if (remaining.length > 0 || refusals.length > 0) {
      /* Partial is not success: the registry row keeps describing the host that
         is still running, and the target keeps its authority for a retry. */
      let error: string;
      if (runtimeFailure) error = `the runtime host termination failed${runtimeFailureReason ? `: ${runtimeFailureReason}` : ""} and the process tree survived`;
      else if (refusals.length > 0) error = `the kill was refused (${refusals[0]})`;
      else error = `${remaining.length} process${remaining.length === 1 ? "" : "es"} outlived the kill`;
      return {
        ok: false,
        status: 500,
        error,
        remaining,
        ...partialEvidence(),
      };
    }
    /* The runtime can release its root before detached descendants are gone.
       Retire only after the full captured tree has passed identity checks, and
       require the registry to accept that exact evidence on every path. */
    const scopeRefusal = await endScopes();
    if (scopeRefusal) return {
      ...scopeRefusal,
      ...(runtimeFailureReason ? { error: `${scopeRefusal.error}; runtime cleanup failed: ${runtimeFailureReason}` } : {}),
      ...partialEvidence(),
    };
    const custody = registryCustody && stoppedVia === "runtime" ? { ...registryCustody, claimMayBeReleased: true } : registryCustody;
    if (key && await retire(key, expected, [...identities.values()], custody, wholeTreeStopped()) === false) {
      const error = "structured host changed before registry retirement";
      return { ok: false, status: 409,
        error: runtimeFailureReason ? `${error}; runtime cleanup failed: ${runtimeFailureReason}` : error,
        remaining: [], ...partialEvidence() };
    }
    completed = true;
    if (runtimeFailureReason) return {
      ok: false,
      status: 500,
      error: `runtime cleanup failed: ${runtimeFailureReason}`,
      remaining: [],
      ...partialEvidence(),
    };
    return { ok: true, via: stoppedVia ?? "already-exited", pids: stoppedVia ? tree : [] };
  } catch (error) {
    const evidence = partialEvidence();
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 409,
      error: `termination evidence became unavailable: ${reason}${runtimeFailureReason ? `; runtime cleanup failed: ${runtimeFailureReason}` : ""}`,
      remaining: evidence.survivors.map((identity) => identity.pid),
      ...evidence,
    };
  } finally {
    if (watch && terminationStarted) {
      if (rootAlive && (rootKilled || rootExited())) watch.stopped = true;
      watch.attend();
    } else if (rootAlive && !stoppingHostTree(expected)?.stopped) dropHostTree(expected);
    if (!terminationStarted && !completed) {
      try { await dependencies.withdrawCapturedTree?.(); } catch { /* the capture stays; a retry reads it as retained evidence */ }
    }
  }
}
