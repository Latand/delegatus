import { registryLivenessRows, registryRowProjection, type RegistryRowProjector } from "./sqliteRegistryStore";
import { procBackend } from "@/lib/proc";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";

import type { AgentEngine } from "./cli";
import { sessionKeyId } from "./sessionKey";
import type { AgentRegistryEntry, ProcessIdentity, RegistryConversation, RegistryFile, SpawnReceipt } from "./registry";

export type ManagedAccountEngine = Extract<AgentEngine, "claude" | "codex">;

export type SpawnAccountAdmissionEvidence = {
  enabled: boolean;
  authentication: "authenticated" | "failed" | "unknown";
  limits: "available" | "exhausted" | "unknown";
  stale: boolean;
  retryAt: string | null;
};

export type SpawnAccountAdmission =
  | { kind: "admissible"; basis: "current" | "last-known"; stale: boolean; retryAt: null }
  | { kind: "retry-at"; reason: "hard-limit"; stale: boolean; retryAt: string }
  | { kind: "unavailable"; reason: "auth-failed" | "hard-limit" | "account-disabled"; stale: boolean; retryAt: null };

function futureRetryAt(value: string | null, now: number): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > now ? new Date(parsed).toISOString() : null;
}

/**
 * Classifies spawn evidence without turning an observation gap into a launch
 * outage. Unknown stale evidence remains the last known state. Only explicit
 * account disablement, failed authentication, or exhausted quota closes
 * admission; a future hard-limit reset makes that closure queueable.
 */
export function classifySpawnAccountAdmission(
  evidence: SpawnAccountAdmissionEvidence,
  now = Date.now(),
): SpawnAccountAdmission {
  if (!evidence.enabled) {
    return { kind: "unavailable", reason: "account-disabled", stale: evidence.stale, retryAt: null };
  }
  if (evidence.authentication === "failed") {
    return { kind: "unavailable", reason: "auth-failed", stale: evidence.stale, retryAt: null };
  }
  if (evidence.limits === "exhausted") {
    const retryAt = futureRetryAt(evidence.retryAt, now);
    return retryAt
      ? { kind: "retry-at", reason: "hard-limit", stale: evidence.stale, retryAt }
      : { kind: "unavailable", reason: "hard-limit", stale: evidence.stale, retryAt: null };
  }
  return {
    kind: "admissible",
    basis: evidence.stale || evidence.authentication === "unknown" ? "last-known" : "current",
    stale: evidence.stale,
    retryAt: null,
  };
}

/** Entry statuses that claim an agent process is (or is about to be) hosted. */
const HOSTED_ENTRY_STATUSES = new Set<AgentRegistryEntry["status"]>(["starting", "live", "idle", "handoff"]);
/** Receipt states of a launch that has not reached a durable terminal state. */
const OPEN_RECEIPT_STATES = new Set<SpawnReceipt["state"]>(["starting", "pane-bound", "host-verified", "prompt-delivered", "path-pending"]);
/** Migration phases with nothing left in flight. */
const SETTLED_MIGRATION_PHASES = new Set(["committed", "rolled-back"]);
/** For account removal, a parked `failed-recoverable` migration is settled too
    (issue #1857): the coordinator already treats it as terminal, and removal
    settles the record inside the retirement transaction. */
const REMOVAL_SETTLED_MIGRATION_PHASES = new Set([...SETTLED_MIGRATION_PHASES, "failed-recoverable"]);
/**
 * Held-delivery states where the Viewer still owes the conversation a message.
 *
 * `held`/`assigned` are unconditionally in flight: the queued turn has not been
 * attempted yet. `delivery-uncertain` is conditional (issue #652): an attempt
 * started but its outcome is unknown, and once its owning migration has settled
 * and the conversation has no live host/receipt it can never resolve, so past a
 * recovery grace it stops counting as live and the reaper terminalizes it.
 */
const UNDELIVERED_DELIVERY_STATES = new Set(["held", "assigned", "delivery-uncertain"]);

/**
 * How long a launch may claim liveness without any probe-able process.
 *
 * A `starting` entry or receipt carries no host evidence yet, so nothing can be
 * probed while the launching request is still running. Past this bound the
 * launch is registry rot: it mirrors `STALE_STRUCTURED_SPAWN_TIMEOUT_MS`, the
 * window after which the reaper itself terminalizes an unproven structured
 * spawn, so blocker evaluation and the reaper agree on when a launch is dead.
 */
export const UNPROVEN_LAUNCH_GRACE_MS = 5 * 60_000;

export interface AccountLivenessOptions {
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  processIdentity?: (pid: number) => string | null;
}

export interface LivenessProbe {
  now(): number;
  pidAlive(pid: number): boolean;
  processIdentity(pid: number): string | null;
  /** Stable identity only when the production process probes are in use. */
  cacheKey?: object;
}

const productionLivenessProbeKey = {};

export function livenessProbe(options: AccountLivenessOptions = {}): LivenessProbe {
  const production = !options.now && !options.pidAlive && !options.processIdentity;
  return {
    now: options.now ?? (() => Date.now()),
    pidAlive: options.pidAlive ?? ((pid) => procBackend.pidAlive(pid)),
    processIdentity: options.processIdentity ?? ((pid) => procBackend.processIdentity(pid)),
    ...(production ? { cacheKey: productionLivenessProbeKey } : {}),
  };
}

/** A recorded process is live only while its pid *and* its start identity hold. */
export function identityAlive(identity: ProcessIdentity | null | undefined, probe: LivenessProbe): boolean {
  if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 0) return false;
  if (!probe.pidAlive(identity.pid)) return false;
  if (identity.startIdentity === null) return true;
  const current = probe.processIdentity(identity.pid);
  return current === null || current === identity.startIdentity;
}

/** Recorded launch custody and host processes, without applying an age rule.
    Settlement releases the admission owner; a recorded host can still work. */
export function receiptProcessEvidence(receipt: SpawnReceipt, probe: LivenessProbe):
  { state: "alive"; process: ProcessIdentity } | { state: "gone" } | null {
  const open = OPEN_RECEIPT_STATES.has(receipt.state);
  const processes = [open ? receipt.admissionOwner : null, receipt.verifiedHost?.agent, receipt.pane?.panePid]
    .filter((identity): identity is ProcessIdentity => !!identity && Number.isInteger(identity.pid) && identity.pid > 0);
  const live = processes.find((identity) => identityAlive(identity, probe));
  if (live) return { state: "alive", process: live };
  return processes.length || !open ? { state: "gone" } : null;
}

function withinGrace(timestamp: string | null | undefined, probe: LivenessProbe): boolean {
  const recordedAt = timestamp ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(recordedAt)) return false;
  return probe.now() - recordedAt < UNPROVEN_LAUNCH_GRACE_MS;
}

/**
 * A registry entry is live when its recorded host process answers a probe, or
 * when it is young enough that no host evidence exists yet. A hosted status
 * whose evidence is gone — a dead pane, a reused pid, a `starting` entry from a
 * pipeline that ended days ago — is rot and owns nothing.
 */
export function entryIsLive(entry: AgentRegistryEntry, probe: LivenessProbe): boolean {
  if (!HOSTED_ENTRY_STATUSES.has(entry.status)) return false;
  if (identityAlive(entry.structuredHost?.process ?? null, probe)) return true;
  return withinGrace(entry.updatedAt, probe);
}

/**
 * An open launch receipt is live while its admission owner, its verified host,
 * or the entry it settled into is live — otherwise only inside the unproven
 * launch grace window. A settled receipt also remains live while its structured
 * entry has a verified process and an active turn.
 */
export function receiptIsLive(file: Pick<RegistryFile, "entries">, receipt: SpawnReceipt, probe: LivenessProbe): boolean {
  const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : undefined;
  /* Route recovery can complete a receipt before transcript publication
     finishes. A verified structured host with an active turn remains the
     stronger liveness evidence until that turn ends. */
  if (entry?.structuredHost?.activeTurnRef
    && identityAlive(entry.structuredHost.process, probe)) return true;
  if (!OPEN_RECEIPT_STATES.has(receipt.state)) return false;
  if (receiptProcessEvidence(receipt, probe)?.state === "alive") return true;
  if (entry && entryIsLive(entry, probe)) return true;
  return withinGrace(receipt.createdAt, probe);
}

function conversationOwnsPath(conversation: RegistryConversation, artifactPath: string): boolean {
  return conversation.generations.some((generation) => generation.path === artifactPath)
    || conversation.continuityPaths.includes(artifactPath);
}

/** Canonical id behind a durable redirect, cycle-guarded. Mirrors the registry's
    own alias walk so a receipt written before adoption still names its owner. */
function canonicalId(file: RegistryFile, id: ViewerConversationId): ViewerConversationId {
  const seen = new Set<ViewerConversationId>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const next = file.conversationAliases[current];
    if (!next) return current;
    current = next;
  }
  return current;
}

type ConversationLivenessIndex = {
  deliveries?: Map<ViewerConversationId, RegistryFile["heldDeliveries"][string][]>;
  receipts?: Map<ViewerConversationId, SpawnReceipt[]>;
};

export interface ConversationLivenessWitnesses {
  hasLivePath(): boolean;
  deliveries(): Iterable<RegistryFile["heldDeliveries"][string]>;
  hasLiveReceipt(): boolean;
}

/** Build each index at most once, and only when host and migration evidence
    did not already answer. Retained history can contain thousands of rows. */
function deliveryLivenessIndex(file: RegistryFile): NonNullable<ConversationLivenessIndex["deliveries"]> {
  const deliveries: NonNullable<ConversationLivenessIndex["deliveries"]> = new Map();
  for (const delivery of Object.values(file.heldDeliveries)) {
    if (!UNDELIVERED_DELIVERY_STATES.has(delivery.state)) continue;
    const ids = new Set([canonicalId(file, delivery.conversationId), canonicalId(file, delivery.runtimeConversationId)]);
    for (const id of ids) {
      const rows = deliveries.get(id) ?? [];
      rows.push(delivery);
      deliveries.set(id, rows);
    }
  }
  return deliveries;
}

function receiptLivenessIndex(file: RegistryFile): NonNullable<ConversationLivenessIndex["receipts"]> {
  const receipts: NonNullable<ConversationLivenessIndex["receipts"]> = new Map();
  for (const receipt of registryLivenessRows(file).receipts) {
    const id = canonicalId(file, receipt.conversationId);
    const rows = receipts.get(id) ?? [];
    rows.push(receipt);
    receipts.set(id, rows);
  }
  return receipts;
}

/**
 * The four kinds of state that make a conversation genuinely current on its
 * account (issue #643): an active registered host, an in-flight launch/resume
 * receipt (the queued turn), a migration that has not settled, and a held
 * delivery the Viewer still owes it.
 *
 * A `busy` turn is deliberately not evidence on its own: a turn only runs on a
 * host, so a transcript whose tail was interrupted stays `busy` forever after
 * its agent dies. The host probe above already covers every turn that is
 * really running.
 */
export function conversationIsLive(
  file: RegistryFile,
  conversation: RegistryConversation,
  liveEntryPaths: ReadonlySet<string>,
  probe: LivenessProbe,
  purpose: "current" | "removal" = "current",
  index?: ConversationLivenessIndex,
  witnesses?: ConversationLivenessWitnesses,
): boolean {
  const generation = conversation.generations.at(-1);
  if (generation && identityAlive(generation.host?.tmuxHost?.agent, probe)) return true;
  if (witnesses?.hasLivePath()) return true;
  for (const artifactPath of liveEntryPaths) {
    if (conversationOwnsPath(conversation, artifactPath)) return true;
  }
  const settled = purpose === "removal" ? REMOVAL_SETTLED_MIGRATION_PHASES : SETTLED_MIGRATION_PHASES;
  if (conversation.migration && !settled.has(conversation.migration.phase)) return true;
  const owns = (id: ViewerConversationId) => canonicalId(file, id) === conversation.id;
  const deliveries = witnesses ? witnesses.deliveries()
    : index ? (index.deliveries ??= deliveryLivenessIndex(file)).get(conversation.id) ?? [] : Object.values(file.heldDeliveries);
  for (const delivery of deliveries) {
    if (!UNDELIVERED_DELIVERY_STATES.has(delivery.state)) continue;
    if (!witnesses && !owns(delivery.conversationId) && !owns(delivery.runtimeConversationId)) continue;
    /* held/assigned: the queued turn has not been attempted — always current,
       except to account removal (issue #1857). Reaching here means no host is
       live; a live receipt is checked below. With neither, no host can ever
       take the message, so removal terminalizes it instead of waiting on it. */
    if (delivery.state !== "delivery-uncertain") {
      if (purpose === "removal") continue;
      return true;
    }
    /* delivery-uncertain (issue #652): reaching here means this conversation
       already has no live host and a settled migration (the checks above
       returned otherwise). The attempt can still recover only while its grace
       holds; a live receipt below is the one remaining in-flight signal, so a
       grace-expired uncertain delivery contributes nothing on its own. */
    if (withinGrace(delivery.createdAt, probe)) return true;
  }
  if (witnesses) return witnesses.hasLiveReceipt();
  for (const receipt of index ? (index.receipts ??= receiptLivenessIndex(file)).get(conversation.id) ?? [] : registryLivenessRows(file).receipts) {
    if (!owns(receipt.conversationId)) continue;
    if (receiptIsLive(file, receipt, probe)) return true;
  }
  return false;
}

export function uncertainDeliveryPastGrace(delivery: RegistryFile["heldDeliveries"][string], probe: LivenessProbe): boolean {
  return delivery.state === "delivery-uncertain" && !withinGrace(delivery.createdAt, probe);
}

/** Artifact paths held by a live registry entry, computed once per evaluation. */
function liveEntryPaths(file: RegistryFile, engine: AgentEngine, probe: LivenessProbe): Set<string> {
  const paths = new Set<string>();
  // Only a hosted status can be live, and the projection keeps that answer for
  // every archived entry, so the dead history is not read again.
  for (const [key, hosted] of registryRowProjection(file, HOSTED_ENTRIES)) {
    const entry = hosted ? file.entries[key] : undefined;
    if (!entry || entry.key.engine !== engine || !entryIsLive(entry, probe)) continue;
    paths.add(entry.artifactPath);
  }
  return paths;
}

const HOSTED_ENTRIES: RegistryRowProjector<"entries", boolean> = {
  id: "liveness-hosted-entries-v1", collection: "entries",
  project: entry => HOSTED_ENTRY_STATUSES.has(entry.status),
};

/* An uncertain delivery is a handful of rows among the whole delivery history.
   The projection keeps an archived row's answer, so a pass reads no archive. */
const UNCERTAIN_DELIVERIES: RegistryRowProjector<"heldDeliveries", { id: string; conversationId: ViewerConversationId; createdAt: string } | null> = {
  id: "liveness-uncertain-deliveries-v1", collection: "heldDeliveries",
  project: delivery => delivery.state === "delivery-uncertain"
    ? { id: delivery.id, conversationId: delivery.conversationId, createdAt: delivery.createdAt } : null,
};

/** What keeps the account live, for the removal dialog (issue #1857):
    `live_sessions` for a running entry or open launch receipt, `queued_pin`
    when the only live thing is a launch queued for account capacity, which
    will start on it; null when nothing does. */
export function accountLiveSessionKind(
  file: RegistryFile,
  engine: AgentEngine,
  accountId: string,
  options: AccountLivenessOptions = {},
): "live_sessions" | "queued_pin" | null {
  const probe = livenessProbe(options);
  /* A launch that has not resolved its account yet (accountId null) can still
     land on this home, so it counts for every managed account of the engine. */
  const owned = (candidate: string | null) => candidate === accountId || candidate === null;
  for (const entry of Object.values(file.entries)) {
    if (entry.key.engine !== engine || !owned(entry.accountId)) continue;
    if (entryIsLive(entry, probe)) return "live_sessions";
  }
  let queued = false;
  for (const receipt of registryLivenessRows(file).receipts) {
    /* A pin that is still queued for account capacity is durable in-flight work
       with nothing to probe yet: it will actuate on the account it names, so it
       outranks liveness until its receipt settles. A pin WITHOUT a queued spawn
       records only which account a launch would have used — it is no evidence
       that anything runs, and treating it as such let receipts abandoned in an
       open state weeks ago block removal for ever, on their own account and on
       every other account of the engine (issue #1595). */
    const queuedPin = receipt.accountPin === true && receipt.queuedPinnedSpawn !== null;
    /* A known target scopes the pin; unresolved ownership still fences every
       account of this engine through owned(null), even after launch grace. */
    if (receipt.engine !== engine || !owned(receipt.accountId)) continue;
    if (queuedPin && OPEN_RECEIPT_STATES.has(receipt.state)) { queued = true; continue; }
    if (receiptIsLive(file, receipt, probe)) return "live_sessions";
  }
  return queued ? "queued_pin" : null;
}

/** True when a live session (entry or open launch receipt) owns the account. */
export function accountHasLiveSessions(
  file: RegistryFile,
  engine: AgentEngine,
  accountId: string,
  options: AccountLivenessOptions = {},
): boolean {
  return accountLiveSessionKind(file, engine, accountId, options) !== null;
}

/**
 * Held deliveries that can never resolve and no longer keep any conversation
 * current (issue #652): a `delivery-uncertain` attempt past its recovery grace
 * whose canonical conversation is not live — its owning migration has settled
 * and it owns no live host, entry, or receipt. This is the exact set that
 * `conversationIsLive` has already stopped counting as live, surfaced so the
 * reaper can terminalize it durably and blocker evaluation and the reaper agree
 * on which deliveries are dead.
 */
export function staleUndeliverableHeldDeliveryIds(
  file: RegistryFile,
  options: AccountLivenessOptions = {},
): string[] {
  const probe = livenessProbe(options);
  const pathsByEngine = new Map<AgentEngine, Set<string>>();
  const livePathsFor = (engine: AgentEngine): Set<string> => {
    let paths = pathsByEngine.get(engine);
    if (!paths) {
      paths = liveEntryPaths(file, engine, probe);
      pathsByEngine.set(engine, paths);
    }
    return paths;
  };
  const ids: string[] = [];
  for (const [, delivery] of registryRowProjection(file, UNCERTAIN_DELIVERIES)) {
    if (!delivery) continue;
    if (withinGrace(delivery.createdAt, probe)) continue;
    const conversation = file.conversations[canonicalId(file, delivery.conversationId)];
    if (!conversation) continue;
    if (conversationIsLive(file, conversation, livePathsFor(conversation.engine), probe)) continue;
    ids.push(delivery.id);
  }
  return ids;
}

/** Conversations whose latest generation is genuinely live on the account, by
    the account-removal definition: a parked migration and an owed delivery no
    host can take are settled by the removal, never a reason to refuse it. */
export function liveAccountConversationIds(
  file: RegistryFile,
  engine: AgentEngine,
  accountId: string,
  options: AccountLivenessOptions = {},
): ViewerConversationId[] {
  const probe = livenessProbe(options);
  const paths = liveEntryPaths(file, engine, probe);
  const index: ConversationLivenessIndex = {};
  const live: ViewerConversationId[] = [];
  for (const conversation of Object.values(file.conversations)) {
    if (conversation.engine !== engine || conversation.generations.at(-1)?.accountId !== accountId) continue;
    if (conversationIsLive(file, conversation, paths, probe, "removal", index)) live.push(conversation.id);
  }
  return live;
}

/** One piece of live work the removal refusal names, with the conversation
    to open: its own controls stop the agent or move it to another account. */
export interface AccountLiveWorkItem {
  conversationId: ViewerConversationId | null;
  path: string | null;
  title: string | null;
}

/**
 * What `live_sessions` and `current_conversations` found on the account, one
 * item per conversation. A launch that has not resolved its account yet blocks
 * every account of the engine, so it is named on every one of them too.
 */
export function accountLiveWork(
  file: RegistryFile,
  engine: AgentEngine,
  accountId: string,
  options: AccountLivenessOptions = {},
): AccountLiveWorkItem[] {
  const probe = livenessProbe(options);
  const owned = (candidate: string | null) => candidate === accountId || candidate === null;
  const items = new Map<string, AccountLiveWorkItem>();
  const ownerOf = (artifactPath: string): RegistryConversation | null =>
    Object.values(file.conversations).find((conversation) => conversation.engine === engine && conversationOwnsPath(conversation, artifactPath)) ?? null;
  const add = (conversation: RegistryConversation | null, conversationId: ViewerConversationId | null, artifactPath: string | null): void => {
    const id = conversation?.id ?? conversationId;
    const key = id ?? artifactPath;
    if (!key || items.has(key)) return;
    const generation = conversation?.generations.at(-1);
    items.set(key, { conversationId: id, path: generation?.path ?? artifactPath, title: generation?.launchProfile.title?.trim() || null });
  };
  for (const entry of Object.values(file.entries)) {
    if (entry.key.engine !== engine || !owned(entry.accountId) || !entryIsLive(entry, probe)) continue;
    add(ownerOf(entry.artifactPath), null, entry.artifactPath);
  }
  for (const receipt of registryLivenessRows(file).receipts) {
    if (receipt.engine !== engine || !owned(receipt.accountId) || !receiptIsLive(file, receipt, probe)) continue;
    const id = canonicalId(file, receipt.conversationId);
    add(file.conversations[id] ?? null, id, receipt.artifactPath);
  }
  for (const id of liveAccountConversationIds(file, engine, accountId, options)) add(file.conversations[id] ?? null, id, null);
  return [...items.values()];
}
