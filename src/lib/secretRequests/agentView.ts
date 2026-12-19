import type { SecretRequestRecord, SecretState } from "./types";

/** What an agent may learn about a request (§4.1). Every field is copied from
 * the record, which holds no value; of the value only its length is told. */
export interface SecretRequestAgentView {
  requestId: string;
  reference: string;
  state: SecretState;
  purpose: string;
  destination: { kind: "file" | "env"; path: string; key?: string; effect: string; git: string };
  createdAt: string;
  expiresAt: string;
  taskId?: string;
  requester?: { conversationId: string; role: string; title: string | null };
  length?: number;
  enteredAt?: string;
  endedAt?: string;
  endedBy?: "operator" | "requester" | "expiry";
  outcomeMessage?: NonNullable<SecretRequestRecord["outcome"]>["state"];
}

export const SECRET_NEXT_STEP = "The operator was asked in Delegatus. Do not ask for the value in chat. You get one message when it is saved, declined or expired; read_secret_request reads the state.";

export function secretReference(id: string): string {
  return `#secret-${id.slice(3, 11)}`;
}

const iso = (at: number) => new Date(at).toISOString();

/** `withRequester` names who asked, for a seat reading its project's requests. */
export function secretRequestAgentView(record: SecretRequestRecord, withRequester = false): SecretRequestAgentView {
  const { destination } = record;
  const last = record.transitions.at(-1)!;
  const ended = record.state === "cancelled" || record.state === "expired";
  return {
    requestId: record.id,
    reference: secretReference(record.id),
    state: record.state,
    purpose: record.purpose,
    destination: {
      kind: destination.kind, path: destination.path,
      ...(destination.kind === "env" ? { key: destination.key } : {}),
      effect: destination.effect, git: destination.git,
    },
    createdAt: iso(record.createdAt),
    expiresAt: iso(record.expiresAt),
    ...(record.taskId ? { taskId: record.taskId } : {}),
    ...(withRequester ? { requester: {
      conversationId: record.requester.conversationId, role: record.requester.role, title: record.requester.title,
    } } : {}),
    ...(record.state === "entered" ? { length: record.length, enteredAt: iso(record.enteredAt) } : {}),
    ...(ended ? { endedAt: iso(last.at), endedBy: last.actor === "requester" ? "requester" : last.actor === "expiry" ? "expiry" : "operator" } : {}),
    ...(record.outcome ? { outcomeMessage: record.outcome.state } : {}),
  };
}
