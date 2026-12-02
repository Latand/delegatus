import type { Database } from "bun:sqlite";
import { conversationScope, installHandoffWriteClock, sessionScope } from "@/lib/runtime/handoffWriteClock";

export function installJournalHandoffClock(db: Database) {
  const field = (json: string, name: string) => `json_extract(${json},'$.${name}')`;
  const recipient = (id: string) => `coalesce(${conversationScope(id)}, '*')`;
  const fromScope = (scope: string) => `CASE WHEN substr(${scope},1,8)='session:' THEN substr(${scope},9) END`;
  const eventRecipient = (r: string) => `coalesce(${fromScope(r + ".scope")}, ${field(r + ".payload_json", "conversationId")})`;
  const operation = (r: string) => `(SELECT conversation_id FROM operations WHERE operation_id=${r}.operation_id)`;
  const session = (json: string, prefix = "") => sessionScope(
    `${field(json, prefix + "sessionKey.engine")} || ':' || ${field(json, prefix + "sessionKey.sessionId")}`);
  installHandoffWriteClock(db, {
    events: r => [recipient(eventRecipient(r)), conversationScope(field(r + ".payload_json", "conversationId")), session(r + ".payload_json")],
    projections: r => [recipient(`coalesce(${fromScope(r + ".scope")},${field(r + ".state_json", "payload.conversationId")})`),
      conversationScope(field(r + ".state_json", "payload.conversationId")), session(r + ".state_json", "payload.")],
    scope_revisions: r => [recipient(`coalesce(${fromScope(r + ".scope")},
      (SELECT ${eventRecipient("e")} FROM events e WHERE e.scope=${r}.scope AND e.revision=${r}.revision))`)],
    consumer_checkpoints: r => [recipient(`(SELECT ${eventRecipient("e")} FROM events e WHERE e.event_id=${r}.event_id)`)],
    consumer_cursors: () => ["'*'"],
    handoff_operation_admissions: r => [conversationScope(r + ".conversation_id")],
    entities: r => [recipient(`CASE WHEN ${r}.kind='session' THEN ${r}.id ELSE ${field(r + ".state_json", "conversationId")} END`),
      conversationScope(field(r + ".state_json", "conversationId")), session(r + ".state_json"),
      `CASE WHEN json_array_length(${r}.state_json,'$.handoffWriterWorkV2') > 1 THEN '*' END`,
      sessionScope(`${field(r + ".state_json", "handoffWriterWorkV2[0].engine")} || ':' || ${field(r + ".state_json", "handoffWriterWorkV2[0].sessionId")}`)],
    session_live_handoffs: r => [conversationScope(r + ".id")],
    producer_receipts: r => [recipient(`coalesce(CASE WHEN ${field(r + ".event_json", "scope.type")}='session'
      THEN ${field(r + ".event_json", "scope.id")} END, ${field(r + ".event_json", "payload.conversationId")})`),
      session(r + ".event_json", "payload."), `CASE WHEN ${r}.producer_key GLOB 'engine-host:*' THEN '*' END`],
    handoff_native_cursors: r => [conversationScope(r + ".conversation_id"), sessionScope(`${r}.engine || ':' || ${r}.session_id`)],
    operations: r => [conversationScope(r + ".conversation_id"), session(r + ".request_json"),
      `CASE WHEN json_array_length(${r}.request_json,'$.targets') > 0 THEN '*' END`],
    delivery_operation_actions: r => [recipient(operation(r))],
    outbox: r => [recipient(field(r + ".payload_json", "conversationId")), session(r + ".payload_json")],
    native_queue_entries: r => [conversationScope(r + ".conversation_id"), session(r + ".state_json")],
    native_queue_operation_holds: r => [recipient(`(SELECT conversation_id FROM native_queue_entries WHERE entry_id=${r}.entry_id)`)],
  });
}
