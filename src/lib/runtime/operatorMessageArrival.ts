import { createReadStream, promises as fs } from "node:fs";
import { createInterface } from "node:readline";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { nativeMergedContent, nativeTranscriptMembers } from "./claudeNativeDelivery";
import { decodeCodexStructuredUserText as marker } from "./codexStructuredUserText";
import { decodeCodexStructuredUserText } from "./codexStructuredUserText.server";
import { deliveryDedupToken } from "./deliveryDedup";
import { verifyBatchMembership } from "./inboxBatch";
import { sameMessageOrigin } from "./messageOrigin";
import type { ArrivalProof } from "./operatorMessageState";
import { structuredContentDigest } from "./structuredContent";
import { claudeTranscriptUserFromRecord, codexRolloutUserFromRecord } from "./transcriptUserRecords";

export interface Recipient {
  engine: string;
  session: string;
  path: string;
}

type Proofs = Map<string, ArrivalProof>;

/** One stream per target generation, irrespective of how many messages the
 * visible page contains. Keep only the answers for requested operation ids.
 *
 * Recipient histories are append-only and keep growing while the recipient
 * handles the very message being checked, so growth during the read is not a
 * change of evidence. The read stops at the size observed before it started;
 * afterwards the same file (device and inode) must still be at least that
 * long. A replaced or truncated history proves nothing. A final line still
 * being written cannot be parsed yet and is left for the next check. */
async function scan(path: string, signal: AbortSignal, filter: (line: string) => boolean,
  visit: (record: Record<string, unknown>) => void) {
  const stat = async () => {
    const s = await fs.stat(path, { bigint: true });
    if (!s.isFile()) throw new Error("Missing recipient history");
    return s;
  };
  const before = await stat();
  if (before.size === BigInt(0)) return;
  const stream = createReadStream(path, { signal, start: 0, end: Number(before.size - BigInt(1)) });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let held: string | undefined;
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      if (held !== undefined) visit(JSON.parse(held));
      held = filter(line) ? line : undefined;
    }
    signal.throwIfAborted();
    if (held !== undefined) {
      let record: Record<string, unknown> | undefined;
      try { record = JSON.parse(held); } catch { /* A partial final append. */ }
      if (record) visit(record);
    }
    const after = await stat();
    if (after.dev !== before.dev || after.ino !== before.ino || after.size < before.size) throw new Error("Recipient history changed");
  } finally { lines.close(); stream.destroy(); }
}

async function codexProofs(target: Recipient, owners: DeliveryOperationOwner[], signal: AbortSignal): Promise<Proofs> {
  const wanted = new Map<string, DeliveryOperationOwner>();
  for (const owner of owners) {
    const { kind, turnId, policy, operationId } = owner.command;
    // Live placement needs both acknowledgement and observation on the
    // intended turn. The retained rollout marker cannot attest to either.
    if (owner.batchId || kind === "steer" || policy === "steer-if-active" || policy === "steer-or-queue"
      || policy === "context-or-queue" || (kind === "inject" && turnId !== null)) continue;
    wanted.set(deliveryDedupToken(operationId), owner);
  }
  const found: Proofs = new Map();
  if (!wanted.size) return found;
  await scan(target.path, signal, line => line.includes("llv:structured-user"), record => {
    const user = codexRolloutUserFromRecord(record);
    if (!user) return;
    const token = marker(user.text).deliveryDedup;
    const owner = token && wanted.get(token);
    if (!owner) return;
    const id = owner.command.operationId;
    const message = decodeCodexStructuredUserText(user.text);
    const digest = message.contentDigest ?? (!user.hasImages && structuredContentDigest({ text: message.text, images: [] }));
    if (message.deliveryDedup === token && digest === owner.contentDigest && message.text === owner.evidenceText
      && sameMessageOrigin(message.origin ?? undefined, owner.command.origin)) found.set(id, "codex-rollout");
    else {
      found.delete(id);
      wanted.delete(token);
    }
  });
  return found;
}

async function claudeProofs(target: Recipient, owners: DeliveryOperationOwner[], signal: AbortSignal): Promise<Proofs> {
  const { FileClaudeDeliveryLedger } = await import("./claudeStreamBrokerHost");
  const ledger = new FileClaudeDeliveryLedger();
  const revision = await ledger.revision(target.session);
  if (!revision) return new Map();
  signal.throwIfAborted();
  const states = await ledger.loadDurable(target.session);
  signal.throwIfAborted();
  const found: Proofs = new Map();
  const pending = new Map<typeof states[number], string[]>();
  /* The broker settles an ordinary (non-native) Claude send by its echo: it
     allocates the one transcript user record that matches the input's content
     after its queue time, and stores that record's uuid. Every such delivery is
     `inferred`, so without this a delivered Claude message could never read as
     delivered (incident 2026-12-19). The allocation is proof only once the
     recipient's own history holds that exact record with this payload, and no
     other input of the session claims the same record. */
  const inferred = new Map<string, { id: string; state: typeof states[number] }>();
  const claimed = new Map<string, number>();
  for (const state of states) {
    if (state.delivered && state.engineMessageId) claimed.set(state.engineMessageId, (claimed.get(state.engineMessageId) ?? 0) + 1);
  }
  const unverifiedNative = states.some(state => state.nativeUnverified);
  for (const owner of owners) {
    const id = owner.command.operationId;
    const state = states.find(s => s.entry.id === (owner.batchId ?? id));
    if (!state || state.nativeUnverified || state.nativeNoWrite) continue;
    const { entry } = state;
    if (owner.batchId ? !verifyBatchMembership(entry, id, owner.contentDigest)
      || !sameMessageOrigin(entry.parts?.find(p => p.operationId === id)?.origin, owner.command.origin)
      : entry.contentDigest !== owner.contentDigest || !sameMessageOrigin(entry.origin, owner.command.origin)) continue;
    // Ledger replay validates session, process, writer and ordered membership.
    if (!state.native) {
      if (state.delivered && state.confirmation === "operation-bound" && state.engineMessageId) found.set(id, "claude-echo");
      else if (state.delivered && state.confirmation === "inferred" && state.engineMessageId && !owner.batchId
        && !unverifiedNative && claimed.get(state.engineMessageId) === 1) inferred.set(state.engineMessageId, { id, state });
    } else if (state.nativeResult?.inputUuids.includes(state.native.inputUuid)) found.set(id, "claude-result");
    else pending.set(state, [...pending.get(state) ?? [], id]);
  }
  if (pending.size) {
    const canonical = new Set(states.flatMap(s => s.nativeConsumed ? [s.nativeConsumed.canonicalUuid] : []));
    if (!canonical.size) return revision === await ledger.revision(target.session) ? found : new Map();
    const verified = new Set<typeof states[number]>();
    try {
      await scan(target.path, signal, line => line.includes('"user"') || line.includes("queued_command"), record => {
        const user = claudeTranscriptUserFromRecord(record);
        if (!user?.uuid || !canonical.has(user.uuid)) return;
        const members = nativeTranscriptMembers(states, user, target.session);
        if (!members) return;
        const state = members.at(-1)!;
        const consumed = state.nativeConsumed;
        if (!consumed || consumed.canonicalUuid !== user.uuid) return;
        const ids = members.map(m => m.native!.inputUuid);
        if (JSON.stringify(ids) !== JSON.stringify(consumed.mergedInputUuids ?? [consumed.inputUuid])
          || user.contentDigest !== nativeMergedContent(members).contentDigest) {
          for (const member of members) pending.delete(member);
          return;
        }
        for (const member of members) verified.add(member);
      });
      for (const state of verified) for (const id of pending.get(state) ?? []) found.set(id, "claude-input");
    } catch { /* Independent result and echo records still stand. */ }
  }
  if (inferred.size) {
    const seen = new Map<string, number>();
    const verified = new Set<string>();
    try {
      // Only lines naming an allocated record are parsed.
      const uuids = [...inferred.keys()];
      await scan(target.path, signal, line => uuids.some(uuid => line.includes(uuid)), record => {
        const user = claudeTranscriptUserFromRecord(record);
        const candidate = user?.uuid ? inferred.get(user.uuid) : undefined;
        if (!user?.uuid || !candidate) return;
        seen.set(user.uuid, (seen.get(user.uuid) ?? 0) + 1);
        const { entry, queuedAt } = candidate.state;
        const timestamp = Date.parse(user.timestamp ?? "");
        const queued = Date.parse(queuedAt ?? "");
        const sameContent = user.contentDigest === entry.contentDigest
          || (entry.content.images.length > 0 && user.imageCount === entry.content.images.length && user.text === entry.content.text);
        if (user.prompt !== false && !user.nativeIdentityInvalid && sameContent
          && Number.isFinite(timestamp) && Number.isFinite(queued) && timestamp >= queued) verified.add(user.uuid);
      });
      // A record copied under the same uuid is ambiguous and proves nothing.
      for (const uuid of verified) if (seen.get(uuid) === 1) found.set(inferred.get(uuid)!.id, "claude-transcript");
    } catch { /* A missing or changed history leaves these unconfirmed. */ }
  }
  return revision === await ledger.revision(target.session) ? found : new Map();
}

export async function operatorArrivals(target: Recipient, owners: DeliveryOperationOwner[], signal: AbortSignal): Promise<Proofs> {
  try {
    if (target.engine === "codex") return await codexProofs(target, owners, signal);
    if (target.engine === "claude") return await claudeProofs(target, owners, signal);
  } catch { /* Missing or changing evidence cannot confirm a message. */ }
  return new Map();
}
