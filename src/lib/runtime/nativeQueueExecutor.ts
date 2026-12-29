import { hostControlFactsFromHealth } from "@/lib/agentState/control";
import { SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import { nativeQueueInputMatches } from "./nativeQueueContent";
import type { RuntimeHostClient } from "./client";
import { StartupDispatchDeferredError, StructuredDispatchDeferredError, StructuredSendRefusedError, type EngineHost } from "./engineHost";
import { NativeQueueNotSubmittedError, NativeQueueProtocolRefusal, type NativeCodexQueue, type NativeQueueInput } from "./nativeCodexQueue";
import { sameNativeQueueBinding, type NativeQueueBinding, type NativeQueueCommand, type NativeQueueProof, type NativeQueueRecord, type NativeQueueVersion } from "./nativeQueueContracts";
import type { DeliveryWaitReason } from "./deliveryWaitReason";
import type { Evidence } from "./evidence";

/** Reports what an entry waits on, on its original operation's progress record
    (docs/design/delivery-progress-and-drain.md, A6). */
export type NativeQueueWaitNote = (reason: DeliveryWaitReason, detail?: string | null) => void;

/** Runs one read the entry's hand-off waits on, with the caller tracking it as
    the entry's current `checking` step (A6): a step that outlasts the stall
    bound is recorded with its cause and the moment it began. */
export type NativeQueueStep = <T>(detail: string, wait: () => Promise<T>) => Promise<T>;

const untracked: NativeQueueStep = (_detail, wait) => wait();

/** Reads whether the durable delivery record already ended this add's send
    (docs/design/delivery-progress-and-drain.md, A6). An unreadable answer is
    no permission to actuate. */
export type NativeQueueSettlementFence = () => Promise<Evidence<boolean>>;

/** `false` leaves the operation queued for the next wake. `host-gone` leaves it
    queued too, and asks the caller to bring the conversation's host back. */
export type NativeQueueExecution = void | false | "host-gone";

export interface NativeQueueHost {
  queue: NativeCodexQueue;
  prepare(entry: NativeQueueRecord, version: NativeQueueVersion): Promise<NativeQueueInput[]>;
  /** Read canonical history only. Absence and partial history return null. */
  evidence(entry: NativeQueueRecord): Promise<NativeQueueProof | null>;
  evidenceBatch?(entries: NativeQueueRecord[]): Promise<Array<NativeQueueProof | null>>;
  /** The payload is not held by native: withdrawn, or a guarded add retained locally. */
  sendWithdrawn(entry: NativeQueueRecord, expectedTurnId: string | null): Promise<{ turnId: string }>;
}
export interface NativeQueueExecutorPort {
  progress?: import("./deliveryProgress").DeliveryProgressSink;
  client: RuntimeHostClient;
  resolveHost(conversationId: string): EngineHost | null;
  binding(conversationId: string): NativeQueueBinding | null;
  writerClaim?(conversationId: string): string | null;
  checkStartupRecipient?(conversationId: string, operationId: string): void;
  /** Synchronous account admission after journal/health waits. Cleanup stays available. */
  authorizeDispatch?(conversationId: string, operationId: string, origin?: NativeQueueCommand["origin"]): void;
  dispatchRefused?(conversationId: string, operationId: string, reason: string): Promise<void>;
  /** Revocable work must stay in our journal until an idle, guarded turn start. */
  requiresDispatchGuard?(conversationId: string, origin?: NativeQueueCommand["origin"], operationId?: string): boolean;
  /** Whether this add waits here for the end of a turn, however long that is.
      Codex never holds it, so a missing host is recovered and not a refusal. */
  holdsAdd?(origin?: NativeQueueCommand["origin"]): boolean;
  /** Registry evidence of a succession from this predecessor's generation chain. */
  succession?(conversationId: string, binding: NativeQueueBinding, admittedAt: string | undefined, unsubmittedAdd: boolean):
    | { status: "pending" }
    | { status: "committed"; binding: NativeQueueBinding }
    | { status: "refused"; reason: string }
    | null;
  /** False retains the sender settlement for the next reconciliation pass. */
  settled?(entry: NativeQueueRecord): Promise<void | boolean> | void | boolean;
}

export const NATIVE_ADD_FENCED_BY_SETTLEMENT =
  "delivery was settled before this executor reached it; the message was never handed to Codex's queue";

/** Runs only in the structured delivery controller's existing per-target drain. */
export class NativeQueueExecutor {
  constructor(private readonly port: NativeQueueExecutorPort) {}

  async execute(
    command: NativeQueueCommand & { operationId: string; eventSeq?: number },
    refusalReason?: string,
    note: NativeQueueWaitNote = () => {},
    step: NativeQueueStep = untracked,
    settled?: NativeQueueSettlementFence,
  ): Promise<NativeQueueExecution> {
    const { client } = this.port;
    if (!client.nativeQueueRead || !client.nativeQueueTransition) throw new Error("native queue journal is unavailable");
    /* Remember the authority that admitted this attempt before any journal
       read can yield. The reads below describe work; they cannot choose a new
       host or writer for it. A committed account succession is the sole
       explicitly verified route to a successor authority. */
    const attempted = {
      binding: this.port.binding(command.conversationId),
      host: this.port.resolveHost(command.conversationId),
      writer: this.port.writerClaim?.(command.conversationId),
    };
    if (attempted.binding) attempted.binding = { ...attempted.binding };
    const attemptedAuthorityCurrent = () => {
      const currentBinding = this.port.binding(command.conversationId);
      const sameBinding = currentBinding === null ? attempted.binding === null
        : attempted.binding !== null && sameNativeQueueBinding(currentBinding, attempted.binding);
      return sameBinding && this.port.resolveHost(command.conversationId) === attempted.host
        && (!this.port.writerClaim || this.port.writerClaim(command.conversationId) === attempted.writer);
    };
    const transition = (change: Parameters<NonNullable<RuntimeHostClient["nativeQueueTransition"]>>[1]) => client.nativeQueueTransition!(command.operationId, change);
    let prior = await step("reading the delivery journal status", () => client.operationStatus(command.operationId));
    if (command.action === "add" && prior?.receipt.status === "delivering") {
      const record = this.port.progress?.get(command.operationId);
      const proof = record?.startupRefusal;
      if (!record || record.terminal || record.conversationId !== command.conversationId
        || proof?.executorId !== "native-add" || proof.revision !== prior.receipt.revision) return;
      prior = await transition({ phase: "deferred", reason: "startup", fromRevision: proof.revision });
    }
    if (!prior || (prior.receipt.status !== "queued" && prior.receipt.status !== "pending")) return;
    if (refusalReason) { await transition({ phase: "refused", reason: refusalReason }); return; }
    const records = await step("reading the native queue journal", () => client.nativeQueueRead!(command.conversationId));
    /* Reorders and queue-level starts have no journal entry of their own. */
    const entryTargeted = command.action !== "reorder" && (command.action === "add" || command.entryId !== undefined);
    const entry = entryTargeted ? records.find(e => e.entryId === (command.action === "add" ? command.operationId : command.entryId)) : null;
    if (entryTargeted && (!entry || entry.mutationOperationId !== command.operationId)) throw new Error("native queue mutation identity is unavailable");
    const version = entry?.versions.find(v => v.revision === entry.revision);
    let binding = command.action === "add" && entry ? entry.binding : command.binding;
    const unsubmittedAdd = command.action === "add" && entry?.state === "admitted"
      && !entry.nativeSubmissionId && !entry.proof;
    const succession = this.port.succession?.(command.conversationId, binding, prior.receipt.admittedAt, unsubmittedAdd);
    if (succession?.status === "refused") {
      await transition({ phase: "refused", reason: succession.reason });
      return;
    }
    if (succession?.status === "pending") {
      note("switching-accounts", "the account switch this entry follows has not committed yet");
      return false;
    }
    const rebinding = succession?.status === "committed" && !sameNativeQueueBinding(binding, succession.binding);
    if ((!rebinding && !attemptedAuthorityCurrent())
      || (rebinding && !sameNativeQueueBinding(this.port.binding(command.conversationId) ?? command.binding, succession.binding))) {
      await transition({ phase: "refused", reason: "native queue writer changed during journal reads" });
      return;
    }
    if (rebinding) {
      if (!unsubmittedAdd || version?.input) {
        await transition({ phase: "refused", reason: "native queue submitted input belongs to the previous runtime" });
        return;
      }
      binding = succession.binding;
    }
    const host = this.port.resolveHost(command.conversationId);
    const native = host?.nativeQueue;
    const writer = this.port.writerClaim?.(command.conversationId);
    const owns = () => {
      const current = this.port.binding(command.conversationId);
      return host === this.port.resolveHost(command.conversationId) && current && sameNativeQueueBinding(current, binding)
        && (!this.port.writerClaim || writer === this.port.writerClaim(command.conversationId));
    };
    const held = command.action === "add" && this.port.holdsAdd?.(version?.origin ?? command.origin) === true;
    if (!host && held && owns()) return "host-gone";
    if ((!host || !native) && rebinding && sameNativeQueueBinding(this.port.binding(command.conversationId) ?? command.binding, binding)) {
      note("awaiting-host", "the account switch's successor has no host yet");
      return false;
    }
    if (!host || !native || !owns() || native.queue.threadId !== binding.threadId) {
      await transition({ phase: "refused", reason: "native queue host or account ownership changed" });
      return;
    }
    let actuated = false;
    let prepared: number | undefined;
    try {
      const input = entry && version
        ? version.input ?? await step("preparing the message for Codex's queue", () => native.prepare({ ...entry, binding }, version))
        : [];
      const health = await step("reading the host's health", async () => host.agentControlState?.() ?? hostControlFactsFromHealth(await host.health())).catch(error => {
        if (rebinding && owns()) return null;
        throw error;
      });
      if (!health) {
        note("evidence-unreadable", "the host's health cannot be read");
        return false;
      }
      if (held && owns() && (health.status === "dead" || health.status === "unhosted")) return "host-gone";
      if (rebinding && owns() && (health.status === "dead" || health.status === "unhosted")) {
        note("awaiting-host", "the account switch's successor has no live host yet");
        return false;
      }
      if (rebinding && owns() && health.status === "attention" && health.turnId === null) return false;
      const dispatchesTurn = command.action === "start" || command.action === "send-now";
      const needsIdle = dispatchesTurn && command.turnId === null;
      const assertCurrent = () => {
        if (!owns()) throw new StructuredSendRefusedError("native queue writer changed before actuation");
        const live = host.agentControlState?.();
        if (live && live.sessionKey !== binding.threadId) {
          throw new StructuredSendRefusedError("native queue writer changed before actuation");
        }
        const current = live ?? health;
        if (current.status === "dead" || current.status === "unhosted") throw new StructuredSendRefusedError("native queue writer is unavailable");
        if (command.turnId !== undefined && command.turnId !== current.turnId) throw new StructuredSendRefusedError("stale-turn");
        if (dispatchesTurn && current.status === "attention") throw new StructuredSendRefusedError("blocking-attention");
        if (needsIdle && !current.idle) throw new StructuredSendRefusedError("idle state is unproven");
        if (command.action === "add" && current.status === "attention" && current.turnId === null) {
          throw new StructuredSendRefusedError("blocking attention prevents native auto-dispatch");
        }
        return current;
      };
      const currentHealth = assertCurrent();
      if (command.action === "add" && this.port.requiresDispatchGuard?.(command.conversationId, version?.origin ?? command.origin, command.operationId) && !currentHealth.idle) {
        this.port.authorizeDispatch?.(command.conversationId, entry?.entryId ?? command.operationId, version?.origin ?? command.origin);
        note("awaiting-turn", "waiting for the current turn to finish");
        return false;
      }
      /* The durable record can end this send while the journal is out of
         reach (#1131); an add it ended never reaches Codex. Asked last, so
         the window between this read and the CAS holds no await. */
      if (command.action === "add" && settled) {
        const fence = await settled();
        if (!fence.readable) {
          note("evidence-unreadable", "durable delivery record is unavailable");
          return false;
        }
        if (fence.value) {
          await transition({ phase: "refused", reason: NATIVE_ADD_FENCED_BY_SETTLEMENT });
          return;
        }
      }
      // Atomic journal CAS: a second executor cannot pass this boundary.
      if (command.action === "add") note("dispatching", "handing the message to Codex's queue");
      assertCurrent();
      const checkStartup = () => this.port.checkStartupRecipient?.(command.conversationId, entry?.entryId ?? command.operationId);
      if (command.action === "add") checkStartup();
      const preparation = await client.nativeQueueTransition!(command.operationId, { phase: "prepared", input, ...(rebinding ? { binding } : {}) },
        command.action === "add" ? checkStartup : undefined);
      prepared = preparation.receipt.revision;
      const dispatchHealth = assertCurrent();
      if (command.action !== "delete" && command.action !== "reorder") this.port.authorizeDispatch?.(command.conversationId, entry?.entryId ?? command.operationId, version?.origin ?? command.origin);
      const guardedAdd = command.action === "add" && this.port.requiresDispatchGuard?.(command.conversationId, version?.origin ?? command.origin, command.operationId);
      if (guardedAdd && !dispatchHealth.idle) {
        await transition({ phase: "deferred", reason: "waiting for guarded idle dispatch" });
        return false;
      }
      let wireAuthorized = false;
      const authorizeWrite = () => {
        try {
          const current = assertCurrent();
          if (command.action !== "delete" && command.action !== "reorder") this.port.authorizeDispatch?.(command.conversationId, entry?.entryId ?? command.operationId, version?.origin ?? command.origin);
          if (command.action === "add" && (guardedAdd ? !current.idle : this.port.requiresDispatchGuard?.(command.conversationId, version?.origin ?? command.origin, command.operationId))) {
            throw new StructuredDispatchDeferredError("native queue requires guarded idle dispatch");
          }
        } catch (error) {
          actuated = wireAuthorized;
          throw error;
        }
        wireAuthorized = true;
      };
      // An adapter that loses its reply may already have written. Only a
      // refusal from the pre-write callback establishes that it did not.
      actuated = true;
      if (command.action === "add") {
        if (guardedAdd) {
          // The host checks the actual idle turn synchronously before turn/start.
          // No payload enters Codex's automatic queue, even across a restart.
          const ready = { ...entry!, versions: entry!.versions.map(v => v.revision === entry!.revision ? { ...v, input } : v) };
          authorizeWrite();
          const result = await native.sendWithdrawn(ready, null);
          await transition({ phase: "acknowledged", turnId: result.turnId });
          note("awaiting-turn", "waiting for the turn to appear in the conversation");
          return;
        }
        const ack = await native.queue.add(entry!.clientUserMessageId, input, authorizeWrite);
        if (!nativeQueueInputMatches({ ...version!, input }, ack.result.queuedSubmission.input)) throw new Error("native queue acknowledged a different input");
        await transition({ phase: "acknowledged", nativeSubmissionId: ack.result.queuedSubmission.id });
        /* Codex holds it now and sends it when the turn ends; only the proof
           ends the record delivered. */
        note("awaiting-turn", "held in Codex's own queue");
      } else if (command.action === "update") {
        if (!entry!.nativeSubmissionId) throw new StructuredSendRefusedError("native submission is unknown");
        const ack = await native.queue.update({ id: entry!.nativeSubmissionId, clientUserMessageId: entry!.clientUserMessageId }, input, authorizeWrite);
        if (!nativeQueueInputMatches({ ...version!, input }, ack.result.queuedSubmission.input)) throw new Error("native queue acknowledged a different input");
        await transition({ phase: "acknowledged", nativeSubmissionId: ack.result.queuedSubmission.id });
      } else if (command.action === "delete") {
        const ack = await native.queue.delete(entry!.nativeSubmissionId!, authorizeWrite);
        await transition({ phase: "acknowledged", deleted: ack.result.deleted });
        if (ack.result.deleted) {
          await client.nativeQueueTransition!(entry!.entryId, { phase: "removed" });
          await this.port.settled?.({ ...entry!, state: "removed", mutationOperationId: null });
        }
      } else if (command.action === "reorder") {
        await native.queue.reorder(command.queuedSubmissionIds!, authorizeWrite);
        await transition({ phase: "acknowledged" });
      } else if (command.action === "start" || command.turnId === null) {
        /* Three idle dispatches through one native call. Without an entry it is
           native's queue-level start, which dispatches the head of the queue.
           With one it is either that entry's turn — `start(submissionId)` — or
           the recovery of a payload native no longer holds, which has no
           submission id left to name and goes back as its own input. */
        if (entry?.state === "withdrawn") authorizeWrite();
        const turnId = !entry
          ? (await native.queue.start(null, authorizeWrite)).result.turn.id
          : entry.state === "withdrawn"
            ? (await native.sendWithdrawn(entry, null)).turnId
            : (await native.queue.start(entry.nativeSubmissionId, authorizeWrite)).result.turn.id;
        await transition({ phase: "acknowledged", turnId });
      } else {
        // Native's steer-then-delete permits auto-dispatch between the two writes.
        // Positive withdrawal is the only authority to steer this queued payload.
        const removed = await native.queue.delete(entry!.nativeSubmissionId!, authorizeWrite);
        if (!removed.result.deleted) {
          await transition({ phase: "uncertain", reason: "native entry was not withdrawn; canonical verification required" });
          return;
        }
        wireAuthorized = true;
        await transition({ phase: "withdrawn" });
        authorizeWrite();
        const result = await native.sendWithdrawn({ ...entry!, state: "withdrawn" }, command.turnId!);
        await transition({ phase: "acknowledged", turnId: result.turnId });
      }
    } catch (error) {
      if (error instanceof StructuredDispatchDeferredError && !actuated) {
        // Preserve the positive pre-write refusal before requeue can lose
        // its acknowledgement. An empty native queue alone proves nothing.
        if (prepared !== undefined && command.action === "add" && error instanceof StartupDispatchDeferredError) {
          this.port.progress?.note(command.operationId, command.conversationId, {
            waitReason: "startup", startupRefusal: { executorId: "native-add", revision: prepared },
          });
          this.port.progress?.flush?.();
        }
        note(error instanceof StartupDispatchDeferredError ? "startup" : "evidence-unreadable", error.message);
        if (prepared !== undefined) await transition({ phase: "deferred", reason: error.message, fromRevision: prepared });
        return false;
      }
      // A journal CAS failure is another executor's ownership, never a new attempt.
      /* Its reads are the entry's current wait as much as the normal path's (A6). */
      const current = await step("reading the delivery journal status", () => client.operationStatus(command.operationId));
      if (current?.receipt.status === "delivered" || current?.receipt.status === "applied" || (prepared === undefined && current?.receipt.status === "delivering")) return;
      if (entry) {
        const recovered = (await step("reading the native queue journal", () => client.nativeQueueRead!(command.conversationId))).find(row => row.entryId === entry.entryId);
        if (recovered && recovered.mutationOperationId !== command.operationId) return;
      }
      const refused = error instanceof NativeQueueProtocolRefusal || error instanceof NativeQueueNotSubmittedError || error instanceof StructuredSendRefusedError;
      const reason = refused || !actuated ? (error instanceof Error ? error.message : String(error)).slice(0, 240)
        : "native queue mutation outcome is unknown; no mutation was retried";
      await transition({ phase: refused || !actuated ? "refused" : "uncertain", reason });
      if (!actuated && error instanceof StructuredSendRefusedError)
        await this.port.dispatchRefused?.(command.conversationId, entry?.entryId ?? command.operationId, reason);
    }
  }

  async reconcile(conversationId: string): Promise<boolean> {
    const { client } = this.port;
    if (!client.nativeQueueRead || !client.nativeQueueTransition) return false;
    const records = await client.nativeQueueRead(conversationId);
    let pending = false;
    const failures: Error[] = [];
    const settle = async (entry: NativeQueueRecord) => {
      try { if (await this.port.settled?.(entry) === false) pending = true; }
      catch (error) {
        failures.push(new Error(`native queue sender settlement failed (${entry.entryId}): ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      }
    };
    // Finish independent entries before reporting failures to the controller's
    // existing diagnostic and backoff path. Committed proofs stay untouched.
    const result = () => {
      if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join("; "));
      return pending;
    };
    for (const entry of records) {
      // A proof can commit before the reply or sender settlement is lost.
      // The durable journal already validated it; recovery requires no engine
      // read or write, even if the original host has since gone away.
      if (entry.state !== "delivered" || !entry.proof) continue;
      await settle(entry);
    }
    const host = this.port.resolveHost(conversationId);
    const binding = this.port.binding(conversationId);
    if (!host?.nativeQueue || !binding) {
      /* An early exit that answered "nothing pending" ended the retry chain while
         an unproven entry was still owed. Entries waiting keep the pass failing,
         with its reason, so the host's backoff brings it back. */
      const owed = records.filter(entry => !entry.proof && entry.state !== "refused" && entry.state !== "removed" && entry.state !== "delivered").length;
      if (owed) {
        const reason = !host ? "no host for the conversation" : !host.nativeQueue ? "the host has no native queue reader" : "no native queue binding";
        failures.push(new Error(`native queue reconcile unavailable (${owed} owed): ${reason}`));
      }
      return result();
    }
    const unknownMutations = records.filter(entry => sameNativeQueueBinding(entry.binding, binding) && entry.mutationOperationId && entry.versions.some(version => version.operationId === entry.mutationOperationId && version.input));
    if (unknownMutations.length) {
      let snapshot;
      try { snapshot = await host.nativeQueue.queue.refresh(); } catch { /* Keep the unresolved original mutations. */ }
      if (snapshot && !snapshot.stale && snapshot.items && this.port.resolveHost(conversationId) === host) {
        for (const entry of unknownMutations) {
          const candidates = snapshot.items.filter(item => item.clientUserMessageId === entry.clientUserMessageId);
          const version = entry.versions.find(version => version.revision === entry.revision)!;
          const current = this.port.binding(conversationId);
          if (!current || !sameNativeQueueBinding(current, entry.binding) || candidates.length !== 1 || !version.input
            || !nativeQueueInputMatches(version, candidates[0]!.input)) continue;
          try { await client.nativeQueueTransition(entry.mutationOperationId!, { phase: "observed-queued", submission: candidates[0]! }); }
          catch { /* An acknowledgement or another canonical read may have settled it. */ }
        }
      }
    }
    for (const entry of records) {
      if (entry.state === "removed") {
        /* One removed entry the journal refuses cannot hold up the proofs of the
           entries behind it; it stays for the next pass. */
        try {
          const operation = await client.operationStatus(entry.entryId);
          /* A compacted add has no receipt left to fail. The removed entry is the
             discard record, and asking for the transition anyway threw on every
             pass, so no later entry of this conversation could ever converge. */
          if (operation && operation.receipt.status !== "failed") await client.nativeQueueTransition(entry.entryId, { phase: "removed" });
          await settle(entry);
        } catch {
          pending = true;
        }
      }
    }
    const entries = records.filter(entry =>
      !entry.proof && entry.state !== "refused" && entry.state !== "removed" && sameNativeQueueBinding(entry.binding, binding));
    if (!entries.length) return result();
    let proofs;
    try {
      proofs = host.nativeQueue.evidenceBatch ? await host.nativeQueue.evidenceBatch(entries)
        : await Promise.all(entries.map(entry => host.nativeQueue!.evidence(entry)));
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
      return result();
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const proof = proofs[index];
      if (!proof) pending = true;
      if (!proof || this.port.resolveHost(conversationId) !== host) continue;
      const current = this.port.binding(conversationId);
      if (!current || !sameNativeQueueBinding(current, binding)) continue;
      try {
        if (await client.operationStatus(entry.entryId)) {
          await client.nativeQueueTransition(entry.entryId, { phase: "proven", proof });
        } else {
          /* #1664: compaction removed the add before this proof could land. The
             proof alone settles the entry: nothing is re-admitted and no engine
             write follows, and only the reader bound to the entry's thread may
             supply it. */
          if (!client.nativeQueueSettleCompacted || host.nativeQueue.queue.threadId !== entry.binding.threadId) { pending = true; continue; }
          await client.nativeQueueSettleCompacted({ conversationId, entryId: entry.entryId, binding: current, proof });
        }
      } catch {
        // One entry the journal refuses leaves it unchanged and cannot hold up the rest.
        pending = true;
        continue;
      }
      await settle({ ...entry, proof, state: "delivered" });
    }
    return result();
  }
}

/** Delete through the existing durable native mutation protocol. A failed or lost
    delete keeps custody; neither a local flag nor an absent ACK proves removal. */
export async function withdrawNativeSeatMessage(conversationId: string, operationId: string, client: RuntimeHostClient,
  executor: NativeQueueExecutor): Promise<boolean> {
  if (!client.nativeQueueRead) return false;
  const entry = (await client.nativeQueueRead(conversationId)).find(row => row.entryId === operationId);
  if (!entry) return false;
  if (entry.state === "removed" || entry.state === "refused") return true;
  if (entry.state === "admitted" && !entry.nativeSubmissionId) {
    if (!client.nativeQueueTransition) return false;
    try {
      const result = await client.nativeQueueTransition(operationId, { phase: "seat-withdrawal", reason: SEND_SEAT_REVOKED_REASON });
      const after = (await client.nativeQueueRead(conversationId)).find(row => row.entryId === operationId);
      return result.receipt.status === "failed" && after?.state === "refused" && after.reason === SEND_SEAT_REVOKED_REASON;
    } catch {
      // `prepared` makes the operation `delivering` before the executor calls
      // Codex. A losing conditional claim keeps custody for canonical evidence
      // or a later acknowledged native deletion.
      return false;
    }
  }
  if (!entry.nativeSubmissionId || entry.state !== "queued") return false;
  const { createHash } = await import("node:crypto");
  const prefix = `seat_withdraw_${createHash("sha256").update(operationId).digest("hex").slice(0, 40)}`;
  let key = prefix;
  for (let attempt = 0; attempt < 32; attempt++) {
    key = attempt ? `${prefix}_${attempt}` : prefix;
    const prior = await client.operationStatus(key);
    if (!prior || ["queued", "pending"].includes(prior.receipt.status)) break;
    if (prior.receipt.status !== "applied" && prior.receipt.status !== "failed") return false;
    if (attempt === 31) return false;
  }
  const command = { kind: "native-queue" as const, action: "delete" as const, conversationId,
    binding: entry.binding, entryId: entry.entryId, expectedRevision: entry.revision, idempotencyKey: key, operationId: key };
  await client.command(command);
  await executor.execute({ ...command, eventSeq: 0 });
  return (await client.nativeQueueRead(conversationId)).find(row => row.entryId === operationId)?.state === "removed";
}
