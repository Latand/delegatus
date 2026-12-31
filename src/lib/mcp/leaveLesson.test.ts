import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { stateLockDeferral } from "@/lib/state/lockWait";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { confirmMemoryDelivery, type MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";

/* leave_lesson and the lesson request on stage_report, through the MCP service
   with the server's own attribution stubbed; the state directory is private. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-leave-lesson-"));
afterAll(() => fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true }));

const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
/* stage_report asks for a pipelines tick; this suite's own controller answers it, so nothing reaches a running Viewer. */
afterAll(registerPipelineTick(async () => {}));
const { viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, mcpToolResponse, MCP_TOOL_NAMES, MemoryMcpReceiptStore, MUTATING_MCP_TOOL_NAMES, TOOL_INPUT_SCHEMAS } = await import("./server");
const { learnedRulesBlock, lessonRequest, stageLessons, projectView } = await import("@/lib/memory/roleStore");
const { parseLessons } = await import("@/lib/memory/roleStage");
const { lessonRequestLines } = await import("@/lib/memory/roleRender");
const { memoryProblemSignals } = await import("@/lib/memory/roleProblems");
const { ADMITTED_LESSONS, REFUSED_LESSONS } = await import("@/lib/memory/lessonCases.fixture");
type Pipeline = import("@/lib/pipelines/types").Pipeline;
type McpToolResult = import("./server").McpToolResult;

const PROJECT = "lesson-mcp";
const RULE = "When a change adds a branch for empty input, write the test for that branch in the same commit.";

test("a lesson answer is exactly one of none, rewrite or one lesson", () => {
  const lesson = { scope: "role" as const, rule: RULE, why: "Review failed on an untested empty input path." };
  expect(parseLessons({ lesson }, "builder").lessons).toEqual([lesson]);
  expect(parseLessons({ none: "Existing guidance covers this stage." }, "builder").none).toBeTruthy();
  expect(parseLessons({ rewrite: { id: "r_example", rule: RULE, why: lesson.why } }, "builder").rewrite?.id).toBe("r_example");
  for (const args of [{}, { none: "Covered", lesson }, { lesson, rewrite: { id: "r_example", ...lesson } }, { lessons: [lesson] }]) {
    expect(() => parseLessons(args, "builder")).toThrow(/exactly one/i);
  }
});

test("task identifiers are refused without consuming the request, and a second accepted answer is refused", async () => {
  fixture += 1;
  await call("conversation_fix", "stage_report", { verdict: "pass" });
  const spans = ["#42", "PR 42", "pull request 42", "issue 42", "pull/42", "issues/42", "a1b2c3d", "r_ab12", "conversation_trial", ["12345678", "1234", "1234", "1234", "123456789012"].join("-")];
  for (const span of spans) {
    const response = await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: `Check the durable acknowledgement after ${span} before replaying the operation.`, why: "A previous receipt belonged to an earlier owner." } });
    expect(response).toMatchObject({ ok: false, details: { code: "LESSON_ABOUT_ONE_TASK" } });
  }
  expect(learnedRulesBlock(PROJECT, "builder")).not.toContain("Check the durable acknowledgement after");
  expect(await call("conversation_fix", "leave_lesson", { none: "The existing guidance covers the stage." })).toMatchObject({ ok: true });
  expect(await call("conversation_fix", "leave_lesson", { none: "No new guidance." })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
});

function pipeline(): Pipeline {
  const attempt = (n: number, conversationId: string, extra: object = {}) => ({
    n, state: "running", conversationId, effectiveRole: { roleId: null }, verdict: null, ...extra,
  });
  return {
    id: `p-lesson-${fixture}`, project: PROJECT, taskIds: [`task-${fixture}`],
    stages: [
      { id: "review", kind: "run", prompt: "Review", next: null, onFail: { to: "fix", maxRounds: 1 }, effectiveRole: { roleId: "reviewer" } },
      { id: "fix", kind: "run", prompt: "Fix", next: null, effectiveRole: { roleId: "builder" } },
    ],
    runs: [
      { stageId: "review", attempts: [attempt(1, "conversation_review", { state: "failed", effectiveRole: { roleId: "reviewer" }, verdict: { status: "fail", findings: ["P1 — empty input throws"], rankedFindings: [{ severity: "P1", text: "empty input throws" }] } })] },
      { stageId: "fix", attempts: [attempt(1, "conversation_fix", { effectiveRole: { roleId: "builder" }, activatedBy: { stageId: "review", attempt: 1, edge: "fail" } })] },
    ],
  } as unknown as Pipeline;
}

function serviceAs(conversationId: string, replaced = false, record = pipeline(), role: string | null = null) {
  let reportCalls = 0;
  const bindings = viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind: conversationId === "conversation_seat" ? "manager" : "agent", conversationId, role }),
    callerProject: () => PROJECT,
    authorizedSeats: () => [{ project: PROJECT, conversationId: "conversation_seat" }],
    reportStageCompletion: async () => {
      reportCalls++;
      const stageId = conversationId === "conversation_fix" ? "fix" : "review";
      const report = {
        seq: 1, at: "2026-10-07T12:00:00.000Z", actor: { kind: "agent", role: null, conversationId },
        verdict: { status: "pass", findings: [] }, summary: "done", calls: reportCalls,
        provenance: { state: "pending", head: null, branch: "b", uncommitted: null, pullRequest: null, pullRequestState: "pending", outputs: [] },
      };
      const attempt = record.runs.find(row => row.stageId === stageId)?.attempts[0];
      if (attempt) attempt.report = report as typeof attempt.report;
      return { pipelineId: record.id, stageId, attempt: 1, replaced, report };
    },
    readPipelineRecord: () => record,
    getPipelines: () => ({ pipelines: [record] }),
  } as never);
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  return { reports: () => reportCalls, callTool: (...args: Parameters<typeof service.callTool>) => service.callTool(...args) as Promise<McpToolResult & Record<string, unknown>> };
}

let fixture = 0;
beforeEach(() => { fixture += 1; });
let request = 0;
const call = (conversationId: string, tool: "stage_report" | "leave_lesson", args: Record<string, unknown>, replaced = false) =>
  serviceAs(conversationId, replaced).callTool(tool, { clientRequestId: `lesson-${request += 1}`, ...args }) as Promise<McpToolResult & Record<string, unknown>>;

test("leave_lesson is a registered, mutating tool with a bounded schema", () => {
  expect(MCP_TOOL_NAMES).toContain("leave_lesson");
  expect(MUTATING_MCP_TOOL_NAMES.has("leave_lesson")).toBe(true);
  expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", lesson: { scope: "role", rule: RULE, why: "w" } }).success).toBe(true);
  expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", lesson: { scope: "team", rule: RULE, why: "w" } }).success).toBe(false);
  const quote = "Keep that mode for the diagnostic role only.";
  expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", rewrite: { id: "r_example", rule: RULE, why: "w" }, operatorQuote: quote }).success).toBe(true);
  expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", lesson: { scope: "role", rule: RULE, why: "w" }, operatorQuote: quote }).success).toBe(false);
  expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", rewrite: { id: "r_example", rule: RULE, why: "w" }, operatorQuote: "x".repeat(1001) }).success).toBe(false);
  const accepts = (args: object) => TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "x", ...args }).success;
  const lesson = { scope: "role", rule: RULE, why: "w" }, replace = { id: "r_new", replaces: "r_old" };
  for (const args of [{ replace }, { replace, correction: true }, { replace, operatorQuote: quote }, { lesson: { ...lesson, replaces: "r_old" }, operatorQuote: quote }, { lesson: { ...lesson, until: "2026-12-31T00:00:00Z" } }]) expect(accepts(args)).toBe(true);
  for (const args of [{ replace, lesson }, { replace, none: "Nothing new." }, { replace, applied: ["r_old"] , correction: true }, { replace: { id: "r_new" } }, { lesson: { ...lesson, until: "tomorrow" } }]) expect(accepts(args)).toBe(false);
});

test("a former project seat receives no new lesson receipt after the designation moves", async () => {
  const seat = "conversation_original_manager";
  let current = seat;
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind: "manager", conversationId: seat, role: "orchestrator" }),
    callerProject: () => PROJECT,
    authorizedSeats: () => [{ project: PROJECT, conversationId: current }],
  } as never), new MemoryMcpReceiptStore());
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const lesson = { scope: "project", rule: "Review the task summary before closing a new change.", why: "The prior summary omitted the final revision." };
  expect(await service.callTool("leave_lesson", { clientRequestId: "current-designation", lesson })).toMatchObject({ ok: true });
  const before = roleMemoryCollection()!.revision();
  current = "conversation_next_manager";
  expect(await service.callTool("leave_lesson", { clientRequestId: "former-designation", lesson: { ...lesson, rule: "Check the receipt before storing the task summary." } }))
    .toMatchObject({ ok: false, details: { code: "LESSON_NOT_A_SEAT" } });
  expect(roleMemoryCollection()!.revision()).toBe(before);
});

test("closed actions leave the stage free to answer the request and do not apply a seat edit", async () => {
  await call("conversation_fix", "stage_report", { verdict: "pass" });
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const snapshot = roleMemoryCollection()!.snapshot();
  const id = "r_0000000000000001", replaces = "r_0000000000000002";
  const edit = { rule: RULE, why: "The operator asked for this in chat." };
  for (const actor of ["conversation_fix", "conversation_seat"]) {
    for (const args of [
      { rewrite: { id, ...edit }, operatorQuote: "Keep that mode for the diagnostic role only." },
      { replace: { id, replaces } }, { lesson: { scope: "project", replaces, ...edit } },
    ]) {
      expect(await call(actor, "leave_lesson", args)).toMatchObject({ ok: false, details: { code: "RULE_ACTION_PAUSED" } });
      expect(roleMemoryCollection()!.snapshot()).toEqual(snapshot);
    }
    expect(await call(actor, "leave_lesson", { lesson: { scope: "project", ...edit, until: "2027-12-31T00:00:00Z" } }))
      .toMatchObject({ ok: false, details: { code: "TEMPORARY_RULES_PAUSED" } });
    expect(roleMemoryCollection()!.snapshot()).toEqual(snapshot);
  }
  expect(await call("conversation_fix", "leave_lesson", { none: "No new lesson." })).toMatchObject({ ok: true });
});

test("a stage reports applied and misled from a legacy delivery for its own attempt", async () => {
  const { learnedRulesForLaunchProfile } = await import("@/lib/memory/roleLaunch");
  const { roleMemoryCollection, lessonRequest } = await import("@/lib/memory/roleStore");
  const record = pipeline();
  const ids = ["r_00000000000000a1", "r_00000000000000a2"];
  const scope = `role:${PROJECT}:builder`;
  roleMemoryCollection(true)!.boundedPatch(5, tx => {
    for (const id of ids) tx.put({ kind: "rule", id, scope, rule: `Check durable ownership before replaying persisted receipts for ${id.at(-1)}.`, why: "An earlier replay accepted a receipt from another owner.", state: "active", hints: [], source: { project: PROJECT, pipelineId: "seed", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "seed" }, createdAt: "2026-10-22T00:00:00.000Z", changedAt: "2026-10-22T00:00:00.000Z" });
    tx.put({ kind: "scope", scope, revision: 1, active: ids, history: [] });
  });
  let receipt: MemoryDeliveryReceipt | undefined;
  const block = await learnedRulesForLaunchProfile({ learnedRules: { project: PROJECT, roleId: "builder" } }, { engine: "codex", conversationId: "conversation_fix", cwd: process.env.LLV_STATE_DIR!, nativeMemoryEnabled: false, attempt: { pipelineId: record.id, stageId: "fix", attempt: 1 } }, value => { receipt = value; });
  for (const id of ids) expect(block).toContain(id);
  const ledger = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"));
  try {
    expect(ledger.query("UPDATE deliveries SET body=json_remove(body,'$.confirmed','$.receiptToken') WHERE sequence=?")
      .run(receipt!.sequence).changes).toBe(1);
  } finally { ledger.close(); }
  const api = serviceAs("conversation_fix", false, record);
  await api.callTool("stage_report", { clientRequestId: "usage-report", verdict: "pass" });
  const none = "The existing guidance covers this task.";
  roleMemoryCollection()!.boundedPatch(4, tx => {
    const current = tx.get(`r:${ids[0]}`);
    if (current?.kind !== "rule") throw Error("missing usage fixture");
    tx.put({ ...current, id: "r_00000000000000ff" });
    tx.put({ kind: "scope", scope, revision: 2, active: [...ids, "r_00000000000000ff"], history: [] });
  });
  const laterBlock = await learnedRulesForLaunchProfile({ learnedRules: { project: PROJECT, roleId: "builder" } }, { engine: "codex", conversationId: "conversation_fix", cwd: process.env.LLV_STATE_DIR!, nativeMemoryEnabled: false, attempt: { pipelineId: record.id, stageId: "fix", attempt: 2 } }, value => { receipt = value; });
  expect(laterBlock).toContain("r_00000000000000ff");
  await confirmMemoryDelivery(receipt);
  for (const [index, invalid] of [
    { applied: ids[0] }, { applied: [ids[0], ids[0]] }, { misled: Array(6).fill(ids[1]) }, { applied: [0] },
  ].entries()) expect(await api.callTool("leave_lesson", { clientRequestId: `usage-invalid-${index}`, none, ...invalid })).toMatchObject({ ok: false });
  expect(await api.callTool("leave_lesson", { clientRequestId: "usage-foreign", none, applied: ["r_00000000000000ff"] })).toMatchObject({ ok: false, details: { code: "RULE_NOT_DELIVERED" } });
  expect(await api.callTool("leave_lesson", { clientRequestId: "usage-overlap", none, applied: [ids[0]], misled: [ids[0]] })).toMatchObject({ ok: false });
  expect(await api.callTool("leave_lesson", { clientRequestId: "usage-ok", none, applied: [ids[0]], misled: [ids[1]] })).toMatchObject({ ok: true });
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ applied: [ids[0]], misled: [ids[1]], none });
  expect(await api.callTool("leave_lesson", { clientRequestId: "usage-again", none, applied: [ids[0]] })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
});

test.each(["lesson", "rewrite", "problem"] as const)("a %s answer preserves optional delivered-rule measurements", async kind => {
  const { learnedRulesForLaunchProfile } = await import("@/lib/memory/roleLaunch");
  const { leaveLessons, recordLessonRequest, lessonRequest } = await import("@/lib/memory/roleStore");
  const source = { project: PROJECT, pipelineId: `usage-seed-${fixture}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "usage-seed" };
  recordLessonRequest({ ...source, at: "2026-10-22T00:00:00.000Z" });
  const added = leaveLessons({ source, request: source, lessons: [{ scope: "role", rule: "Verify all persisted owner fields before replaying an acknowledgement.", why: "An earlier replay accepted the wrong owner." }], none: null }).left[0];
  const id = added.mergedInto ?? added.id;
  const record = pipeline();
  let receipt: MemoryDeliveryReceipt | undefined;
  await learnedRulesForLaunchProfile({ learnedRules: { project: PROJECT, roleId: "builder" } }, { engine: "codex", conversationId: "conversation_fix", cwd: process.env.LLV_STATE_DIR!, nativeMemoryEnabled: false, attempt: { pipelineId: record.id, stageId: "fix", attempt: 1 } }, value => { receipt = value; });
  await confirmMemoryDelivery(receipt);
  const api = serviceAs("conversation_fix", false, record);
  await api.callTool("stage_report", { clientRequestId: "usage-kind-report", verdict: "pass" });
  const answer = kind === "problem" ? { problem: { statement: "A retained operation is missing its ownership record.", evidence: "The isolated fixture reproduced the missing owner." } }
    : kind === "rewrite" ? { rewrite: { id, rule: "Check the durable owner and operation identity before replaying a persisted acknowledgement.", why: "The earlier rule omitted the operation identity." } }
    : { lesson: { scope: "role", rule: "Inspect every consumer of a shared contract before changing its defaults.", why: "An earlier default differed between two consumers." } };
  expect(await api.callTool("leave_lesson", { clientRequestId: "usage-kind-answer", ...answer, applied: [id], misled: [] })).toMatchObject({ ok: true });
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ applied: [id], misled: [] });
});

test("a paused exception leaves the same attempt free to answer with an ordinary lesson", async () => {
  const api = serviceAs("conversation_fix");
  expect(await api.callTool("stage_report", { clientRequestId: "held-report", verdict: "pass" })).toMatchObject({ ok: true });
  const lesson = { scope: "role", rule: "Inspect the independent result before claiming the operation succeeded.",
    why: "A previous report assumed the action finished before inspecting the receipt." };
  const rejected = await api.callTool("leave_lesson", { clientRequestId: "held-temporary",
    lesson: { ...lesson, until: "2099-01-01T00:00:00.000Z" } });
  expect(rejected).toMatchObject({ ok: false, details: { code: "TEMPORARY_RULES_PAUSED" } });
  expect(JSON.stringify(rejected)).toContain("Temporary rules are paused");
  expect(await api.callTool("leave_lesson", { clientRequestId: "held-ordinary", lesson })).toMatchObject({ ok: true });
});

/** The report can commit immediately before another SQLite writer takes the
 * lease. The memory follow-up must never dispatch that report twice. */
async function heldMemoryWriter<T>(hold: "until-refused" | "through-deadline", run: () => Promise<T>): Promise<T> {
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const memory = roleMemoryCollection(true)!;
  const patch = memory.boundedPatch.bind(memory);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  let released = false, refusals = 0, admitted = 0;
  const release = () => { if (!released) { db.exec("ROLLBACK"); released = true; } };
  const instrument: typeof patch = (limit, operation, lease, companion) => {
    try {
      return patch(limit, tx => { admitted++; return operation(tx); }, lease, companion);
    } catch (error) {
      if (stateLockDeferral(error)) {
        refusals++;
        // Release the separate writer only after the real store refused
        // admission. Slow MCP preparation cannot turn this into a clean run.
        if (hold === "until-refused") release();
      }
      throw error;
    }
  };
  const observer = spyOn(memory, "boundedPatch").mockImplementation(instrument);
  try {
    const result = await run();
    expect(refusals).toBeGreaterThan(0);
    expect(admitted).toBe(hold === "through-deadline" ? 0 : 1);
    expect(observer.mock.calls.length).toBeGreaterThan(1);
    return result;
  } finally { observer.mockRestore(); release(); db.close(); }
}

test("a transient memory writer cannot drop the request from an accepted report or duplicate the verdict", async () => {
  const record = pipeline();
  const api = serviceAs("conversation_fix", false, record);
  const report = { clientRequestId: "transient-report", verdict: "pass" };
  const accepted = await heldMemoryWriter("until-refused", () => api.callTool("stage_report", report));
  expect(accepted.ok).toBe(true);
  expectShortLessonReceipt(accepted);
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ conversationId: "conversation_fix", none: null, ruleIds: [] });
  expect(await api.callTool("stage_report", report)).toEqual({ ...accepted, replayed: true });
  expect(api.reports()).toBe(1);
});

test("a transient memory writer during leave_lesson keeps one answer and one receipt", async () => {
  const record = pipeline();
  const api = serviceAs("conversation_fix", false, record);
  await api.callTool("stage_report", { clientRequestId: "answer-ready", verdict: "pass" });
  const answer = { clientRequestId: "busy-answer", none: "No new practice was needed." };
  const first = await heldMemoryWriter("until-refused", () => api.callTool("leave_lesson", answer));
  expect(first).toMatchObject({ ok: true, none: answer.none });
  expect(lessonRequest(record.id, "fix", 1)?.none).toBe(answer.none);
  expect(await api.callTool("leave_lesson", answer)).toEqual({ ...first, replayed: true });
  expect(api.reports()).toBe(1);
});

test.each(["spawning", "running"] as const)("a lasting memory refusal is visible and the reported attempt can recover with its own answer while %s", async state => {
  const record = pipeline();
  record.runs[1].attempts[0].state = state;
  const api = serviceAs("conversation_fix", false, record);
  const accepted = await heldMemoryWriter("through-deadline", () => api.callTool("stage_report", {
    clientRequestId: "persistent-report", verdict: "pass",
  }));
  expect(accepted).toMatchObject({ ok: true, lessonRequestStatus: "unavailable" });
  expect(JSON.stringify(accepted).slice(0, 200)).toContain("leave_lesson");
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ pendingInsert: true, ruleIds: [], none: null });
  const saved = await api.callTool("leave_lesson", { clientRequestId: "after-busy",
    lesson: { scope: "role", rule: "Verify the original durable request after a storage delay.", why: "A held writer delayed the request." } });
  expect(saved).toMatchObject({ ok: true, pipelineId: record.id, stageId: "fix", attempt: 1 });
  const row = lessonRequest(record.id, "fix", 1)!;
  expect(row.ruleIds).toHaveLength(1);
  expect(row.ruleIds[0]).toBe((saved.left as {id: string}[])[0].id);
  expect(row.conversationId).toBe("conversation_fix");
  expect(await api.callTool("leave_lesson", { clientRequestId: "repeat-after-busy", none: "Do not duplicate." }))
    .toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
  expect(api.reports()).toBe(1);
});

test.each(["unanswered", "answered"])("a live report with no request wins over a settled request (%s)", async previous => {
  const record = pipeline();
  const prior = record.runs[1].attempts[0], conversationId = "conversation_fix";
  const { recordLessonRequest, leaveLessons } = await import("@/lib/memory/roleStore");
  const source = { pipelineId: record.id, stageId: "fix", attempt: 1, project: PROJECT, roleId: "builder", conversationId, fixRound: false };
  const at = "2026-10-07T11:00:00.000Z";
  recordLessonRequest({ ...source, at });
  if (previous === "answered") leaveLessons({ source, request: source, none: "Already reported.", lessons: [] });
  const before = JSON.stringify(lessonRequest(record.id, "fix", 1));
  record.runs[1].attempts.push({ ...prior, n: 2, report: {
    at: "2026-10-07T12:00:00.000Z", actor: { kind: "agent", role: "builder", conversationId },
  } as typeof prior.report });
  prior.state = "passed";
  prior.completedAt = at;
  const api = serviceAs(conversationId, false, record);
  const input = { clientRequestId: "live-answer", none: "No further guidance needed." };
  const result = await api.callTool("leave_lesson", input);
  expect(result).toMatchObject({ ok: true, attempt: 2, none: input.none });
  expect(await api.callTool("leave_lesson", input)).toEqual({ ...result, replayed: true });
  expect(lessonRequest(record.id, "fix", 2)?.none).toBe(input.none);
  expect(JSON.stringify(lessonRequest(record.id, "fix", 1))).toBe(before);
});

test("an accepted stage report keeps one visible lesson obligation through contention and settlement", async () => {
  const record = pipeline(), api = serviceAs("conversation_fix", false, record);
  const input = { clientRequestId: "report-before-cut", verdict: "pass" };
  const accepted = await heldMemoryWriter("through-deadline", () => api.callTool("stage_report", input));
  expect(accepted).toMatchObject({ ok: true });
  const attempt = record.runs[1].attempts[0];
  attempt.state = "passed";
  attempt.completedAt = "2026-10-07T12:01:00Z";
  expect(await api.callTool("stage_report", input)).toMatchObject({ ok: true, replayed: true });
  expect(api.reports()).toBe(1);
  const ours = () => stageLessons(PROJECT).filter(row => row.pipelineId === record.id && row.stageId === "fix" && row.attempt === 1);
  expect(ours()).toHaveLength(1);
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ none: null, ruleIds: [], conversationId: "conversation_fix" });
  const answer = { clientRequestId: "lesson-after-settle", none: "The existing instruction was sufficient." };
  const saved = await serviceAs("conversation_fix", false, record).callTool("leave_lesson", answer);
  expect(saved).toMatchObject({ ok: true, none: answer.none });
  expect(ours()).toHaveLength(1);
  expect(ours()[0].none).toBe(answer.none);
  expect(await api.callTool("leave_lesson", { ...answer, clientRequestId: "lesson-second" })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
  expect(api.reports()).toBe(1);
});

test("after a crash before journaling, the sole settled report still accepts one answer", async () => {
  const record = pipeline(), attempt = record.runs[1].attempts[0];
  attempt.report = { at: "2026-10-07T12:00:00.000Z", actor: { kind: "agent", conversationId: "conversation_fix", role: "builder" } } as typeof attempt.report;
  attempt.state = "passed";
  attempt.completedAt = "2026-10-07T12:01:00.000Z";
  const api = serviceAs("conversation_fix", false, record);
  const answer = { clientRequestId: "after-crash", none: "Existing guidance was sufficient." };
  expect(await api.callTool("leave_lesson", answer)).toMatchObject({ ok: true, none: answer.none });
  expect(await api.callTool("leave_lesson", { ...answer, clientRequestId: "second-answer" })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
  expect(api.reports()).toBe(0);
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ none: answer.none });
});

test("a replacement report cannot strand a pending lesson after settlement", async () => {
  const record = pipeline(), api = serviceAs("conversation_fix", false, record);
  const input = { clientRequestId: "pending-original-report", verdict: "pass" };
  expect(await heldMemoryWriter("through-deadline", () => api.callTool("stage_report", input))).toMatchObject({ ok: true });
  const attempt = record.runs[1].attempts[0];
  const prior = lessonRequest(record.id, "fix", 1)!;
  expect(prior.pendingInsert).toBe(true);
  attempt.report = { ...attempt.report!, at: new Date(Date.parse(prior.at) + 10_000).toISOString() };
  attempt.state = "passed";
  attempt.completedAt = new Date(Date.parse(prior.at) + 20_000).toISOString();
  const answer = { clientRequestId: "replaced-after-cut", none: "The corrected summary adds no reusable rule." };
  expect(await api.callTool("leave_lesson", answer)).toMatchObject({ ok: true, none: answer.none });
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ at: prior.at, none: answer.none });
  expect(await api.callTool("leave_lesson", { ...answer, clientRequestId: "duplicate-after-replacement" })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
  expect(api.reports()).toBe(1);
});

test("a persistent answer lock releases only the unadmitted key and can be retried without a duplicate", async () => {
  const record = pipeline();
  const api = serviceAs("conversation_fix", false, record);
  const answer = { clientRequestId: "answer-held", none: "Already covered by an existing check." };
  await api.callTool("stage_report", { clientRequestId: "answer-held-report", verdict: "pass" });
  const refused = await heldMemoryWriter("through-deadline", () => api.callTool("leave_lesson", answer));
  expect(refused).toMatchObject({ ok: false, code: "store_busy", retryable: true,
    details: { outcome: "not-executed", nextAction: "retry-same-key" } });
  expect(lessonRequest(record.id, "fix", 1)?.none).toBeNull();
  const saved = await api.callTool("leave_lesson", answer);
  expect(saved).toMatchObject({ ok: true, replayed: false, none: answer.none });
  expect(await api.callTool("leave_lesson", answer)).toEqual({ ...saved, replayed: true });
  expect(lessonRequest(record.id, "fix", 1)?.none).toBe(answer.none);
});

test.each(["no report", "other author", "completed", "historical", "review", "ambiguous"] as const)(
  "missing lesson recovery requires a single live eligible attempt with a matching report (%s)", async mode => {
    const record = pipeline();
    const attempt = record.runs[1].attempts[0];
    if (mode !== "no report") attempt.report = {
      at: "2026-10-07T12:00:00.000Z",
      actor: { kind: "agent", conversationId: mode === "other author" ? "someone_else" : "conversation_fix", role: "builder" },
    } as typeof attempt.report;
    if (mode === "completed") attempt.completedAt = "2026-10-07T13:00:00.000Z";
    if (mode === "historical") attempt.historical = true;
    if (mode === "review") attempt.effectiveRole.roleId = "reviewer";
    if (mode === "ambiguous") record.runs[1].attempts.push({ ...attempt, n: 2 });
    const result = await serviceAs("conversation_fix", false, record).callTool("leave_lesson", {
      clientRequestId: "unproven-" + mode.replaceAll(" ", "-"), none: "No new guidance to retain.",
    });
    expect(result.ok).toBe(false);
    expect(lessonRequest(record.id, "fix", 1)).toBeNull();
    expect(lessonRequest(record.id, "fix", 2)).toBeNull();
  });

test("a refused repair leaves no artificial answer and a second attempt cannot consume another conversation's request", async () => {
  const record = pipeline();
  const api = serviceAs("conversation_fix", false, record);
  const held = record.runs[1].attempts[0];
  held.report = { at: "2026-10-07T12:00:00.000Z", actor: { kind: "agent", role: "builder", conversationId: "conversation_fix" } } as typeof held.report;
  const fail = await api.callTool("leave_lesson", { clientRequestId: "repair-rejected", none: "Nothing new.", applied: ["r_ffffffffffffffee"] });
  expect(fail).toMatchObject({ ok: false, details: { code: "RULE_NOT_DELIVERED" } });
  expect(lessonRequest(record.id, "fix", 1)).toBeNull();
  const { recordLessonRequest } = await import("@/lib/memory/roleStore");
  recordLessonRequest({ pipelineId: record.id, stageId: "fix", attempt: 1, project: PROJECT, roleId: "builder", conversationId: "conversation_other", at: held.report!.at });
  const refused = await api.callTool("leave_lesson", { clientRequestId: "another-conversation", none: "Nothing new." });
  expect(refused).toMatchObject({ ok: false, details: { code: "LESSON_NOT_REQUESTED" } });
  expect(lessonRequest(record.id, "fix", 1)?.none).toBeNull();
});

test("an accepted fix report asks for a lesson naming the handed findings, and leave_lesson stores an abstract rule", async () => {
  const review = await call("conversation_review", "stage_report", { verdict: "fail", findings: [{ severity: "P1", text: "empty input throws" }] });
  expect(review.ok).toBe(true);
  expect(review.lessonRequest).toBeUndefined();
  expect(await call("conversation_review", "leave_lesson", { lesson: { scope: "project", rule: RULE, why: "w" } })).toMatchObject({ ok: false, details: { code: "LESSON_CLEAN_STAGE" } });

  expect(await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: RULE, why: "w" } })).toMatchObject({ ok: false, details: { code: "LESSON_NOT_REQUESTED" } });
  const fix = await call("conversation_fix", "stage_report", { verdict: "pass", summary: "fixed" });
  expect(fix.ok).toBe(true);
  expect(Array.isArray(fix.lessonRequest)).toBe(true);
  expect((fix.lessonRequest as string[]).join("\n")).toContain("- P1: empty input throws");
  const repeat = await call("conversation_fix", "stage_report", { verdict: "pass", summary: "fixed again" }, true);
  expect(repeat.lessonRequest).toBeUndefined();

  expect(await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", role: "reviewer", rule: RULE, why: "Review found an untested empty input path." } })).toMatchObject({ ok: false, details: { code: "LESSON_CLEAN_ROLE" } });
  const left = await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: RULE, why: "Review failed on an untested empty path." } });
  expect(left).toMatchObject({ ok: true, stageId: "fix", left: [{ scope: `role:${PROJECT}:builder`, state: "active" }] });
  expect(learnedRulesBlock(PROJECT, "builder")).toContain(RULE);
});

/** Agents often shorten a long receipt. Check the actual MCP envelope and
 * the direct tool answer for both a first report and a fix round. */
function expectShortLessonReceipt(result: McpToolResult) {
  for (const payload of [result, mcpToolResponse(result, true), mcpToolResponse(result, false)]) {
    const prefix = JSON.stringify(payload).slice(0, 200);
    expect(prefix).toContain("lessonRequest");
    expect(prefix).toContain("leave_lesson");
    expect(prefix).toContain("none");
  }
}

test("a fix request puts the answer instruction first and permits a skipped check without a redundant rule", async () => {
  const record = pipeline();
  record.runs[0].attempts[0].verdict!.rankedFindings = [
    { severity: "P3", text: "The endpoint accepts a request without its required field. Another sentence." },
    { severity: "P1", text: "A failed successor can pass the promotion gate.\nDetails follow." },
    { severity: "P2", text: "The decision row clips at phone width in Ukrainian." },
  ];
  const response = await serviceAs("conversation_fix", false, record).callTool("stage_report", { clientRequestId: "finding-classes", verdict: "pass" });
  const lines = response.lessonRequest as string[];
  expectShortLessonReceipt(response);
  expect(lines[0]).toContain("none");
  expect(lines.join(" ")).toContain("existing guidance was adequate");
  expect(lines.join(" ")).toContain("a skipped check");
  expect(lines.filter(line => /^- P\d:/.test(line))).toEqual([
    "- P1: A failed successor can pass the promotion gate.",
    "- P2: The decision row clips at phone width in Ukrainian.",
    "- P3: The endpoint accepts a request without its required field.",
  ]);
  for (const line of lessonRequestLines(null).filter(line => line.startsWith("No lesson may") || /^- (role|project|machine):|^- role on every project:/.test(line))) expect(lines).toContain(line);
  expect(lessonRequest(record.id, "fix", 1)?.taskId).toBe(record.taskIds[0]);
});

test("finding openings are bounded by sentences, first lines and Unicode code points", async () => {
  const record = pipeline();
  const long = "\u{10330}".repeat(300);
  record.runs[0].attempts[0].verdict!.rankedFindings = [
    { severity: "P1", text: long }, { severity: "P1", text: "One sentence. Another sentence." },
    { severity: "P2", text: "First line\nSecond line" },
    ...Array.from({ length: 4 }, (_, i) => ({ severity: "P3" as const, text: `Other finding ${i}` })),
  ];
  const result = await serviceAs("conversation_fix", false, record).callTool("stage_report", { clientRequestId: "bounded-findings", verdict: "pass" });
  const lines = result.lessonRequest as string[];
  expect(lines.filter(line => /^- P\d:/.test(line))).toHaveLength(5);
  expect(lines).toContain(`- P1: ${"\u{10330}".repeat(140)}…`);
  expect(lines).toContain("- P1: One sentence.");
  expect(lines).toContain("- P2: First line");
  expect(lines).toContain("- and 2 more, in your prompt");
});

test("legacy unranked findings are quoted; attempts without findings retain the default wording", async () => {
  const record = pipeline();
  record.runs[0].attempts[0].verdict = { status: "fail", findings: ["The saved shape omits a required property."] };
  const result = await serviceAs("conversation_fix", false, record).callTool("stage_report", { clientRequestId: "unranked-findings", verdict: "pass" });
  expect(result.lessonRequest).toContain("- unranked: The saved shape omits a required property.");
  expect(lessonRequestLines({ stageId: "review", findings: [] })).toEqual(lessonRequestLines(null));
  fixture += 1;
  const first = pipeline();
  first.runs[1].attempts[0].activatedBy = null;
  const initial = await serviceAs("conversation_fix", false, first).callTool("stage_report", { clientRequestId: "first-findings", verdict: "pass" });
  expect(initial.lessonRequest).toEqual(lessonRequestLines(null));
  expectShortLessonReceipt(initial);
});

test("none is recorded under the attempt with its gate reason; the server does not judge prose", async () => {
  for (const none of ["The required schema gate now rejects this shape on every task.", "Existing rules cover it."]) {
    fixture += 1;
    const record = pipeline();
    await call("conversation_fix", "stage_report", { verdict: "pass" });
    expect(await call("conversation_fix", "leave_lesson", { none })).toMatchObject({ ok: true, none });
    expect(lessonRequest(record.id, "fix", 1)?.none).toBe(none);
    expect(stageLessons(PROJECT).find(row => row.pipelineId === record.id)).toMatchObject({ rules: [], none });
  }
});

test("a concrete problem answer is retained for the seat and never stored as a rule", async () => {
  const record = pipeline();
  const service = serviceAs("conversation_fix", false, record);
  await service.callTool("stage_report", { clientRequestId: "problem-request", verdict: "pass" });
  const problem = { statement: "The locale list in the instructions disagrees with the required locale gate.", evidence: "config/supported-locales.js lists six locales; the instructions list four." };
  const before = projectView(PROJECT).scopes.flatMap(scope => scope.active).length;
  const answer = await service.callTool("leave_lesson", { clientRequestId: "problem-answer", problem });
  expect(answer).toMatchObject({ ok: true, left: [], problem });
  expect(lessonRequest(record.id, "fix", 1)?.problem).toEqual(problem);
  const signal = memoryProblemSignals(PROJECT, []).find(signal => signal.label.includes(problem.statement))!;
  const read = await service.callTool("seat_tick_settings", { clientRequestId: "problem-read", project: PROJECT, verbose: true, problemId: signal.id });
  expect(read).toMatchObject({ ok: true, problem });
  expect(projectView(PROJECT).scopes.flatMap(scope => scope.active)).toHaveLength(before);
  expect(await service.callTool("leave_lesson", { clientRequestId: "problem-again", none: "No further lesson." })).toMatchObject({ ok: false, details: { code: "LESSON_LIMIT" } });
});

test("path-specific and defective rules are steered to problem without consuming the request", async () => {
  await call("conversation_fix", "stage_report", { verdict: "pass" });
  for (const rule of ["config/supported-locales.js sets the size of every translation task.", "The locale list is mismatched with the instructions.", "The persistence endpoint accepts requests without their required field."]) {
    const result = await call("conversation_fix", "leave_lesson", { lesson: { scope: "project", rule, why: "The locale gate rejected a missing language." } });
    expect(result).toMatchObject({ ok: false, details: { code: "LESSON_IS_PROBLEM" } });
  }
  const machine = await call("conversation_fix", "leave_lesson", { lesson: { scope: "machine", rule: "In this project, validate the pinned locale list before translation work.", why: "The local list differed from the required gate." } });
  expect(machine).toMatchObject({ ok: false, details: { code: "LESSON_WRONG_LEVEL" } });
  expect(await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: "When a locale list is mismatched, verify the authoritative list before changing translations.", why: "The locale gate rejected a missing language." } })).toMatchObject({ ok: true });
});

test("generic imperative checks can name a missing or broken state as their condition", () => {
  for (const rule of ["Check the retry path when a durable owner is missing.", "Verify the recovery boundary when a successor is broken.", "Never replay a write while its acknowledgement is missing."]) {
    expect(parseLessons({ lesson: { scope: "role", rule, why: "A missing owner exposed an unchecked recovery branch." } }, "builder").lessons).toHaveLength(1);
  }
});

test("text limits count Unicode code points in the schema and in the store alike", async () => {
  /* A Gothic letter: a supplementary character that is a letter, so a rule of them is words. */
  const wide = (n: number) => "\u{10330}".repeat(n);
  const schema = TOOL_INPUT_SCHEMAS.leave_lesson;
  const lesson = (rule: string, why = "w") => ({ clientRequestId: "x", lesson: { scope: "role", rule, why } });
  /* 151 supplementary characters are 302 UTF-16 units and well within 300 code points. */
  expect(schema.safeParse(lesson(wide(151))).success).toBe(true);
  expect(schema.safeParse(lesson(wide(300))).success).toBe(true);
  expect(schema.safeParse(lesson(wide(301))).success).toBe(false);
  expect(schema.safeParse(lesson(RULE, wide(160))).success).toBe(true);
  expect(schema.safeParse(lesson(RULE, wide(161))).success).toBe(false);
  expect(schema.safeParse({ clientRequestId: "x", none: wide(160) }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "x", none: wide(161) }).success).toBe(false);
  expect(parseLessons({ lesson: { scope: "role", rule: wide(300), why: wide(160) } }, "builder").lessons).toHaveLength(1);
  expect(() => parseLessons({ lesson: { scope: "role", rule: wide(301), why: "w" } }, "builder")).toThrow(/at most|1–300|20–300/);
  /* Symbols alone are no words to recognise the rule by. */
  expect(() => parseLessons({ lesson: { scope: "role", rule: "\u{1F600}".repeat(40), why: wide(160) } }, "builder")).toThrow(/letters or digits/);

  /* A fresh request for this test: each accepted answer consumes its attempt. */
  fixture += 1;
  await call("conversation_fix", "stage_report", { verdict: "pass" });
  const over = await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: wide(301), why: "w" } });
  expect(over.ok).toBe(false);
  const atCap = await call("conversation_fix", "leave_lesson", { lesson: { scope: "role", rule: wide(300), why: wide(160) } });
  expect(atCap).toMatchObject({ ok: true, stageId: "fix" });
  expect(learnedRulesBlock(PROJECT, "builder")).toContain(wide(300));
});


test("all four scopes are readable, only the curator can rewrite cross-project role rules", async () => {
  const { roleMemoryCollection, learnedRulesSnapshot } = await import("@/lib/memory/roleStore");
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(previous!, "rendered-rewrites");
  const at = "2026-10-19T00:00:00.000Z";
  const scopes = [`role:${PROJECT}:builder`, "role:*:builder", `project:${PROJECT}`, "machine"];
  const ids = scopes.map((_, n) => `r_${String(n + 1).padStart(16, "0")}`);
  try {
    const store = roleMemoryCollection(true)!;
    store.boundedPatch(20, tx => {
      scopes.forEach((scope, n) => {
        tx.put({ kind: "scope", scope, revision: 1, active: [ids[n]], history: [] });
        tx.put({ kind: "rule", id: ids[n], scope, rule: `Verify durable ownership before replaying the ${["first", "second", "third", "fourth"][n]} operation.`, why: "An earlier owner retained a durable receipt.", state: "active", hints: [], source: { project: PROJECT, pipelineId: "seed", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_seed" }, createdAt: at, changedAt: at });
      });
    });
    const snapshot = learnedRulesSnapshot(PROJECT, "builder");
    const rendered = [...snapshot.block.matchAll(/^- \[([^\]]+)\]/gm)].map(match => match[1]);
    expect(rendered).toEqual(ids);
    expect(snapshot.rules.map(rule => rule.id)).toEqual(ids);
    for (const id of rendered) {
      fixture += 1;
      const service = serviceAs("conversation_fix");
      expect(await service.callTool("stage_report", { clientRequestId: `report-${id}`, verdict: "pass" })).toMatchObject({ ok: true });
      const rewrite = { id, rule: "Before replaying a durable operation, verify both its owner and its acknowledgement.", why: "A replay accepted a receipt from an earlier owner." };
      const before = store.get(`r:${id}`);
      const result = await service.callTool("leave_lesson", { clientRequestId: `rewrite-${id}`, rewrite });
      if (scopes[ids.indexOf(id)] === "role:*:builder") {
        expect(result).toMatchObject({ ok: false, code: "RULE_NOT_READABLE" });
        expect(store.get(`r:${id}`)).toEqual(before);
        expect(await service.callTool("leave_lesson", { clientRequestId: `local-${id}`, none: "The curator owns the shared rule." })).toMatchObject({ ok: true });
        continue;
      }
      expect(result).toMatchObject({ ok: true, left: [{ id, action: "rewrite", scope: scopes[ids.indexOf(id)] }] });
      const updated = store.get(`r:${id}`);
      if (updated?.kind !== "rule") throw Error("missing rewritten rule");
      expect(updated.rule).toBe(rewrite.rule);
      expect(store.get(`r:${updated.versions![0]}`)).toMatchObject({ kind: "rule", rule: before?.kind === "rule" ? before.rule : "", versionOf: id });
    }
    // A near miss must fail without consuming the answer or guessing a write.
    fixture += 1;
    const service = serviceAs("conversation_fix");
    await service.callTool("stage_report", { clientRequestId: "near-report", verdict: "pass" });
    const rewrite = { id: ids[0].slice(0, -1), rule: "Check both durable ownership and operation identity before acknowledging a replay.", why: "The durable record belonged to another operation." };
    const miss = await service.callTool("leave_lesson", { clientRequestId: "near-rewrite", rewrite });
    expect(miss).toMatchObject({ ok: false, details: { code: "RULE_NOT_READABLE" } });
    if (miss.ok) throw Error("near miss unexpectedly accepted");
    expect(miss.error).toContain(ids[0]);
    expect(await service.callTool("leave_lesson", { clientRequestId: "corrected-rewrite", rewrite: { ...rewrite, id: ids[0] } })).toMatchObject({ ok: true, left: [{ id: ids[0] }] });
  } finally { process.env.LLV_STATE_DIR = previous; }
});


test("rewrite hints disclose only active rules in the caller's readable scopes", async () => {
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(previous!, "rewrite-authority");
  try {
    const store = roleMemoryCollection(true)!;
    const at = "2026-10-19T00:00:00.000Z";
    const cases = [
      { id: "r_1111111111111111", scope: `role:${PROJECT}:architect`, state: "active" as const },
      { id: "r_2222222222222222", scope: "role:foreign:builder", state: "active" as const },
      { id: "r_3333333333333333", scope: `role:${PROJECT}:builder`, state: "archived" as const },
      { id: "r_4444444444444444", scope: `role:${PROJECT}:builder`, state: "active" as const, versionOf: "r_5555555555555555" },
      { id: "r_6666666666666666", scope: `role:${PROJECT}:builder`, state: "active" as const, unlisted: true },
    ];
    store.boundedPatch(20, tx => {
      const groups = new Map<string, string[]>();
      for (const row of cases) {
        tx.put({ kind: "rule", ...row, rule: RULE, why: "An earlier replay ignored its durable owner.", hints: [], source: { project: PROJECT, pipelineId: "seed", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_seed" }, createdAt: at, changedAt: at });
        if (!row.unlisted) groups.set(row.scope, [...(groups.get(row.scope) ?? []), row.id]);
      }
      for (const [scope, active] of groups) tx.put({ kind: "scope", scope, revision: 1, active, history: [] });
    });
    fixture += 1;
    const record = pipeline();
    const service = serviceAs("conversation_fix", false, record);
    await service.callTool("stage_report", { clientRequestId: "authority-report", verdict: "pass" });
    for (const row of cases) for (const id of [row.id, row.id.slice(0, -1)]) {
      const result = await service.callTool("leave_lesson", { clientRequestId: `authority-${id}`, rewrite: { id, rule: "Verify both the durable owner and operation before accepting a replayed receipt.", why: "An earlier replay ignored its durable owner." } });
      expect(result).toMatchObject({ ok: false, details: { code: "RULE_NOT_READABLE" } });
      if (result.ok) throw Error("unreadable rewrite accepted");
      expect(result.error).not.toContain(row.id);
      expect(result.error).not.toContain("closest readable");
    }
    expect(lessonRequest(record.id, "fix", 1)?.rewrote).toBeUndefined();
    expect(await service.callTool("leave_lesson", { clientRequestId: "authority-none", none: "The existing authority guard covers this case." })).toMatchObject({ ok: true });
  } finally { process.env.LLV_STATE_DIR = previous; }
});


test("corrections are accepted mid-turn for builders and clean reviewers without spending the closing request", async () => {
  const record = pipeline();
  record.runs[0].attempts[0].state = "running";
  for (const conversation of ["conversation_fix", "conversation_review"]) {
    const api = serviceAs(conversation, false, record);
    const args = { clientRequestId: `correction-${conversation}`, correction: true, lesson: { scope: "role", rule: "Before implementing a request, confirm the intended output and compare the result with that output.", why: "The operator corrected a result built for the wrong output." } };
    const result = await api.callTool("leave_lesson", args);
    expect(result).toMatchObject({ ok: true });
    expect(await api.callTool("leave_lesson", args)).toMatchObject({ ok: true, replayed: true });
    const id = (result.left as { id: string }[])[0].id;
    const stored = projectView(PROJECT).scopes.flatMap(scope => [...scope.active, ...scope.left]).find(row => row.id === id);
    expect(stored).toMatchObject({ operatorCorrection: true, tasks: 1 });
    const stageId = conversation === "conversation_fix" ? "fix" : "review";
    expect(lessonRequest(record.id, stageId, 1)).toBeNull();
    expect(await api.callTool("leave_lesson", { ...args, clientRequestId: `second-${conversation}`, lesson: { ...args.lesson, rule: "When a request names an existing artifact, inspect that artifact before choosing a replacement format." } })).toMatchObject({ ok: true });
  }
  const api = serviceAs("conversation_fix", false, record);
  expect(await api.callTool("stage_report", { clientRequestId: "correction-closing", verdict: "pass" })).toMatchObject({ ok: true });
  expect(await api.callTool("leave_lesson", { clientRequestId: "correction-closing-answer", none: "The corrections already captured the reusable practices." })).toMatchObject({ ok: true });
});

test("correction admission refuses empty answers and unknown callers, and accepts corrections of settled results", async () => {
  for (const answer of [{ none: "No lesson." }, { problem: { statement: "A mismatch", evidence: "Observed a mismatch" } }]) {
    expect(TOOL_INPUT_SCHEMAS.leave_lesson.safeParse({ clientRequestId: "invalid-correction", correction: true, ...answer }).success).toBe(false);
  }
  const args = { correction: true, lesson: { scope: "project", rule: RULE, why: "The operator corrected the requested output shape." } };
  expect(await call("conversation_unknown", "leave_lesson", args)).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
  const ambiguous = pipeline();
  ambiguous.runs[0].attempts[0].conversationId = "conversation_fix";
  expect(await serviceAs("conversation_fix", false, ambiguous).callTool("leave_lesson", { clientRequestId: "ambiguous-correction", ...args })).toMatchObject({ ok: false, details: { code: "LESSON_AMBIGUOUS" } });
  const record = pipeline();
  record.runs[1].attempts[0].state = "passed";
  expect(await serviceAs("conversation_fix", false, record).callTool("leave_lesson", { clientRequestId: "settled-correction", ...args })).toMatchObject({ ok: true });
  record.runs[1].attempts[0].historical = true;
  expect(await serviceAs("conversation_fix", false, record, "builder").callTool("leave_lesson", { clientRequestId: "historical-correction", ...args })).toMatchObject({ ok: true });
  expect(await serviceAs("conversation_seat").callTool("leave_lesson", { clientRequestId: "seat-correction", ...args })).toMatchObject({ ok: true });
});


test("a registered role outside a pipeline can leave an operator correction without a closing request", async () => {
  const args = { correction: true, lesson: { scope: "project", rule: RULE, why: "The operator corrected the intended output of the task." } };
  const result = await serviceAs("conversation_scheduled", false, pipeline(), "curator").callTool("leave_lesson", { clientRequestId: "scheduled-correction", ...args });
  expect(result).toMatchObject({ ok: true });
  const rows = projectView(PROJECT).scopes.flatMap(scope => [...scope.active, ...scope.left]);
  expect(rows.find(row => row.id === (result.left as { id: string }[])[0].id)).toMatchObject({ operatorCorrection: true, stageId: "conversation" });
  expect(await serviceAs("conversation_scheduled", false, pipeline(), "curator").callTool("leave_lesson", { clientRequestId: "scheduled-ordinary", lesson: args.lesson })).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
});

test.each(ADMITTED_LESSONS)("%s: the stage MCP closing answer stores its working rule", async (id, rule, scope) => {
  const record = pipeline();
  const service = serviceAs("conversation_fix", false, record);
  expect(await service.callTool("stage_report", { clientRequestId: `stage-report-${id}`, verdict: "pass" })).toMatchObject({ ok: true, lessonRequest: expect.any(Array) });
  const answer = await service.callTool("leave_lesson", {
    clientRequestId: `stage-answer-${id}`, lesson: { scope, rule, why: "The first attempt failed; this method worked." },
  });
  expect(answer).toMatchObject({ ok: true, left: [{ state: "active" }] });
  const storedId = (answer.left as { id: string }[])[0].id;
  const expectedScope = scope === "machine" ? "machine" : scope === "project" ? `project:${PROJECT}` : `role:${PROJECT}:builder`;
  const holder = projectView(PROJECT).scopes.find(entry => entry.active.some(rule => rule.id === storedId));
  expect(holder?.scope).toBe(expectedScope);
  expect(holder!.active.find(entry => entry.id === storedId)).toMatchObject({ rule, state: "active" });
  expect(lessonRequest(record.id, "fix", 1)).toMatchObject({ ruleIds: [storedId] });
});

test.each(REFUSED_LESSONS)("%s: stage MCP refusal preserves the fresh closing request and stores no rule", async (_id, rule, scope, code) => {
  const record = pipeline();
  const service = serviceAs("conversation_fix", false, record);
  expect(await service.callTool("stage_report", { clientRequestId: `refusal-report-${_id}`, verdict: "pass" })).toMatchObject({ ok: true, lessonRequest: expect.any(Array) });
  const before = projectView(PROJECT).scopes.flatMap(entry => [...entry.active, ...entry.left]).map(entry => entry.id).sort();
  const refusal = await service.callTool("leave_lesson", {
    clientRequestId: `refusal-answer-${_id}`, lesson: { scope, rule, why: "The first attempt failed." },
  });
  expect(refusal).toMatchObject({ ok: false, details: { code } });
  expect(lessonRequest(record.id, "fix", 1)).toBeTruthy();
  expect(projectView(PROJECT).scopes.flatMap(entry => [...entry.active, ...entry.left]).map(entry => entry.id).sort()).toEqual(before);
});
