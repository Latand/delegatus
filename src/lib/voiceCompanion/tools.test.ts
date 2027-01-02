import { VOICE_ASK_MAX_CHARS } from "./liveGate";
import { fixtureBoardReads } from "./boardReads.fixture";
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-registry-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const { CompanionStorage } = await import("./storage");
const { CompanionAdmission } = await import("./admission");
const { COMPANION_TOOL_REGISTRY, COMPANION_TOOLS, EGRESS_TOOLS, runCompanionTool } = await import("./tools");

test("every delegation tool declares egress and only task creation carries model text out", () => {
  expect([...EGRESS_TOOLS]).toEqual(["request_orchestrator_delegation"]);
  for (const entry of COMPANION_TOOL_REGISTRY.filter(entry => entry.class === "delegation"))
    expect(typeof entry.egress, entry.name).toBe("boolean");
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("prototype selectors have strict nullable fields and bounded variants and language", async () => {
  const { validToolValue, READ_SCHEMAS } = await import("./readSchemas");
  for (const name of ["read_prototype_review", "view_prototype_frame"]) {
    const schema = COMPANION_TOOLS.find(tool => tool.name === name)!.parameters;
    expect(schema.required).toEqual(Object.keys(schema.properties));
    expect(schema.additionalProperties).toBe(false);
    for (const key of ["project", "taskId", "reviewId", "query", "refresh"]) expect(validToolValue(READ_SCHEMAS[name][key], null)).toBe(true);
  }
  const frame = READ_SCHEMAS.view_prototype_frame;
  for (const variants of [[], [1, 2, 3, 4], [0], [10], [1.5]]) expect(validToolValue(frame.variants, variants)).toBe(false);
  expect(validToolValue(frame.variants, [3, 1, 2])).toBe(true);
  expect(validToolValue(frame.lang, "fr")).toBe(false);
});

test("all declarations execute through one allowlist, parameter schema and project fence", async () => {
  let ended = false;
  const admission = new CompanionAdmission(new CompanionStorage(), { recipient: () => null, reports: () => [], send: async () => { throw new Error("unexpected delivery"); } });
  const session = admission.create({ project: "fixture", locale: "en", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [{ id: "task-a", project: "fixture", text: "A task", status: "open" }, { id: "task-b", project: "foreign", text: "Foreign", status: "open" }],
    pipelines: () => [{ id: "pipeline-a", project: "fixture", task: "A pipeline", state: "running", stages: [], runs: [] }],
    activity: async () => [{ conversationId: "conversation_a", project: "fixture", title: "Agent", lifecycle: "running" }], messages: async () => [{ role: "assistant", text: "Checked it" }],
    fleet: async () => ({ summary: { agents: { live: 1, running: 1 }, byEngine: { claude: [1, 1] } }, agents: [] }) });
  const context = { project: "fixture", sessionId: session.id, callId: "call-a", delegationId: "delegation-a", admission, reads, clock: () => ({ status: "done" }), endConversation: () => { ended = true; } };
  const args: Record<string, Record<string, unknown>> = { list_tasks: {}, get_task: { taskId: "task-a" }, list_pipelines: {}, get_pipeline: { pipelineId: "pipeline-a" },
    agent_activity: {}, agent_fleet: {}, get_orchestrator: {}, list_projects: {}, conversation_messages: { conversationId: "conversation_a" }, orchestrator_messages:{},orchestrator_actions:{},show_orchestrator_message:{message:null,read_aloud:false},search_transcripts:{query:"plan"},read_prototype_review:{taskId:"task-a"},view_prototype_frame:{taskId:"task-a",variants:[1]}, relay_owner_history: { action: "groups" }, orchestrator_reports: {}, reread_orchestrator_report: { report: null }, request_orchestrator_delegation: { instruction: "Review it", confirmation_reason: null },
    resolve_orchestrator_confirmation: { decision: "send" }, end_conversation: {}, hands_free: { enabled: true }, hands_free_brief: { cursor: null }, timer: { action: "list", minutes: null, label: null, timer: null }, call_clock: { from: null, to: null } };
  expect(COMPANION_TOOLS.map(row => row.name)).toEqual(COMPANION_TOOL_REGISTRY.map(row => row.name));
  for (const tool of COMPANION_TOOL_REGISTRY) {
    expect(await runCompanionTool(context, tool.name, args[tool.name])).toBeDefined();
    await expect(runCompanionTool(context, tool.name, { ...args[tool.name], arbitrary: "foreign" })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
    if (tool.class === "board-read")
      expect(await runCompanionTool(context, tool.name, { ...args[tool.name], arbitrary: null })).toBeDefined();
    else
      await expect(runCompanionTool(context, tool.name, { ...args[tool.name], arbitrary: null })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  }
  expect(ended).toBe(true);
  await expect(runCompanionTool(context, "send_message", {})).rejects.toThrow("TOOL_NOT_ALLOWED");
  await expect(runCompanionTool({ ...context, clock: undefined }, "call_clock", { from: null, to: null })).rejects.toThrow("TOOL_NOT_ALLOWED");
  expect(await runCompanionTool(context, "get_task", { taskId: "task-b" })).toEqual(await runCompanionTool(context, "get_task", { taskId: "missing-card" }));
  await expect(runCompanionTool(context, "get_task", {})).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  admission.retire(session.id);
  await expect(runCompanionTool(context, "end_conversation", {})).rejects.toThrow("SESSION_CLOSED");
});

test("orchestrator reads discard only unlisted nulls before dispatch and normalization", async () => {
  const now = () => 1792713600000;
  const admission = new CompanionAdmission(new CompanionStorage(now), { recipient: () => null, reports: () => [], send: async () => { throw new Error("unexpected delivery"); } }, now);
  const session = admission.create({ project: "fixture", locale: "en", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [],
    messages: async () => [{ role: "assistant", text: "The review passed." }] });
  const context = { project: "fixture", sessionId: session.id, callId: "read-arguments", delegationId: "read-arguments", admission, reads, endConversation: () => undefined };
  const args = { project: null, before: null, limit: 12, refresh: null, since: null };
  const normalized = { project: "fixture", limit: 12 };
  expect(reads.normalize("fixture", "orchestrator_messages", args)).toEqual(normalized);
  expect(reads.normalize("fixture", "orchestrator_messages", { ...args, message: null, offset: null, at: null, limit: null })).toEqual({ project: "fixture", limit: 6 });
  const result = await runCompanionTool(context, "orchestrator_messages", args);
  expect(result).toMatchObject({ rows: [{ text: "The review passed." }] });
  const calls: unknown[] = [];
  expect(await runCompanionTool({ ...context, read: async (name, values) => {
    calls.push({ name, values });
    return reads.call("fixture", name, values);
  } }, "orchestrator_messages", args)).toEqual(result);
  expect(calls).toEqual([{ name: "orchestrator_messages", values: { project: null, before: null, limit: 12, refresh: null } }]);
  expect(args).toEqual({ project: null, before: null, limit: 12, refresh: null, since: null });
  const since = "2026-10-23T00:00:00Z";
  expect(reads.normalize("fixture", "orchestrator_actions", { since, extra: null })).toEqual({ project: "fixture", since, limit: 15 });
  for (const invalid of [{ since }, { since: false }, { since: 0 }, { since: "" }, { since: {} }, { since: [] }, { since: undefined },
    { since: null, limit: 13 }, { since: null, message: 42 }, { since: null, arbitrary: "foreign" }, { since: null, toString: "foreign" }]) {
    expect(() => reads.normalize("fixture", "orchestrator_messages", invalid)).toThrow("INVALID_TOOL_ARGUMENTS");
    await expect(runCompanionTool(context, "orchestrator_messages", invalid)).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  }
  await expect(runCompanionTool(context, "get_task", { since: null })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  expect(() => reads.normalize("fixture", "get_task", { taskId: null, since: null })).toThrow("INVALID_TOOL_ARGUMENTS");
  await expect(runCompanionTool(context, "view_prototype_frame", { variants: null, since: null })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  await expect(runCompanionTool(context, "orchestrator_messages", { ...args, project: "foreign" })).rejects.toThrow("PROJECT_REFUSED");
});

test("the delegation tool sends at once; the model's own flag asks first, and the spoken answer resolves it through the second tool", async () => {
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
  const sent: string[] = [];
  const admission = new CompanionAdmission(new CompanionStorage(), { recipient: () => ({ project: "fixture", conversationId: "conversation_seat", seatEpoch: 1, engine: "claude" }), reports: () => [],
    send: async ({ text }) => { sent.push(text.split("\n")[0]!); return { status: "delivered", operationId: `operation-${sent.length}` }; } });
  const session = admission.create({ project: "fixture", locale: "en", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] });
  const call = (callId: string, name: string, args: Record<string, unknown>, confirmationProposalId?: string) =>
    runCompanionTool({ project: "fixture", sessionId: session.id, callId, delegationId: "delegation-turn", confirmationProposalId, admission, reads, endConversation: () => undefined }, name, args);
  // The default, with the flag null or left out: delivered before the tool answers, and a replayed call adds nothing.
  expect(await call("c1", "request_orchestrator_delegation", { instruction: "Review the plan", confirmation_reason: null })).toMatchObject({ status: "sent", delivery: "delivered" });
  expect(await call("c1", "request_orchestrator_delegation", { instruction: "Review the plan", confirmation_reason: null })).toMatchObject({ status: "sent" });
  expect(await call("c2", "request_orchestrator_delegation", { instruction: "Rerun the checks" })).toMatchObject({ status: "sent" });
  expect(await call("c3", "request_orchestrator_delegation", { instruction: "Merge the lane", confirmation_reason: "   " })).toMatchObject({ status: "sent" });
  expect(sent).toEqual(["Review the plan", "Rerun the checks", "Merge the lane"]);
  // With nothing waiting, an answer resolves nothing.
  expect(await call("c4", "resolve_orchestrator_confirmation", { decision: "send" })).toMatchObject({ status: "nothing_waiting" });
  // The exception: the model's reason, nothing sent, then the operator's yes.
  expect(await call("c5", "request_orchestrator_delegation", { instruction: "Delete the old presets", confirmation_reason: "Deleting cannot be undone." }))
    .toMatchObject({ status: "awaiting_confirmation", reason: "Deleting cannot be undone." });
  expect(sent.length).toBe(3);
  expect(await call("c6", "resolve_orchestrator_confirmation", { decision: "send" })).toMatchObject({ status: "sent", delivery: "delivered" });
  expect(await call("c7", "resolve_orchestrator_confirmation", { decision: "send" })).toMatchObject({ status: "nothing_waiting" });
  expect(sent).toEqual(["Review the plan", "Rerun the checks", "Merge the lane", "Delete the old presets"]);
  // A no sends nothing and the result says so.
  expect(await call("c8", "request_orchestrator_delegation", { instruction: "Stop every agent", confirmation_reason: "I am not sure this is what you meant." })).toMatchObject({ status: "awaiting_confirmation" });
  const declined = await call("c9", "resolve_orchestrator_confirmation", { decision: "cancel" }) as { status: string; code: string; speech: string };
  expect(declined).toMatchObject({ status: "refused", code: "operator_cancelled" });
  expect(declined.speech).toContain("Nothing was sent");
  expect(sent.length).toBe(4);
  for (const args of [{ decision: "maybe" }, { decision: "" }, {}, { decision: "send", proposalId: "x" }])
    await expect(call("c10", "resolve_orchestrator_confirmation", args)).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  await expect(call("c11", "request_orchestrator_delegation", { instruction: "Review", confirmation_reason: "x".repeat(241) })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
});

test("a delayed spoken answer stays bound to the proposal included in its backend turn", async () => {
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
  const sent: string[] = [];
  const admission = new CompanionAdmission(new CompanionStorage(), { recipient: () => ({ project: "fixture", conversationId: "conversation_seat", seatEpoch: 1, engine: "claude" }), reports: () => [],
    send: async ({ text }) => { sent.push(text.split("\n")[0]!); return { status: "delivered", operationId: `operation-${sent.length}` }; } });
  const session = admission.create({ project: "fixture", locale: "en", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] });
  const a = await admission.delegate(session.id, "call-a", "delegation-a", "Delete the old presets", { confirmation: "A needs confirmation." });
  const b = await admission.delegate(session.id, "call-b", "delegation-b", "Deploy the new release", { confirmation: "B needs confirmation." });
  expect(a.state).toBe("awaiting"); expect(b.state).toBe("awaiting");
  const target = a.state === "awaiting" ? a.proposal.proposalId : "missing";
  const result = await runCompanionTool({ project: "fixture", sessionId: session.id, callId: "answer-a", delegationId: "answer-turn-a",
    confirmationProposalId: target, admission, reads, endConversation: () => undefined }, "resolve_orchestrator_confirmation", { decision: "send" }) as { status: string };
  expect(result.status).toBe("sent");
  expect(sent).toEqual(["Delete the old presets"]);
  expect(admission.outcome(session.id, target)).toMatchObject({ state: "sent", status: "delivered" });
  const noSnapshot = await runCompanionTool({ project: "fixture", sessionId: session.id, callId: "answer-none", delegationId: "answer-turn-none",
    confirmationProposalId: null, admission, reads, endConversation: () => undefined }, "resolve_orchestrator_confirmation", { decision: "send" }) as { status: string };
  expect(noSnapshot.status).toBe("nothing_waiting");
  expect(sent).toEqual(["Delete the old presets"]);
  expect(admission.outcome(session.id, b.state === "awaiting" ? b.proposal.proposalId : "missing")).toMatchObject({ state: "awaiting" });
});

test("the model resolves a pending voice confirmation without a server-side consent phrase list", async () => {
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
  const sent: string[] = [];
  const admission = new CompanionAdmission(new CompanionStorage(), {
    recipient: () => ({ project: "fixture", conversationId: "conversation_seat", seatEpoch: 1, engine: "codex" }), reports: () => [],
    send: async ({ text }) => { sent.push(text.split("\n")[0]!); return { status: "delivered", operationId: `operation-${sent.length}` }; },
  });
  const session = admission.create({ project: "fixture", locale: "en", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] });
  admission.input(session.id, { itemId: "request", text: "Ask the orchestrator to review the plan.", final: true, turn: 1 });
  const request = await runCompanionTool({ project: "fixture", sessionId: session.id, callId: "proposal", delegationId: "request", sourceTurn: 1,
    admission, reads, endConversation: () => undefined }, "request_orchestrator_delegation",
  { instruction: "Review the plan", confirmation_reason: "Two plans exist." }) as { status: string };
  expect(request.status).toBe("awaiting_confirmation");
  const proposal = admission.awaiting(session.id)!;
  const tooEarly = await runCompanionTool({ project: "fixture", sessionId: session.id, callId: "same-turn", delegationId: "request", sourceTurn: 1,
    confirmationProposalId: proposal.proposalId, admission, reads, endConversation: () => undefined }, "resolve_orchestrator_confirmation", { decision: "send" });
  expect(tooEarly).toMatchObject({ status: "refused", code: "not_confirmed" });
  expect(admission.awaiting(session.id)?.proposalId).toBe(proposal.proposalId);
  expect(sent).toEqual([]);
  admission.input(session.id, { itemId: "answer", text: "Я тебе разрешаю", final: true, turn: 2 });
  const context = { project: "fixture", sessionId: session.id, callId: "answer", delegationId: "answer", sourceTurn: 2,
    confirmationProposalId: proposal.proposalId, admission, reads, endConversation: () => undefined };

  expect(await runCompanionTool(context, "resolve_orchestrator_confirmation", { decision: "send" }))
    .toMatchObject({ status: "sent", delivery: "delivered" });
  expect(sent).toEqual(["Review the plan"]);
  await runCompanionTool(context, "resolve_orchestrator_confirmation", { decision: "send" });
  expect(sent).toEqual(["Review the plan"]);

  admission.input(session.id, { itemId: "request-2", text: "Ask the orchestrator to check the release.", final: true, turn: 3 });
  const second = await admission.delegate(session.id, "proposal-2", "request-2", "Check the release", { sourceTurn: 3, confirmation: "Check the target." });
  if (second.state !== "awaiting") throw new Error("expected a pending confirmation");
  const cancel = await runCompanionTool({ ...context, callId: "cancel", sourceTurn: 4, confirmationProposalId: second.proposal.proposalId },
    "resolve_orchestrator_confirmation", { decision: "cancel" });
  expect(cancel).toMatchObject({ status: "refused", code: "operator_cancelled" });
  expect(sent).toEqual(["Review the plan"]);
});

test("asking first is the model's judgment in the schema: an optional reason, and no list of words anywhere in the registry", () => {
  const tool = COMPANION_TOOLS.find(row => row.name === "request_orchestrator_delegation")!;
  expect(tool.parameters.properties.confirmation_reason).toMatchObject({ type: ["string", "null"] });
  expect(tool.parameters.required).toEqual(["project", "instruction", "pending_request", "confirmation_reason", "asked_again"]);
  expect(tool.parameters.properties.pending_request).toMatchObject({ type: ["string", "null"] });
  expect(tool.parameters.properties.asked_again).toMatchObject({ type: ["string", "null"] });
  expect(COMPANION_TOOLS.find(row => row.name === "resolve_orchestrator_confirmation")!.parameters.properties.decision).toMatchObject({ enum: ["send", "cancel"] });
});

test("ending the call needs the operator's own explicit request, in English, Ukrainian and Russian", async () => {
  const { explicitEndRequest, liveEndRefusal } = await import("./liveGate");
  for (const said of ["End the call.", "Okay, hang up.", "Could you end the conversation?", "No more questions. End the call.", "Thanks, that's all for today.", "Goodbye!",
    "Заверши розмову.", "Давай закінчимо розмову.", "Завершуй.", "Дякую, бувай.", "Завершить.", "Закончим.", "Давай закончим разговор."])
    expect([said, explicitEndRequest(said)]).toEqual([said, { admit: true }]);
  for (const [said, reason] of [["What is on the board?", "not_requested"], ["Finish the task.", "not_requested"], ["Close the pipeline when it passes.", "not_requested"],
    ["What happens when I end the call?", "conditional"], ["Do I just say “end the call”?", "quoted"], ["If the build is green, end the call.", "conditional"],
    ["End the call when the review is done.", "conditional"], ["Don't hang up.", "negated"], ["Is it time to end the call?", "question"], ["End the call. Actually, wait.", "retracted"], ["End the call. Or is the review still running?", "question"],
    ["Що зараз на дошці?", "not_requested"], ["Заверши завдання.", "not_requested"], ["Закінчи перевірку плану.", "not_requested"], ["Не завершуй розмову.", "negated"],
    ["Якщо все готово, заверши розмову.", "conditional"], ["Чи треба завершити розмову?", "conditional"], ["Він сказав «заверши розмову».", "quoted"],
    ["Закончи задачу.", "not_requested"], ["Если всё готово, закончим разговор.", "conditional"], ["Не заканчивай разговор.", "negated"]] as const)
    expect([said, explicitEndRequest(said)]).toEqual([said, { admit: false, reason }]);
  const turn = (text: string, at: number, final = true) => ({ itemId: `item-${at}`, text, final, turn: at });
  expect(liveEndRefusal([], undefined)).toBeNull(); // nothing on record: the model's reading stands
  expect(liveEndRefusal([turn("End the call.", 1)], 1)).toBeNull();
  expect(liveEndRefusal([turn("End the", 1, false)], 1)).toBe("not_requested");
  expect(liveEndRefusal([turn("End the call.", 1), turn("Thanks.", 2)], 2)).toBeNull(); // a backchannel split the turn
  expect(liveEndRefusal([turn("End the call.", 1), turn("What is on the board?", 2)], 2)).toBe("not_requested");
  expect(liveEndRefusal([turn("End the call.", 1), turn("No, wait, stay.", 2)], 1)).toBe("retracted");
});


test("every delegation refusal code has a concrete sentence", async () => {
  const { DELEGATION_REASONS } = await import("./delegationOutcome");
  for (const reason of Object.values(DELEGATION_REASONS)) {
    expect(reason.length).toBeGreaterThan(15);
    expect(reason).not.toContain("This request was refused");
  }
});


test("read filters reject widened schemas and malformed boolean, integer and status values", async () => {
  const storage = new CompanionStorage();
  const admission = new CompanionAdmission(storage,{recipient:()=>null,reports:()=>[],send:async()=>{throw new Error("unexpected send");}});
  const session = admission.create({project:"fixture",locale:"en",authority:"live-model"});
  const reads = fixtureBoardReads({tasks:()=>[],pipelines:()=>[],activity:async()=>[],messages:async()=>[]});
  const context = {project:"fixture",sessionId:session.id,callId:"read",delegationId:"read",admission,reads,endConversation:()=>undefined};
  for(const args of [{openOnly:"true"},{limit:11},{limit:1.5},{statuses:["running"]},{ids:Array(21).fill("task-a")},{query:"x".repeat(121)},{full:true}])
    await expect(runCompanionTool(context,"list_tasks",args)).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  expect(await runCompanionTool(context,"list_tasks",{openOnly:true,statuses:["inbox"],limit:10,query:null,ids:null,cursor:null,project:null})).toMatchObject({total:0});
  admission.retire(session.id);
});

test("before a send, each backend turn sees once what already waits for a report; it names a rewording and nothing is sent, splits a new question out of a mixed turn, and resends only on an explicit ask", async () => {
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
  const sent: string[] = [];
  const reports: import("@/lib/bridge/types").BridgeReportV1[] = [];
  const admission = new CompanionAdmission(new CompanionStorage(), { recipient: () => ({ project: "fixture", conversationId: "conversation_seat", seatEpoch: 1, engine: "codex" }), reports: () => reports,
    send: async ({ text, delivery }) => { sent.push(`${text.split("\n")[0]!}|${delivery.clientMessageId}`); return { status: "delivered", operationId: `operation-${sent.length}` }; } });
  const session = admission.create({ project: "fixture", locale: "uk", authority: "live-model" });
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] });
  const call = (callId: string, turnId: string, args: Record<string, unknown>, name = "request_orchestrator_delegation", sourceTurn?: number) =>
    runCompanionTool({ project: "fixture", sessionId: session.id, callId, delegationId: turnId, sourceTurn, admission, reads, endConversation: () => undefined }, name, args);
  expect(await call("c1", "turn-1", { instruction: "Що з ревʼю голосу?", pending_request: null }, undefined, 1)).toMatchObject({ status: "sent" });
  // A later turn mixes a rewording with a new question: the first send is shown before anything else is sent.
  expect(await call("c2", "turn-2", { instruction: "Що там з ревʼю голосу і з деплоєм?", pending_request: null }, undefined, 2))
    .toMatchObject({ status: "check_waiting", waiting: [{ request: "r1", ask: "Що з ревʼю голосу?", progressReports: 0 }] });
  const waiting = await call("c3", "turn-2", { instruction: "Що там з ревʼю голосу?", pending_request: "r1" }, undefined, 2) as { status: string; speech: string };
  expect(waiting).toMatchObject({ status: "awaiting_report", request: "r1" });
  expect(waiting.speech).toContain("on its way");
  expect(waiting.speech).toContain("send only that new part as its own task");
  // Shown once per turn: the new part of the same turn goes through, once.
  expect(await call("c4", "turn-2", { instruction: "Як там деплой?", pending_request: null }, undefined, 2)).toMatchObject({ status: "sent" });
  expect(await call("c4", "turn-2", { instruction: "Як там деплой?", pending_request: null }, undefined, 2)).toMatchObject({ status: "sent" });
  // The same words as a waiting request, unmarked, need no check and send nothing.
  expect(await call("c5", "turn-3", { instruction: "Що з ревʼю голосу?", pending_request: null }, undefined, 3)).toMatchObject({ status: "awaiting_report", request: "r1" });
  // The operator explicitly asks to send it once more: it goes again, once in that turn, under its own key.
  expect(await call("c6", "turn-4", { instruction: "Надішли ще раз питання про ревʼю голосу", pending_request: "r1", asked_again: "Просить надіслати ще раз." }, undefined, 4)).toMatchObject({ status: "sent" });
  expect(await call("c7", "turn-4", { instruction: "Ще раз про ревʼю голосу", pending_request: "r1", asked_again: "Просить надіслати ще раз." }, undefined, 4)).toMatchObject({ status: "sent" });
  // An overlong bundle is recomposed, never sliced or sent.
  const bundle = await call("c8", "turn-5", { instruction: "ї".repeat(VOICE_ASK_MAX_CHARS + 1), pending_request: null }, undefined, 5) as { status: string; speech: string };
  expect(bundle).toMatchObject({ status: "too_long" });
  expect(bundle.speech).toContain(String(VOICE_ASK_MAX_CHARS));
  expect(sent.map(row => row.split("|")[0])).toEqual(["Що з ревʼю голосу?", "Як там деплой?", "Надішли ще раз питання про ревʼю голосу"]);
  expect(new Set(sent.map(row => row.split("|")[1])).size).toBe(3);
  // The answer arrives; the read returns it whole with its request, and naming that request sends nothing.
  reports.push({ id: "answer-1", seq: 1, project: "fixture", at: "2026-10-11T12:00:00Z", class: "completed", body: "Ревʼю пройшло обидва раунди.",
    correlatesDirective: sent[0]!.split("|")[1], origin: { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" } });
  admission.pollReports(session.id);
  expect(await call("c9", "turn-6", {}, "orchestrator_reports")).toMatchObject({ requests: [
    { request: "r1", state: "answered", answer: { status: "result", text: "Ревʼю пройшло обидва раунди." } },
    { request: "r2", state: "waiting_for_report" }, { request: "r3", state: "waiting_for_report" }], reports: [], more: 0 });
  expect(await call("c10", "turn-6", { instruction: "То що з ревʼю?", pending_request: "r1" }, undefined, 6))
    .toMatchObject({ status: "answered", request: "r1", report: { text: "Ревʼю пройшло обидва раунди." } });
  expect(sent).toHaveLength(3);
});


test("orchestrator reads expose bounded continuation and every mutating tool has an action policy", async () => {
  const { MUTATING_MCP_TOOL_NAMES } = await import("@/lib/mcp/server");
  const { ACTION_LINES, NOT_SEAT_ACTIONS } = await import("./seatTranscript");
  for (const name of MUTATING_MCP_TOOL_NAMES) expect(name in ACTION_LINES || NOT_SEAT_ACTIONS.has(name), name).toBe(true);
  for (const name of ["orchestrator_messages", "orchestrator_actions", "show_orchestrator_message", "list_projects"]) {
    const tool = COMPANION_TOOLS.find(tool => tool.name === name)!;
    expect(tool.strict).toBe(true);
    expect(tool.parameters.additionalProperties).toBe(false);
    expect(tool.parameters.required).toEqual(Object.keys(tool.parameters.properties));
  }
  const properties = COMPANION_TOOLS.find(tool => tool.name === "orchestrator_messages")!.parameters.properties;
  expect(Object.keys(properties).sort()).toEqual(["project", "message", "offset", "at", "before", "limit", "refresh"].sort());
  for (const name of ["seat_tick_settings", "account_project_binding", "role_presets", "auto_updates", "curate_rules"]) {
    expect(ACTION_LINES[name]({}, () => "")).toBeNull();
  }
  expect(ACTION_LINES.account_project_binding({action:"list"}, () => "")).toBeNull();
  expect(ACTION_LINES.curate_rules({action:"read"}, () => "")).toBeNull();
  expect(ACTION_LINES.pipeline_action({action:"preview-legacy-review"}, () => "")).toBeNull();
});

test("workspace, recorded-check, voice-tool and cloud actions distinguish changes from reads", async () => {
  const { ACTION_LINES } = await import("./seatTranscript");
  const title = () => "";
  for (const [name, input, line] of [
    ["grant_agent_browser_access", {}, "Granted browser checks access to the project's workspace"],
    ["recorded_check", { action: "handoff" }, "Handed off a recorded check"],
    ["recorded_check", { action: "acknowledge" }, "Acknowledged recorded check evidence"],
    ["voice_tools", { action: "propose" }, "Proposed a voice tool server"],
    ["codex_cloud_environment", { action: "set" }, "Changed the project's Codex cloud environment"],
    ["github_app_connect", {}, "Asked to connect a GitHub repository"],
  ] as const) expect(ACTION_LINES[name](input, title)).toBe(line);
  for (const [name, action] of [["recorded_check", "read"], ["voice_tools", "list"], ["voice_tools", "status"], ["codex_cloud_environment", "read"]]) {
    expect(ACTION_LINES[name]({ action }, title)).toBeNull();
  }
});

test("both voice schemas carry the directory cursor and the registry binds it to the call", async () => {
  const { codexVoiceThread } = await import("./codexProvider");
  const { backendRequest } = await import("./sessionConfig");
  const api = backendRequest([]).tools.find(tool => tool.name === "list_projects")!;
  const codex = codexVoiceThread(root).dynamicTools.find(tool => tool.name === "list_projects")!;
  if (!("inputSchema" in codex)) throw Error("missing dynamic function");
  for (const schema of [api.parameters, codex.inputSchema]) {
    expect(schema).toMatchObject({ additionalProperties: false, properties: { cursor: { type: ["string", "null"] } } });
    expect(schema.required).toContain("cursor");
  }
  const now = () => 1792713600000;
  const admission = new CompanionAdmission(new CompanionStorage(now), { recipient: () => null, reports: () => [], send: async () => { throw Error(); } }, now);
  const reads = fixtureBoardReads({ tasks: () => Array.from({ length: 60 }, (_, i) => ({ id: "card-" + i, project: "board-" + i, text: "Task", status: "inbox" })),
    pipelines: () => [], activity: async () => [], messages: async () => [] });
  const start = () => admission.create({ project: "home", locale: "en", authority: "live-model" }).id;
  const call = (sessionId: string, cursor: unknown) => runCompanionTool({ sessionId, project: "home", admission, reads, callId: "directory", delegationId: "question",
    endConversation() {} }, "list_projects", { all: true, cursor });
  const id = start();
  const first = await call(id, null) as { next_cursor: string };
  expect(first.next_cursor).toBeString();
  const child = Bun.spawn([process.execPath, "-e", `
    const { CompanionBoardReads } = await import("./src/lib/voiceCompanion/boardReads");
    const reads = new CompanionBoardReads({ projects: () => [] });
    try { await reads.prepare("home", "list_projects", { all: true, cursor: process.env.PAGE }, "home", process.env.CALL).run(); }
    catch (error) { console.log(error.message); }
  `], { env: { ...process.env, PAGE: first.next_cursor, CALL: id }, stdout: "pipe" });
  expect(await child.exited).toBe(0);
  expect((await new Response(child.stdout).text()).trim()).toBe("INVALID_CURSOR");
  await expect(call(start(), first.next_cursor)).rejects.toThrow("INVALID_CURSOR");
  await expect(call(id, 1)).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  expect(await call(id, first.next_cursor)).toMatchObject({ rows: expect.any(Array) });
});

test("registry refuses foreign worker reads after a view switch even with an injected ledger", async () => {
  const now = () => 1792713600000;
  const admission = new CompanionAdmission(new CompanionStorage(now), { recipient: () => null, reports: () => [], send: async () => { throw Error(); } }, now);
  const sessionId = admission.create({ project: "home", locale: "en", authority: "live-model" }).id;
  admission.setProject(sessionId, "away");
  const reads = fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] });
  let hits = 0;
  const context = { sessionId, project: "away", admission, reads, callId: "worker", delegationId: "question", endConversation() {} };
  for (const [name, args] of [["agent_activity", {}], ["search_transcripts", { query: "board" }], ["conversation_messages", { conversationId: "worker" }]] as const) {
    await expect(runCompanionTool(context, name, args)).rejects.toThrow("ORCHESTRATOR_ONLY");
    await expect(runCompanionTool({ ...context, read: async () => { hits++; return {}; } }, name, args)).rejects.toThrow("ORCHESTRATOR_ONLY");
  }
  expect(hits).toBe(0);
});
