import type { Database } from "bun:sqlite";
import { runtimeHostKindForEngine, type RuntimeWriterStatus } from "@/lib/runtime/contracts";

type SessionKey = RuntimeWriterStatus["sessionKey"];
type Producer = { producer_kind: string; producer_key: string | null };

interface WriterGeneration extends SessionKey {
  cursor: number;
  turns: { id: string | null; cursor: number; needsProjection: boolean; projectedEnd?: number }[];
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

export function observeHandoffWriter(work: HandoffWriterWork, mark: RuntimeWriterStatus, producer: Producer) {
  if (!work) return;
  const key = mark.sessionKey;
  let generation = work.find(row => row.engine === key.engine && row.sessionId === key.sessionId);
  if (!generation) {
    generation = { ...key, cursor: 0, turns: [] };
    work.push(generation);
  }
  const cursor = writerCursor(mark, producer);
  generation.cursor = Math.max(generation.cursor, cursor ?? 0);
  // A terminal receipt and the next writer observation agree on these turns.
  // Until that next publication, the gate also checks the native ledger end.
  generation.turns = generation.turns.filter(turn => turn.projectedEnd === undefined);
  if (!mark.activeTurnId && mark.turn !== "running" && mark.turn !== "interrupt_requested") return;
  const turn = generation.turns.find(row => row.id === mark.activeTurnId);
  if (turn) {
    turn.cursor = Math.max(turn.cursor, cursor ?? generation.cursor);
    turn.needsProjection = cursor === null;
  } else {
    generation.turns.push({ id: mark.activeTurnId, cursor: cursor ?? generation.cursor, needsProjection: cursor === null });
  }
}

export function observeHandoffTurnEnd(work: HandoffWriterWork, turnId: string | null, producer: Producer) {
  if (!work || !turnId) return;
  const match = /^engine-host:(codex|claude|copilot|antigravity):(.+):(\d+)$/.exec(producer.producer_key ?? "");
  if (!match) return;
  const generation = work.find(row => row.engine === match[1] && row.sessionId === match[2]);
  const seq = Number(match[3]);
  if (!generation || producer.producer_kind !== runtimeHostKindForEngine(generation.engine) || !Number.isSafeInteger(seq)) return;
  generation.cursor = Math.max(generation.cursor, seq);
  const turn = generation.turns.find(row => row.id === turnId);
  if (turn && seq > turn.cursor && turn.projectedEnd === undefined) {
    turn.projectedEnd = seq;
    turn.needsProjection = false;
  }
}

/** Upgrade an older session from its scoped, ordered publications. A pruned
 * prefix could have named a predecessor which the current projection replaced. */
export function recoverHandoffWriterWork(db: Database, scope: string, through: number): HandoffWriterWork {
  if (through === 0) return [];
  if (!db.query("SELECT 1 FROM events WHERE scope=? AND revision=1").get(scope)) return null;
  const work: WriterGeneration[] = [];
  let key: SessionKey | undefined;
  for (const event of db.query<Producer & { kind: string; payload_json: string }, [string, number]>(
    "SELECT kind, producer_kind, producer_key, payload_json FROM events WHERE scope=? AND revision<=? AND kind IN ('session-status','turn-ended') ORDER BY revision",
  ).iterate(scope, through)) {
    const payload = JSON.parse(event.payload_json);
    if (event.kind === "turn-ended") {
      observeHandoffTurnEnd(work, payload.turnId, event);
    } else {
      key = payload.sessionKey ?? key;
      if (typeof payload.writerClaim !== "string" || !("host" in payload && "turn" in payload && "activeTurnId" in payload)) continue;
      if (!key?.sessionId || !["codex", "claude", "copilot", "antigravity"].includes(key.engine)) return null;
      observeHandoffWriter(work, { ...payload, sessionKey: key }, event);
    }
  }
  return work;
}
