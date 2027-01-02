import type { Database } from "bun:sqlite";
import { runtimeHostKindForEngine, type RuntimeWriterStatus } from "@/lib/runtime/contracts";

type SessionKey = RuntimeWriterStatus["sessionKey"];
type Producer = { producer_kind: string; producer_key: string | null };

/** Antigravity events written before its projector recognized the engine have
 * the correct native key under the Claude producer namespace. */
export function otherAntigravityProducer(kind: string, key: string) {
  if (!key.startsWith("engine-host:antigravity:")) return null;
  if (kind === "antigravity-acp") return "claude-broker";
  return kind === "claude-broker" ? "antigravity-acp" : null;
}

function nativeReceiptKinds(engine: SessionKey["engine"]): string[] {
  const kind = runtimeHostKindForEngine(engine);
  return engine === "antigravity" ? [kind, "claude-broker"] : [kind];
}

export function nativeReceipt(producer: Producer) {
  const match = /^engine-host:(codex|claude|copilot|antigravity):(.+?):(\d+)(?::tail:(\d+))?$/.exec(producer.producer_key ?? "");
  if (!match) return null;
  const engine = match[1] as SessionKey["engine"];
  const sequence = Number(match[3]);
  if (!nativeReceiptKinds(engine).includes(producer.producer_kind) || !Number.isSafeInteger(sequence)) return null;
  return { engine, sessionId: match[2]!, sequence, tail: match[4] !== undefined };
}

/** The session behind an ACP host's receipt prefix. Codex and Claude keep
 * their newest receipt, so only these need a separate cursor. */
export function acpHostKey(eventKeyPrefix: string): SessionKey | null {
  const match = /^engine-host:(copilot|antigravity):(.+):$/.exec(eventKeyPrefix);
  return match && { engine: match[1] as SessionKey["engine"], sessionId: match[2]! };
}

interface UnpositionedObservation {
  subject: string;
  revision: number;
}

interface WriterTurn {
  id: string | null;
  cursor: number | null;
  needsProjection: boolean;
  projectedEnd?: number;
  unpositioned?: UnpositionedObservation;
}

interface WriterGeneration extends SessionKey {
  cursor: number;
  turns: WriterTurn[];
}

/** Null means the journal lost part of the scope before it began checkpointing. */
export type HandoffWriterWork = WriterGeneration[] | null;

function writerCursor(mark: RuntimeWriterStatus, producer: Producer): number | null {
  const { engine, sessionId } = mark.sessionKey;
  const epoch = /:(\d+)$/.exec(mark.writerClaim)?.[1];
  const key = producer.producer_key?.replace(/^structured-launch:[^:]+:/, "");
  const prefix = `structured-host:${engine}:${sessionId}:${epoch}:`;
  if (!epoch || producer.producer_kind !== runtimeHostKindForEngine(engine) || !key?.startsWith(prefix)) return null;
  const match = /^(\d+):/.exec(key.slice(prefix.length));
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : null;
}

export function observeHandoffWriter(work: HandoffWriterWork, mark: RuntimeWriterStatus, producer: Producer, nativeCursor?: unknown) {
  if (!work) return;
  const key = mark.sessionKey;
  let generation = work.find(row => row.engine === key.engine && row.sessionId === key.sessionId);
  if (!generation) {
    generation = { ...key, cursor: 0, turns: [] };
    work.push(generation);
  }
  const agentState = producer.producer_kind === "viewer" && producer.producer_key?.startsWith("agent-state:");
  const cursor = agentState
    ? typeof nativeCursor === "number" && Number.isSafeInteger(nativeCursor) && nativeCursor >= 0 ? nativeCursor : null
    : writerCursor(mark, producer);
  generation.cursor = Math.max(generation.cursor, cursor ?? 0);
  // A terminal receipt and the next writer observation agree on these turns.
  // Until that next publication, retain the exact native end in the journal.
  generation.turns = generation.turns.filter(turn => turn.projectedEnd === undefined);
  if (!mark.activeTurnId && mark.turn !== "running" && mark.turn !== "interrupt_requested") return;
  const id = mark.activeTurnId;
  const match = agentState && /^agent-state:([^:]+):(\d+)$/.exec(producer.producer_key ?? "");
  const observation = match && Number.isSafeInteger(Number(match[2]))
    ? { subject: match[1]!, revision: Number(match[2]) } : undefined;
  if (agentState && cursor === null) {
    // Keep this obligation alongside positioned observations. A queued health
    // sample can carry a native cursor from either side of this commit.
    const prior = generation.turns.find(turn => turn.id === id && turn.cursor === null
      && turn.unpositioned?.subject === observation?.subject);
    if (!prior) generation.turns.push({ id, cursor: null, needsProjection: true, ...(observation && { unpositioned: observation }) });
    else if (prior.unpositioned && observation) prior.unpositioned.revision = Math.max(prior.unpositioned.revision, observation.revision);
    return;
  }
  if (observation) {
    generation.turns = generation.turns.filter(turn => !(turn.id === id && turn.unpositioned?.subject === observation.subject
      && turn.unpositioned.revision < observation.revision));
  }
  const turn = generation.turns.find(row => row.id === id && row.cursor !== null);
  const boundary = Math.max(turn?.cursor ?? 0, cursor ?? generation.cursor);
  if (turn) {
    turn.cursor = boundary;
    turn.needsProjection = cursor === null;
  } else {
    generation.turns.push({ id, cursor: boundary, needsProjection: cursor === null });
  }
}

export function observeHandoffTurnEnd(work: HandoffWriterWork, turnId: string | null, producer: Producer) {
  if (!work || !turnId) return;
  const receipt = nativeReceipt(producer);
  if (!receipt || receipt.tail) return;
  const generation = work.find(row => row.engine === receipt.engine && row.sessionId === receipt.sessionId);
  if (!generation) return;
  const seq = receipt.sequence;
  generation.cursor = Math.max(generation.cursor, seq);
  const turn = generation.turns.find(row => row.id === turnId && row.cursor !== null);
  if (turn && turn.cursor !== null && seq > turn.cursor && turn.projectedEnd === undefined) {
    turn.projectedEnd = seq;
    turn.needsProjection = false;
  }
}

/** Upgrade an older session from its scoped, ordered publications. A pruned
 * prefix could have named a predecessor which the current projection replaced. */
export function recoverHandoffWriterWork(db: Database, scope: string, through: number): HandoffWriterWork {
  if (through === 0) return [];
  let revision = 0;
  const work: WriterGeneration[] = [];
  let key: SessionKey | undefined;
  for (const event of db.query<Producer & { revision: number; kind: string; payload_json: string }, [string, number]>(
    `SELECT revision, kind, producer_kind, producer_key, CASE WHEN kind IN ('session-status','turn-ended') THEN payload_json ELSE '{}' END AS payload_json
       FROM events WHERE scope=? AND revision<=? ORDER BY revision`,
  ).iterate(scope, through)) {
    if (event.revision !== ++revision) return null;
    // Before receipt checkpoints existed, a complete scoped event history
    // independently identifies every ACP generation and its highest sequence.
    const native = nativeReceipt(event);
    if (native?.engine === "copilot" || native?.engine === "antigravity") {
      const generation = work.find(row => row.engine === native.engine && row.sessionId === native.sessionId);
      if (generation) generation.cursor = Math.max(generation.cursor, native.sequence);
      else work.push({ engine: native.engine, sessionId: native.sessionId, cursor: native.sequence, turns: [] });
    }
    if (event.kind !== "turn-ended" && event.kind !== "session-status") continue;
    const payload = JSON.parse(event.payload_json);
    if (event.kind === "turn-ended") {
      observeHandoffTurnEnd(work, payload.turnId, event);
    } else {
      key = payload.sessionKey ?? key;
      if (typeof payload.writerClaim !== "string" || !("host" in payload && "turn" in payload && "activeTurnId" in payload)) continue;
      if (!key?.sessionId || !["codex", "claude", "copilot", "antigravity"].includes(key.engine)) return null;
      observeHandoffWriter(work, { ...payload, sessionKey: key }, event, payload.nativeCursor);
    }
  }
  return revision === through ? work : null;
}
