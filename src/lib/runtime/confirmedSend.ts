import { ownerContextReference } from "@/lib/externalRelay/ownerContext";
import { structuredContentDigest } from "./structuredContent";
import fs from "node:fs";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { verifyBatchMembership } from "./inboxBatch";
import { claudeDeliveryPaths, MISSING_DELIVERY_TRANSCRIPT, type DeliveryOperationOwner, type RegistryFile } from "@/lib/agent/registry";

function missingOpen(error: unknown, path: string): boolean {
  const failure = error as NodeJS.ErrnoException;
  return failure.code === "ENOENT" && failure.syscall === "open" && failure.path === path;
}

export class MissingDeliveryTranscript extends Error {
  constructor(readonly owner: DeliveryOperationOwner, readonly paths: string[]) {
    super(MISSING_DELIVERY_TRANSCRIPT);
  }

  /** Never reuse the page's scan after waiting for the writer. */
  async stillMissing(authorize: () => void): Promise<boolean> {
    for (const path of this.paths) {
      authorize();
      try {
        const handle = await fs.promises.open(path, "r");
        await handle.close();
        return false;
      } catch (error) {
        if (!missingOpen(error, path)) throw error;
      }
    }
    return true;
  }
}

export interface ConfirmationPage {
  assertActive: () => void;
  claudeTurn?: Promise<void>;
  ledger?: import("./claudeStreamBrokerHost").FileClaudeDeliveryLedger;
  transcripts: Map<string, Promise<import("./claudeStreamBrokerHost").ClaudeTranscriptUser[] | null>>;
}

// The journal retains the compact envelope. Only a matching admission
// can name the full payload the engine actually received.
function recipientDigest(owner: DeliveryOperationOwner, text: string | null | undefined) {
  if (!text || owner.batchId) return owner.contentDigest;
  const ref = ownerContextReference(owner.command.operationId, text);
  return ref && structuredContentDigest({ text, images: [] }) === owner.contentDigest ? ref.contentDigest : owner.contentDigest;
}

/** Positive recipient evidence for one admitted operation. Canonical UUIDs are
 * durably allocated before reporting delivery unless only observing an existing
 * allocation. Absence, unreadable history and a different key prove nothing;
 * this function never writes input. */
async function legacyConfirmedSend(file: RegistryFile, operationId: string, consumeCanonicalTurn = true,
  preloaded?: { ledger: import("./claudeStreamBrokerHost").FileClaudeDeliveryLedger; states: import("./claudeStreamBrokerHost").ClaudeDeliveryState[] },
  page?: ConfirmationPage): Promise<boolean> {
  const owner = file.deliveryOperationOwners[operationId];
  if (!owner || (owner.command?.kind !== "send" && owner.command?.kind !== "steer" && owner.command?.kind !== "inject")) return false;
  if (owner.terminalReason === "delivery-discarded"
    || owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) return false;
  const delivery = file.heldDeliveries[owner.deliveryId];
  const conversation = file.conversations[owner.conversationId];
  // The operation owner survives reservation retention and records the
  // generation this attempt targeted, including after a successor is committed.
  const targetGenerationId = owner.targetGenerationId ?? delivery?.generationId;
  const generation = targetGenerationId
    ? conversation?.generations.find((candidate) => candidate.id === targetGenerationId)
    : null;
  if (!conversation || !generation) return false;
  try {
    if (conversation.engine === "codex") {
      if (owner.batchId) return false;
      const text = owner.evidenceText ?? delivery?.text;
      if (text === undefined || text === null) return false;
      const { readCodexConfirmedDelivery } = await import("./codexAppServerHost");
      const digest = recipientDigest(owner, text);
      return Boolean(await readCodexConfirmedDelivery(generation.path, {
        id: operationId, text, contentDigest: digest ?? undefined, expandedOwnerContext: digest !== owner.contentDigest,
      }));
    }
    if (conversation.engine !== "claude") return false;
    const { FileClaudeDeliveryLedger, scanClaudeTranscriptUsers } = await import("./claudeStreamBrokerHost");
    const ledger = preloaded?.ledger ?? new FileClaudeDeliveryLedger();
    let states = preloaded?.states ?? ledger.load(generation.id);
    const entryId = owner.batchId ?? operationId;
    const digest = recipientDigest(owner, owner.evidenceText ?? delivery?.text);
    const matches = (state: typeof states[number]) => state.entry.id === entryId
      && (owner.batchId ? verifyBatchMembership(state.entry, operationId, owner.contentDigest)
        : state.entry.contentDigest === digest);
    let target = states.find(matches);
    if (!target) return false;
    const entryDigest = target.entry.contentDigest;
    // A durable echo names the exact operation and payload, even if its runtime
    // transition timed out before that echo arrived.
    if (target.delivered && target.confirmation === "operation-bound" && target.engineMessageId) return true;
    // A legacy turn has no operation key. Establish uniqueness across all
    // registered copies before allocating any UUID, even on a direct read.
    const paths = claudeDeliveryPaths(file, owner);
    const users: import("./claudeStreamBrokerHost").ClaudeTranscriptUser[] = [];
    let readable = false;
    for (const path of paths) {
      page?.assertActive();
      let scan = page?.transcripts.get(path);
      if (!scan) {
        scan = scanClaudeTranscriptUsers(path);
        page?.transcripts.set(path, scan);
      }
      const records = await scan;
      if (!records) continue;
      readable = true;
      for (const user of records) {
        if (user.sessionId == null || user.sessionId === generation.id) users.push(user);
      }
    }
    // MCP and Viewer read in separate processes. The transcript read may have
    // overlapped another send's durable echo; allocate from the current ledger.
    states = ledger.load(generation.id);
    target = states.find(matches);
    if (!target || target.entry.contentDigest !== entryDigest) return false;
    if (target.delivered && target.confirmation === "operation-bound" && target.engineMessageId) return true;
    if (target.native || states.some(state => state.nativeUnverified)) return false;
    if (!readable && page && paths.length && owner.terminalState === "failed" && owner.terminalDisposition !== "lost") {
      throw new MissingDeliveryTranscript(owner, paths);
    }
    const reserved = new Set(states.flatMap(state => state.native ? [state.native.inputUuid] : []));
    const consumed = new Set(states.filter((state) => state.delivered && state.entry.id !== entryId && state.engineMessageId)
      .map((state) => state.engineMessageId));
    const candidates = users.filter((user) => user.uuid && !user.nativeIdentityInvalid && !consumed.has(user.uuid) && !reserved.has(user.uuid)
      && !user.mergedSendUuids?.some(uuid => reserved.has(uuid)));
    const matchesState = (user: typeof users[number], state: typeof states[number]): boolean => {
      const timestamp = Date.parse(user.timestamp ?? "");
      const queuedAt = Date.parse(state.queuedAt ?? "");
      return Number.isFinite(timestamp) && Number.isFinite(queuedAt) && timestamp >= queuedAt
        && (user.contentDigest === state.entry.contentDigest
          || (state.entry.content.images.length > 0
            && user.imageCount === state.entry.content.images.length
            && user.text === state.entry.content.text));
    };
    const evidenceImageCount = owner.batchId ? target.entry.content.images.length : owner.evidenceImageCount ?? 0;
    const evidenceText = owner.batchId ? target.entry.content.text : owner.evidenceText ?? target.entry.content.text;
    const targetCandidates = candidates.filter((user) => {
      if (target.engineMessageId && target.engineMessageId !== user.uuid) return false;
      const timestamp = Date.parse(user.timestamp ?? "");
      const queuedAt = Date.parse(target.queuedAt ?? "");
      return Number.isFinite(timestamp) && Number.isFinite(queuedAt) && timestamp >= queuedAt
        && (user.contentDigest === entryDigest
          || (evidenceImageCount > 0
            && user.imageCount === evidenceImageCount
            && user.text === evidenceText));
    });
    // Once a verified UUID is allocated, matching copies of that exact turn
    // keep their authority despite later pending sends or transcript replays.
    const allocated = target.delivered && target.confirmation === "inferred" && Boolean(target.engineMessageId);
    if (targetCandidates.length === 0 || (!allocated && targetCandidates.length !== 1)) return false;
    const user = targetCandidates[0]!;
    const matchingStates = states.filter((state) => (!state.delivered || state.entry.id === entryId || state.confirmation === "unverified")
      && (!state.engineMessageId || state.engineMessageId === user.uuid)
      && matchesState(user, state));
    if (allocated || (matchingStates.length === 1 && matchingStates[0]?.entry.id === entryId)) {
      if (consumeCanonicalTurn) {
        page?.assertActive();
        if (ledger.confirmDelivered(generation.id, entryId, user.uuid, "inferred") === "refused") return false;
        const current = ledger.load(generation.id);
        const allocation = current.find((state) => state.entry.id === entryId);
        return Boolean(allocation?.delivered && allocation.engineMessageId === user.uuid
          && allocation.confirmation !== "unverified"
          && !current.some((state) => state.entry.id !== entryId && state.delivered && state.engineMessageId === user.uuid));
      }
      return Boolean(target.delivered && target.engineMessageId === user.uuid && target.confirmation !== "unverified");
    }
    // A canonical Claude user turn has no operation key. Content and time
    // cannot distinguish competing sends or duplicate transcript turns.
  } catch (error) {
    if (page) throw error;
    // A failed evidence read never becomes a safe resend or a delivered claim.
  }
  return false;
}

/** One reader owns both arrival evidence and its terminal turn association. */
export interface ConfirmedSendEvidence {
  source: "canonical" | "claude-native-result" | "claude-native-input" | "claude-native-transcript" | "antigravity-ledger";
  turnId: string | null;
  sessionId?: string;
  inputUuid?: string;
  resultUuid?: string;
}

export async function readConfirmedSendEvidence(file: RegistryFile, operationId: string,
  consumeCanonicalTurn = true, page?: ConfirmationPage): Promise<ConfirmedSendEvidence | null> {
  const owner = file.deliveryOperationOwners[operationId];
  if (!owner || (owner.command?.kind !== "send" && owner.command?.kind !== "steer" && owner.command?.kind !== "inject")
    || owner.terminalReason === MISSING_DELIVERY_TRANSCRIPT
    || owner.terminalReason === "delivery-discarded"
    || owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) return null;
  const conversation = file.conversations[owner.conversationId];
  const generationId = owner.targetGenerationId ?? file.heldDeliveries[owner.deliveryId]?.generationId;
  const generation = conversation?.generations.find(candidate => candidate.id === generationId);
  if (!generation) return null;
  if (conversation.engine === "antigravity") {
    if (owner.batchId) return null;
    try {
      const { readAntigravityConfirmedDelivery } = await import("./antigravityAcpHost");
      const proof = await readAntigravityConfirmedDelivery(generation.id, operationId, {
        artifactPath: generation.path,
      });
      return proof ? { source: "antigravity-ledger", turnId: proof.turnId, sessionId: generation.id } : null;
    } catch {
      return null;
    }
  }
  if (conversation.engine === "claude") {
    // A shared transcript must not resume sixteen synchronous allocations
    // together. Yield between readers while status RPCs stay concurrent.
    let release: (() => void) | undefined;
    if (page) {
      const previous = page.claudeTurn;
      page.claudeTurn = new Promise<void>(resolve => { release = resolve; });
      await previous;
    }
    try {
      page?.assertActive();
      const { FileClaudeDeliveryLedger } = await import("./claudeStreamBrokerHost");
      const ledger = page ? page.ledger ??= new FileClaudeDeliveryLedger(undefined, true) : new FileClaudeDeliveryLedger();
      const states = ledger.load(generation.id);
      let target = states.find(state => state.entry.id === (owner.batchId ?? operationId));
      if (target?.nativeUnverified) return null;
      if (target?.native) {
        const durable = await ledger.loadDurable(generation.id);
        target = durable.find(state => state.entry.id === (owner.batchId ?? operationId));
        if (!target?.native || target.nativeUnverified || target.nativeNoWrite) return null;
        if (owner.batchId ? !verifyBatchMembership(target.entry, operationId, owner.contentDigest)
          : target.entry.contentDigest !== recipientDigest(owner, owner.evidenceText ?? file.heldDeliveries[owner.deliveryId]?.text)) return null;
        const proof = target.nativeResult;
        if (!proof && target.delivered && target.nativeConsumed?.turnId) return {
          source: "claude-native-input", turnId: target.nativeConsumed.turnId,
          sessionId: generation.id, inputUuid: target.native.inputUuid,
        };
        // Without a result the recipient's own record of this input proves the
        // arrival. It names no turn owner, so none is claimed.
        if (!proof) {
          const { claudeInputArrived } = await import("./claudeTranscriptArrival");
          const paths = claudeDeliveryPaths(file, owner);
          let readable = false;
          let inconclusive: unknown;
          for (const path of paths) {
            page?.assertActive();
            try {
              if (await claudeInputArrived(path, durable, target, generation.id)) {
                return { source: "claude-native-transcript", turnId: null, sessionId: generation.id, inputUuid: target.native.inputUuid };
              }
              readable = true;
            } catch (error) {
              if (!missingOpen(error, path)) inconclusive = error;
            }
          }
          if (inconclusive) throw inconclusive;
          if (!readable && page && paths.length && owner.terminalState === "failed" && owner.terminalDisposition !== "lost") {
            throw new MissingDeliveryTranscript(owner, paths);
          }
          return null;
        }
        // load() validates session, writer, process and ordered input membership
        // against the persisted intent. A transcript echo alone has no owner.
        return target.delivered && proof.sessionId === generation.id && proof.inputUuids.includes(target.native.inputUuid)
          ? { source: "claude-native-result", turnId: proof.turnId, sessionId: proof.sessionId,
            inputUuid: target.native.inputUuid, resultUuid: proof.resultUuid } : null;
      }
      return await legacyConfirmedSend(file, operationId, consumeCanonicalTurn, { ledger, states }, page) ? { source: "canonical", turnId: null } : null;
    } catch (error) {
      if (page) throw error;
      return null;
    } finally {
      if (release) setTimeout(release, 0);
    }
  }
  return await legacyConfirmedSend(file, operationId, consumeCanonicalTurn)
    ? { source: "canonical", turnId: null, sessionId: generation.id } : null;
}

/** Compatibility for arrival-only observers. This never admits a send. */
export async function confirmedSend(file: RegistryFile, operationId: string, consumeCanonicalTurn = true): Promise<boolean> {
  return Boolean(await readConfirmedSendEvidence(file, operationId, consumeCanonicalTurn));
}
