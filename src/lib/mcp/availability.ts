export type ConversationAvailabilitySnapshot = {
  loaded: boolean;
  ids: ReadonlySet<string>;
  /** Conversations of the agents an engine runs itself, by the engine's id. */
  native: ReadonlyMap<string, string>;
};

const NATIVE_ID = /(?:^|[/\\-])(?:agent-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<=agent-)[\w-]{6,})\.jsonl$/i;
/** The engine's own id of the conversation in a transcript file: a thread id,
    or the id an engine gives an agent it started. */
export const nativeConversationId = (path: string): string | null => NATIVE_ID.exec(path)?.[1] ?? null;

let snapshot: ConversationAvailabilitySnapshot = { loaded: false, ids: new Set(), native: new Map() };
const listeners = new Set<(value: ConversationAvailabilitySnapshot) => void>();

export function conversationAvailabilitySnapshot(): ConversationAvailabilitySnapshot {
  return snapshot;
}

export function publishConversationAvailability(ids: ReadonlySet<string>, native: ReadonlyMap<string, string> = new Map()): void {
  snapshot = { loaded: true, ids, native };
  for (const listener of listeners) listener(snapshot);
}

export function subscribeConversationAvailability(
  listener: (value: ConversationAvailabilitySnapshot) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
