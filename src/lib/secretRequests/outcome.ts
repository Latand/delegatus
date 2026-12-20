import { isStagingMode } from "@/lib/staging";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { secretReference } from "./agentView";
import { secretCallerWorld, type SecretCallerWorld } from "./caller";
import { findSecretRequestRecord, secretRequestRecords, updateSecretRequest } from "./store";
import { secretError, type SecretOutcomeDelivery, type SecretRequestRecord } from "./types";
import { readSecretRequest, recoverSecretRequests } from "./write";

/*
 * The one message an asking agent gets when its request ends (§4.4), and the
 * hourly sweep that records expiry and finishes interrupted writes (§6.7, §7.1).
 *
 * The text is composed from record fields only, and the record holds no value.
 * Every attempt is journaled on the record before the send and recovered from
 * the delivery ledger by its deterministic key, so no outcome is sent twice.
 * Delivery runs only in a Viewer that started the sweep; elsewhere a kick
 * records nothing and sends nothing.
 */

export const SECRET_OUTCOME_ORIGIN = { kind: "agent", role: "secret-request" } as const;
export const SECRET_SWEEP_MS = 60 * 60_000;
/** Between attempts that provably never arrived, by attempts already made. */
export const SECRET_OUTCOME_BACKOFF_MS = [5_000, 30_000] as const;
const PENDING_RECHECK_MS = 30_000;
const MAX_ATTEMPTS = 3;
/** An outcome older than the longest expiry is no longer worth a message. */
const OWED_WINDOW_MS = 7 * 24 * 60 * 60_000;

export type SecretOutcomeSend = { state: "sent" | "pending" | "failed" | "uncertain" | "refused"; operationId?: string };
export interface SecretOutcomePorts {
  now(): number;
  world(): SecretCallerWorld;
  send(target: { conversationId: string; clientMessageId: string; text: string }): Promise<SecretOutcomeSend>;
  /** What became of an earlier send under this key; `absent` when none was admitted. */
  recover(target: { conversationId: string; clientMessageId: string }): Promise<SecretOutcomeSend | { state: "absent" }>;
}

const EFFECT_WORDS = {
  "file-create": () => "new file",
  "file-replace": () => "replaced the file",
  "env-add": (key: string) => `added ${key}`,
  "env-replace": (key: string) => `replaced the value of ${key}`,
} as const;

function heading(record: SecretRequestRecord): string {
  const purpose = [...record.purpose].slice(0, 80).join("");
  return `Secret request ${secretReference(record.id)} ("${purpose}${[...record.purpose].length > 80 ? "…" : ""}")`;
}

/** The message for a terminal state, or null when none is owed: a request the
 * agent withdrew itself, and every non-terminal state. */
export function secretOutcomeText(record: SecretRequestRecord): string | null {
  const last = record.transitions.at(-1);
  if (record.state === "entered") {
    const { destination } = record;
    const effect = EFFECT_WORDS[destination.effect](destination.kind === "env" ? destination.key : "");
    return `${heading(record)}: saved to ${destination.path} (${effect}, mode 600), ${record.length} characters. `
      + "You were not shown the value; do not print, copy or commit the file.";
  }
  if (record.state === "cancelled" && last?.actor !== "requester") return `${heading(record)}: declined by the operator; nothing was written.`;
  if (record.state === "expired") {
    return `${heading(record)}: expired at ${new Date(record.expiresAt).toISOString()} without an answer; nothing was written.`;
  }
  return null;
}

export function secretOutcomeKey(record: SecretRequestRecord): string {
  return `secret-request:${record.id}:${record.state}`;
}

function owed(record: SecretRequestRecord, now: number): boolean {
  if (!secretOutcomeText(record)) return false;
  const state = record.outcome?.state;
  if (state === "sent" || state === "failed" || state === "uncertain") return false;
  return record.transitions.at(-1)!.at >= now - OWED_WINDOW_MS;
}

/** The asker, unless its stage attempt settled or its conversation is gone;
 * then the project's current seat. */
function recipient(record: SecretRequestRecord, world: SecretCallerWorld, refused: ReadonlySet<string>): string | null {
  const asker = record.requester.conversationId;
  const askerReachable = !refused.has(asker) && world.conversation(asker)
    && (!record.requester.stage || world.stages(asker).some(stage => stage.pipelineId === record.requester.stage!.pipelineId));
  if (askerReachable) return asker;
  const seat = world.seat(world.canonical(record.project));
  return seat && !refused.has(seat) ? seat : null;
}

async function saveOutcome(id: string, outcome: SecretOutcomeDelivery): Promise<SecretRequestRecord> {
  return updateSecretRequest(id, current => ({ ...current, outcome }));
}

/** One pass over one request's owed message. Callers serialize per request. */
async function attemptOutcome(id: string, ports: SecretOutcomePorts): Promise<SecretRequestRecord | null> {
  const record = findSecretRequestRecord(id);
  const now = ports.now();
  if (!record || !owed(record, now)) return record;
  const text = secretOutcomeText(record)!;
  const key = secretOutcomeKey(record);
  let outcome: SecretOutcomeDelivery = record.outcome ?? { key, conversationId: "", attempts: 0, state: "retry", at: now };
  const refused = new Set<string>();
  if (outcome.state === "sending" || outcome.state === "pending") {
    // An earlier attempt may have reached admission: its ledger decides.
    const found = await ports.recover({ conversationId: outcome.conversationId, clientMessageId: key });
    if (found.state === "absent" && outcome.state === "pending") {
      return saveOutcome(id, { ...outcome, state: "uncertain", at: now });
    }
    if (found.state !== "absent" && found.state !== "failed" && found.state !== "refused") {
      return saveOutcome(id, { ...outcome, state: found.state, at: now, ...(found.operationId ? { operationId: found.operationId } : {}) });
    }
    if (found.state === "refused") refused.add(outcome.conversationId);
  }
  while (outcome.attempts < MAX_ATTEMPTS) {
    const to = recipient(record, ports.world(), refused);
    if (!to) break;
    outcome = { key, conversationId: to, attempts: outcome.attempts + 1, state: "sending", at: ports.now() };
    await saveOutcome(id, outcome);
    const sent = await ports.send({ conversationId: to, clientMessageId: key, text });
    const operation = sent.operationId ? { operationId: sent.operationId } : {};
    if (sent.state === "refused") {
      // Admission refused it before anything was reserved: try the seat next.
      refused.add(to);
      outcome = { ...outcome, state: "retry", at: ports.now() };
      await saveOutcome(id, outcome);
      continue;
    }
    if (sent.state === "failed") return saveOutcome(id, { ...outcome, ...operation, state: outcome.attempts < MAX_ATTEMPTS ? "retry" : "failed", at: ports.now() });
    return saveOutcome(id, { ...outcome, ...operation, state: sent.state, at: ports.now() });
  }
  return saveOutcome(id, { ...outcome, state: "failed", at: ports.now() });
}

interface OutcomeState {
  started: boolean;
  ports?: SecretOutcomePorts;
  running: Map<string, Promise<void>>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  sweep?: ReturnType<typeof setInterval>;
}
const KEY = Symbol.for("delegatus.secretRequestOutcomes");
function shared(): OutcomeState {
  const host = globalThis as typeof globalThis & { [KEY]?: OutcomeState };
  return host[KEY] ??= { started: false, running: new Map(), timers: new Map() };
}

function later(id: string, delay: number) {
  const state = shared();
  if (state.timers.has(id)) return;
  const timer = setTimeout(() => { state.timers.delete(id); void deliverSecretOutcome(id); }, delay);
  timer.unref?.();
  state.timers.set(id, timer);
}

/** Attempts the owed message now; one runner per request in this process. */
export function deliverSecretOutcome(id: string, ports?: SecretOutcomePorts): Promise<void> {
  const state = shared();
  const use = ports ?? state.ports;
  if (!use) return Promise.resolve();
  const previous = state.running.get(id) ?? Promise.resolve();
  const next = previous.then(async () => {
    try {
      const saved = await attemptOutcome(id, use);
      if (!state.started || !saved?.outcome) return;
      if (saved.outcome.state === "retry") later(id, SECRET_OUTCOME_BACKOFF_MS[Math.min(saved.outcome.attempts, SECRET_OUTCOME_BACKOFF_MS.length) - 1]);
      else if (saved.outcome.state === "pending") later(id, PENDING_RECHECK_MS);
    } catch (error) {
      console.warn(`[secret-request] ${id} outcome ${secretError(error, "secret_request_unavailable").code}`);
    }
  });
  state.running.set(id, next);
  void next.finally(() => { if (state.running.get(id) === next) state.running.delete(id); });
  return next;
}

/** A request just ended; send its message if this Viewer runs the sweep. */
export function kickSecretOutcome(id: string): void {
  if (shared().started) void deliverSecretOutcome(id);
}

/** Records expiry of pending requests, settles interrupted writes, and sends
 * every owed message. Reads the collection once; the store is bounded. */
export async function sweepSecretRequests(ports: SecretOutcomePorts | undefined = shared().ports): Promise<{ expired: string[]; delivered: string[] }> {
  const result = { expired: [] as string[], delivered: [] as string[] };
  if (!ports || isStagingMode()) return result;
  await recoverSecretRequests(ports.now());
  const now = ports.now();
  for (const row of await secretRequestRecords()) {
    if (row.state !== "pending" || row.expiresAt > now) continue;
    try {
      if ((await readSecretRequest(row.id, now))?.state === "expired") result.expired.push(row.id);
    } catch (error) {
      console.warn(`[secret-request] ${row.id} expiry ${secretError(error, "secret_request_unavailable").code}`);
    }
  }
  for (const row of await secretRequestRecords()) {
    if (!owed(row, ports.now())) continue;
    await deliverSecretOutcome(row.id, ports);
    result.delivered.push(row.id);
  }
  return result;
}

function productionPorts(): SecretOutcomePorts {
  return {
    now: Date.now,
    world: secretCallerWorld,
    async send({ conversationId, clientMessageId, text }) {
      const [{ deliverConversationMessage }, { agentRegistry }, { resolveSendReceipt }] = await Promise.all([
        import("@/lib/delivery"), import("@/lib/agent/registry"), import("@/lib/runtime/sendSettlement"),
      ]);
      const conversation = agentRegistry().conversation(conversationId as `conversation_${string}`);
      const delivered = await deliverConversationMessage({
        pid: null, path: conversation?.generations.at(-1)?.path ?? "", conversationId, clientMessageId, text, images: [],
        origin: { ...SECRET_OUTCOME_ORIGIN }, policy: "steer-or-queue",
      });
      const operationId = delivered.operationId;
      if (!delivered.ok && !operationId) {
        return delivered.admission === "refused" && !delivered.actuation && !delivered.resend ? { state: "refused" } : { state: "uncertain" };
      }
      if (!operationId) return { state: "sent" };
      const receipt = await resolveSendReceipt(operationId);
      if (receipt?.state === "delivered") return { state: "sent", operationId };
      if (receipt?.state === "failed") return { state: receipt.resend === "safe" ? "failed" : "uncertain", operationId };
      return { state: delivered.ok ? "pending" : "uncertain", operationId };
    },
    async recover({ conversationId, clientMessageId }) {
      const [{ agentRegistry }, { lookupOriginalSend, resolveSendReceipt }] = await Promise.all([
        import("@/lib/agent/registry"), import("@/lib/runtime/sendSettlement"),
      ]);
      const original = lookupOriginalSend(agentRegistry().readOnlySnapshot(), { conversationId, clientMessageId });
      if (original.kind === "absent") return { state: "absent" };
      if (original.kind !== "found") return { state: "uncertain" };
      const receipt = await resolveSendReceipt(original.operationId);
      const operationId = original.operationId;
      if (receipt?.state === "delivered") return { state: "sent", operationId };
      if (receipt?.state === "failed") return { state: receipt.resend === "safe" ? "failed" : "uncertain", operationId };
      return { state: receipt?.state === "in-flight" ? "pending" : "uncertain", operationId };
    },
  };
}

/** Started by the Viewer: one sweep now, then hourly. Tests pass their ports. */
export function startSecretRequestSweep(ports: SecretOutcomePorts = productionPorts()): void {
  const state = shared();
  if (state.started) return;
  state.started = true;
  state.ports = ports;
  const run = () => withViewerOperation("secret-requests.sweep", async () => {
    if (!viewerReleaseOwnsTraffic()) return;
    try { await sweepSecretRequests(ports); }
    catch (error) { console.warn(`[secret-request] sweep ${secretError(error, "secret_request_unavailable").code}`); }
  });
  void run();
  state.sweep = setInterval(() => void run(), SECRET_SWEEP_MS);
  state.sweep.unref?.();
}

/** Stops this process's clock and timers; queued attempts finish first. */
export async function stopSecretRequestSweep(): Promise<void> {
  const state = shared();
  state.started = false;
  state.ports = undefined;
  if (state.sweep) clearInterval(state.sweep);
  state.sweep = undefined;
  for (const timer of state.timers.values()) clearTimeout(timer);
  state.timers.clear();
  await Promise.all([...state.running.values()]);
}
