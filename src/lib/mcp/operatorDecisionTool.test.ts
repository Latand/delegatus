/* record_operator_decision through the MCP service with real seats, deliveries
   and database, all synthetic: docs/design/operator-decisions-table.md §3.6. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { decisionRows } from "@/lib/decisions/decisions.fixture";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import type { Member } from "@/lib/team/contract";
import { teamStore } from "@/lib/team/store";
import { productionDomainDependencies, viewerMcpBindings } from "./bindings";
import { recordOperatorDecisionBinding } from "./operatorDecisionTool";
import { createMcpToolService, McpToolRefusal, MemoryMcpReceiptStore } from "./server";
import { withWorkspaceMcpFence } from "./workspaceFence";

const AT = "2026-12-01T10:00:00.000Z";
let sandbox = "", previous: string | undefined, requests = 0;
let seat = "", otherSeat = "", legatus = "", worker = "";
const PROJECT = "project-a", OTHER = "project-b";

function designate(project: string, conversationId: string) {
  const intent = { project, conversationId, clientRequestId: `designate-${conversationId}` };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Fixture seat", mode: "existing", now: AT });
  if (completeOrchestratorSeatIntent({ ...intent, path: null, now: AT }).kind !== "activated") throw new Error("fixture seat");
}
function say(conversationId: string, key: string, text: string, origin: NonNullable<Parameters<ReturnType<typeof agentRegistry>["holdDelivery"]>[6]>["origin"] = { kind: "operator" }) {
  const delivery = agentRegistry().holdDelivery(conversationId as `conversation_${string}`, text, key, "text", [], null, { operationId: `op-${key}`, origin });
  agentRegistry().recordDeliveryOutcome(delivery.id, "delivered");
}

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decision-tool-"));
  process.env.LLV_STATE_DIR = sandbox;
  setSystemTime(new Date(AT));
  initializeStateCollections(path.join(sandbox, "state.sqlite"), []);
  const conversation = (name: string) => agentRegistry().ensureConversation("codex", path.join(sandbox, `${name}.jsonl`), "fixture-account").id;
  [seat, otherSeat, legatus, worker] = ["seat", "other", "legatus", "worker"].map(conversation) as [string, string, string, string];
  designate(PROJECT, seat);
  designate(OTHER, otherSeat);
  designate(ensureLegatusProject(), legatus);
});
afterEach(() => {
  closeAgentRegistryForTests();
  closeStateWriterConnections();
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const rows = () => { const db = new Database(path.join(sandbox, "state.sqlite")); try { return decisionRows(db); } finally { db.close(); } };
const decision = { quote: "Take the second layout", question: "Which layout ships?", decision: "Second layout" };

/** The whole path an agent's call takes: schema, workspace fence, receipts and the production binding. */
function service(caller: string | null) {
  const dependencies = { ...productionDomainDependencies, attentionAuthority: (): AttentionCallerAuthority =>
    caller ? { kind: "worker", conversationId: caller, role: null } as AttentionCallerAuthority : { kind: "unidentified" } as AttentionCallerAuthority };
  const tools = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore()), dependencies);
  return (args: Record<string, unknown> = {}) => tools.callTool("record_operator_decision", { clientRequestId: `decision-${++requests}`, ...decision, ...args });
}

test("a designated seat records the operator's words with a link the server built", async () => {
  say(seat, "typed", "Fine.\nTake the  second\nlayout, then ship.");
  const call = service(seat);
  const recorded = await call({ clientRequestId: "same-key" });
  expect(recorded).toMatchObject({ ok: true, recorded: "new", revision: 1, project: PROJECT, message: { conversationId: seat, messageRef: "op-typed", at: AT } });
  expect(rows()).toMatchObject([{ project: PROJECT, quote: "Take the  second\nlayout", message_ref: "op-typed", answered_by: "operator", answered_via: "chat" }]);
  // The same key answers its receipt, a new key finds the row, a changed decision adds a revision.
  expect(await call({ clientRequestId: "same-key" })).toMatchObject({ ok: true, replayed: true, recorded: "new" });
  expect(await call()).toMatchObject({ ok: true, recorded: "already-recorded", revision: 1 });
  expect(await call({ decision: "Second layout, later" })).toMatchObject({ ok: true, recorded: "revision", revision: 2 });
  expect(rows().map(row => row.choice_json)).toEqual(['["Second layout"]', '["Second layout, later"]']);
});

test("a paraphrase and an agent's text are refused with what to send, and write nothing", async () => {
  say(seat, "typed", "Take the second layout.");
  say(seat, "agent", "The operator wants the blue header.", { kind: "agent", role: "builder" });
  const call = service(seat);
  expect(await call({ quote: "The operator chose layout two" })).toMatchObject({ ok: false, code: "operator_message_not_found", error: expect.stringContaining("exact excerpt") });
  expect(await call({ quote: "wants the blue header" })).toMatchObject({ ok: false, code: "quote_agent_authored", error: expect.stringContaining("exact excerpt") });
  expect(rows()).toEqual([]);
});

test("a seat reads no message of another project and records under no other project", async () => {
  say(otherSeat, "foreign", "Take the second layout.");
  const call = service(seat);
  expect(await call()).toMatchObject({ ok: false, code: "operator_message_not_found" });
  const foreign = await call({ conversationId: otherSeat });
  expect(foreign).toMatchObject({ ok: false, code: "conversation_not_readable" });
  // An unknown conversation reads the same, so the answer probes nothing.
  const unknown = await call({ conversationId: "conversation_missing" });
  expect(unknown).toMatchObject({ ok: false, code: "conversation_not_readable" });
  if (foreign.ok || unknown.ok) throw new Error("expected refusals");
  expect(unknown.error).toBe(foreign.error);
  say(seat, "typed", "Take the second layout.");
  expect(await call({ project: OTHER })).toMatchObject({ ok: false, code: "cross_project_refused" });
  expect(rows()).toEqual([]);
});

test("workers, unidentified callers and a seat that lost its designation are refused", async () => {
  for (const id of [worker, seat]) say(id, `to-${id}`, "Take the second layout.");
  for (const caller of [worker, null]) expect(await service(caller)()).toMatchObject({ ok: false, code: "decision_seat_required" });
  const call = service(seat);
  designate(PROJECT, worker);
  expect(await call()).toMatchObject({ ok: false, code: "decision_seat_required" });
  expect(rows()).toEqual([]);
});

interface Hold { seat: string | null; project: string | null }
/** The binding alone, over seams a test can move between the read and the commit. */
function binding(caller: string, options: { held?: Hold; resolveProject?: (named: string) => string; conversationProject?: string | null; onDeliveries?: () => void } = {}) {
  return recordOperatorDecisionBinding({
    authority: () => ({ kind: "worker", conversationId: caller, role: null }) as AttentionCallerAuthority,
    seatProject: () => options.held ? options.held.project : null,
    conversationProject: () => options.conversationProject ?? null,
    deliveries: id => { const read = agentRegistry().recentTerminalDeliveryOwners(id as `conversation_${string}`); options.onDeliveries?.(); return read; },
    resolveProject: options.resolveProject ?? (named => named),
  });
}
async function refused(promise: unknown) {
  const error = await Promise.resolve(promise).then(() => null, (caught: unknown) => caught);
  if (!(error instanceof McpToolRefusal)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error.details;
}

test("Legatus records under the project a decision concerns, from its own chat or a seat's", async () => {
  say(legatus, "typed", "Take the second layout.");
  say(seat, "seat-chat", "Ship it on Friday.");
  const call = binding(legatus, { conversationProject: PROJECT });
  expect(await call({ ...decision, project: PROJECT })).toMatchObject({ recorded: "new", project: PROJECT });
  expect(await call({ quote: "Ship it on Friday", question: "When does it ship?", decision: "Friday", conversationId: seat }))
    .toMatchObject({ recorded: "new", project: PROJECT, message: { conversationId: seat } });
  expect(rows().map(row => row.project)).toEqual([PROJECT, PROJECT]);
});

test("a seat that loses its designation while the call waits writes nothing", async () => {
  say(seat, "typed", "Take the second layout.");
  const held: Hold = { seat, project: PROJECT };
  expect(await refused(binding(seat, { held, onDeliveries: () => { held.project = null; } })(decision))).toMatchObject({ code: "decision_seat_required", retryable: false });
  expect(rows()).toEqual([]);
});

test("a message a team member wrote is the member's decision", async () => {
  const member: Member = { id: "m_fixture", name: "Fixture", role: "member", status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  teamStore().insertMember(member);
  say(seat, "member-message", "Take the second layout.");
  teamStore().recordMessageAuthor({ clientMessageId: "member-message", conversationId: seat, memberId: member.id, at: AT, textDigest: null });
  await binding(seat, { held: { seat, project: PROJECT } })(decision);
  expect(rows()).toMatchObject([{ answered_by: "member" }]);
});

test("before the Viewer has prepared the table the call stays retryable under the same key", async () => {
  say(seat, "typed", "Take the second layout.");
  const db = new Database(path.join(sandbox, "state.sqlite"));
  db.exec("DROP TABLE operator_decision_revisions");
  db.close();
  expect(await refused(binding(seat, { held: { seat, project: PROJECT } })(decision))).toMatchObject({ code: "decisions_table_unavailable", status: 503, retryable: true, nextAction: "retry-same-key" });
});
