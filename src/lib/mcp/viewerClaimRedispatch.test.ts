import { expect, test } from "bun:test";

import { viewerMcpBindings, viewerMcpToolPolicy } from "./bindings";
import {
  McpDispatchUncertainError,
  McpToolRefusal,
  MemoryMcpReceiptStore,
  createMcpToolService,
  type McpToolBindings,
  type McpToolName,
  type McpToolResult,
} from "./server";

type Answer = McpToolResult & Record<string, unknown>;

function serviceFor(tool: McpToolName, steps: Array<() => Record<string, unknown>>) {
  let calls = 0;
  const bindings = { [tool]: async () => {
    const step = steps[Math.min(calls, steps.length - 1)]!;
    calls += 1;
    return step();
  } } as unknown as McpToolBindings;
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  return { call: (args: Record<string, unknown>) => service.callTool(tool, args) as Promise<Answer>, calls: () => calls };
}

const lostReply = () => { throw new McpDispatchUncertainError("Viewer control dispatch timed out"); };

test.each([
  ["telegram_bot_send", { chat: "team", text: "status" }, { messageIds: [41] }],
  ["telegram_bot_send_document", { chat: "team", path: "/tmp/report.pdf" }, { messageIds: [42] }],
] as const)("%s: a repeat after an unknown outcome asks the Viewer again and keeps its answer (#3786)", async (tool, fields, done) => {
  const harness = serviceFor(tool, [lostReply, () => ({ ...done })]);
  const args = { clientRequestId: `claim-${tool}`, ...fields };
  expect(await harness.call(args)).toMatchObject({ ok: false, code: "outcome_unknown" });
  expect(await harness.call(args)).toMatchObject({ ok: true, ...done });
  expect(harness.calls()).toBe(2);
  // The answer the Viewer gave is now the receipt; nothing is dispatched again.
  expect(await harness.call(args)).toMatchObject({ ok: true, replayed: true, ...done });
  expect(harness.calls()).toBe(2);
});

test("telegram_bot_send: the bot's own uncertainty is asked again, a finished send is not (#3786)", async () => {
  const uncertain = () => { throw new McpToolRefusal("an earlier send never finished", { code: "send_uncertain", retryable: false }); };
  const harness = serviceFor("telegram_bot_send", [lostReply, uncertain, () => ({ messageIds: [7], alreadySent: true })]);
  const args = { clientRequestId: "claim-in-flight", chat: "team", text: "status" };
  expect(await harness.call(args)).toMatchObject({ ok: false, code: "outcome_unknown" });
  expect(await harness.call(args)).toMatchObject({ ok: false, code: "send_uncertain" });
  expect(await harness.call(args)).toMatchObject({ ok: true, messageIds: [7] });
  expect(await harness.call(args)).toMatchObject({ ok: true, replayed: true });
  expect(harness.calls()).toBe(3);
});

test("a tool with no Viewer-side claim still replays its unknown outcome without a second dispatch", async () => {
  const harness = serviceFor("bridge_directive", [lostReply, () => ({ sent: true })]);
  const args = { clientRequestId: "no-claim", project: "demo", text: "do the thing" };
  const first = await harness.call(args);
  expect(first).toMatchObject({ ok: false, code: "outcome_unknown" });
  expect(await harness.call(args)).toMatchObject({ ok: false, code: "outcome_unknown", replayed: true });
  expect(harness.calls()).toBe(1);
});

test("pipeline_action: a guard field on an action it does not guard leaves the clientRequestId usable (#3741)", async () => {
  const patched: unknown[] = [];
  const seat = { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" };
  const domain = {
    attentionAuthority: () => ({ kind: "worker", conversationId: seat.conversationId, role: seat.role }),
    callerAttribution: () => seat,
    authorizedSeats: () => [],
    registrySnapshot: () => ({ conversations: {}, conversationAliases: {}, memberships: {}, lineageEdges: {}, receipts: {}, entries: {} }),
    patchPipeline: async (id: string, body: unknown) => { patched.push(body); return { pipeline: { id, stages: [], state: "running" } }; },
    getPipelines: () => ({ pipelines: [] }),
  };
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, domain as never), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain as never));
  const skip = { clientRequestId: "skip-with-stray-guard", pipelineId: "pipeline-1", action: "skip-stage", stageId: "visual", reason: "not needed" };
  const refused = await service.callTool("pipeline_action", { ...skip, expectedRevision: "abcdef1" }) as Answer;
  expect(refused).toMatchObject({ ok: false, retryable: true });
  expect(patched).toHaveLength(0);
  const corrected = await service.callTool("pipeline_action", skip) as Answer;
  expect(corrected).toMatchObject({ ok: true, replayed: false });
  expect(patched).toHaveLength(1);
});

test("rotate_orchestrator: a repeat of an accepted, unseated rotation asks the Viewer again under its original project", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const steps = [
    () => ({ project: "repo-canonical", conversationId: null, seat: null, replayed: false,
      pending: true, code: "rotation_launch_pending", accepted: true }),
    () => ({ project: "repo-canonical", conversationId: "conversation_successor", seat: { seatEpoch: 9 }, replayed: true }),
  ];
  const bindings = { rotate_orchestrator: async (args: Record<string, unknown>) => {
    seen.push(args);
    return steps[Math.min(seen.length - 1, steps.length - 1)]!();
  } } as unknown as McpToolBindings;
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  const args = { clientRequestId: "rotation-recovery-key", project: "Display Name", engine: "claude" };
  const call = () => service.callTool("rotate_orchestrator", args) as Promise<Answer>;

  expect(await call()).toMatchObject({ ok: true, pending: true, code: "rotation_launch_pending", seat: null });
  // The cached 202 is not the answer: the Viewer is asked again, for the
  // canonical project the first answer recorded, under the same key.
  expect(await call()).toMatchObject({ ok: true, conversationId: "conversation_successor", seat: { seatEpoch: 9 } });
  expect(seen).toHaveLength(2);
  expect(seen[1]).toMatchObject({ clientRequestId: "rotation-recovery-key", project: "repo-canonical", engine: "claude" });
  // A settled rotation is idempotent: nothing is dispatched again.
  expect(await call()).toMatchObject({ ok: true, replayed: true, seat: { seatEpoch: 9 } });
  expect(seen).toHaveLength(2);
});

test("rotate_orchestrator: an unknown outcome is asked again, while a refusal and a stuck-intent close stay their answers", async () => {
  const unknown = serviceFor("rotate_orchestrator", [lostReply, () => ({ project: "proj-a", conversationId: "conversation_x", seat: { seatEpoch: 3 } })]);
  const unknownArgs = { clientRequestId: "rotation-unknown", project: "proj-a" };
  expect(await unknown.call(unknownArgs)).toMatchObject({ ok: false, code: "outcome_unknown" });
  expect(await unknown.call(unknownArgs)).toMatchObject({ ok: true, seat: { seatEpoch: 3 } });
  expect(await unknown.call(unknownArgs)).toMatchObject({ ok: true, replayed: true });
  expect(unknown.calls()).toBe(2);

  const refusal = () => { throw new McpToolRefusal("an orchestrator seat transition is already in progress", { code: "seat_intent_in_progress", retryable: false }); };
  const refused = serviceFor("rotate_orchestrator", [refusal, () => ({ project: "proj-a", seat: { seatEpoch: 4 } })]);
  const refusedArgs = { clientRequestId: "rotation-refused", project: "proj-a" };
  expect(await refused.call(refusedArgs)).toMatchObject({ ok: false, code: "seat_intent_in_progress" });
  expect(await refused.call(refusedArgs)).toMatchObject({ ok: false, code: "seat_intent_in_progress", replayed: true });
  expect(refused.calls()).toBe(1);

  const close = serviceFor("rotate_orchestrator", [() => ({ project: "proj-a", closed: true, replayed: false, seat: null }), () => ({ closed: false })]);
  const closeArgs = { clientRequestId: "close-stuck-once", project: "proj-a",
    closeStuckIntent: { clientRequestId: "seat-autorotate-held", seatEpoch: 4, reason: "Its launch was never sent." } };
  expect(await close.call(closeArgs)).toMatchObject({ ok: true, closed: true });
  expect(await close.call(closeArgs)).toMatchObject({ ok: true, closed: true, replayed: true });
  expect(close.calls()).toBe(1);
});
