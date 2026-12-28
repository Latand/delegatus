import { expect, test, harness, create, patchPipeline, loadPipelines } from "./engine.fixture";
import { TOOL_INPUT_SCHEMAS } from "@/lib/mcp/server";
import { viewerMcpBindings, type ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import { Database } from "bun:sqlite";
import path from "node:path";

test.each([
  ["🎵".repeat(1000), true],
  ["🎵".repeat(1000) + "a", false],
  ["🎵".repeat(1001), false],
])("Unicode pause reason boundary %# keeps its UTF-16 bound through writes and a reader restart", async (reason, valid) => {
  const h = harness();
  const lane = await create(h.ports);
  const before = loadPipelines().find(p => p.id === lane.id)!;
  const result = await patchPipeline(lane.id, { action: "pause", reason: ` ${reason} ` }, h.ports);
  if (valid) {
    expect(result.error).toBeUndefined();
    expect(loadPipelines().find(p => p.id === lane.id)?.pause?.reason).toBe(reason);
  } else {
    expect(result.status).toBe(400);
    expect(loadPipelines().find(p => p.id === lane.id)).toEqual(before);
  }
  // Read the same old-format record through the independent stored-record validator.
  const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    database.query("UPDATE state_rows SET value_json = json_set(value_json, '$.state', 'paused', '$.pause', json(?)), row_revision = row_revision + 1 WHERE collection = 'pipelines' AND row_key = ?")
      .run(JSON.stringify({ reason }), lane.id);
  } finally { database.close(); }
  const reader = Bun.spawnSync([process.execPath, "-e", `
    import { loadPipelines } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    console.log(JSON.stringify(loadPipelines().find(p => p.id === ${JSON.stringify(lane.id)})?.pause ?? null));
  `], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(reader.exitCode, reader.stderr.toString()).toBe(0);
  expect(JSON.parse(reader.stdout.toString())).toEqual(valid ? { reason } : null);
});

test.each([
  ["2026-10-26T09:00Z", true],
  ["2026-10-26T09:00+02:00", true],
  ["2026-10-26T09:00-02:00", true],
  ["2026-02-29T09:00Z", false],
])("stored pause timestamp %s remains validated after a reader restart", async (at, valid) => {
  const h = harness();
  const lane = await create(h.ports);
  const pause = { reason: "wait for the release window", resumeCondition: { kind: "date", at } };
  const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    // Seed bytes written by an older release, bypassing current write validation.
    database.query("UPDATE state_rows SET value_json = json_set(value_json, '$.state', 'paused', '$.pause', json(?)), row_revision = row_revision + 1 WHERE collection = 'pipelines' AND row_key = ?")
      .run(JSON.stringify(pause), lane.id);
  } finally { database.close(); }
  const reader = Bun.spawnSync([process.execPath, "-e", `
    import { loadPipelines } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    console.log(JSON.stringify(loadPipelines().find(p => p.id === ${JSON.stringify(lane.id)})?.pause ?? null));
  `], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(reader.exitCode, reader.stderr.toString()).toBe(0);
  expect(JSON.parse(reader.stdout.toString())).toEqual(valid ? pause : null);
});

test.each([
  "2026-10-26T09:00Z",
  "2026-10-26T09:00+02:00",
  "2026-10-26T09:00:00Z",
  "2026-10-26T09:00:00+02:00",
  "2026-10-26T09:00:00.123Z",
])("pause persists its reason and resume date %s; resume clears the metadata", async at => {
  const h = harness();
  const lane = await create(h.ports);
  const resumeCondition = { kind: "date" as const, at };
  const result = await patchPipeline(lane.id, { action: "pause", reason: "wait for the release window", resumeCondition }, h.ports);
  expect(result.error).toBeUndefined();
  expect(loadPipelines().find(p => p.id === lane.id)?.pause).toEqual({ reason: "wait for the release window", resumeCondition, actor: { kind: "operator" } });
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  expect(loadPipelines().find(p => p.id === lane.id)?.pause).toBeUndefined();
});

test.each([
  { reason: " " },
  { resumeCondition: { kind: "date", at: "not a date" } },
  { resumeCondition: { kind: "date", at: "2026-02-29T09:00Z" } },
  { resumeCondition: { kind: "date", at: "2026-02-29T09:00:00+02:00" } },
  { resumeCondition: { kind: "account-usage", engine: "codex", accountId: "fixture", window: "weekly", belowPercent: 101 } },
])("malformed pause metadata refuses the transition: %j", async patch => {
  const h = harness();
  const lane = await create(h.ports);
  const before = loadPipelines().find(p => p.id === lane.id)!;
  const result = await patchPipeline(lane.id, { action: "pause", ...patch } as never, h.ports);
  expect(result.status).toBe(400);
  expect(loadPipelines().find(p => p.id === lane.id)).toEqual(before);
});

test("pipeline_action carries an account resume condition through MCP to the real writer", async () => {
  const h = harness();
  const lane = await create(h.ports);
  const resumeCondition = { kind: "account-usage" as const, engine: "codex" as const,
    accountId: "fixture", window: "weekly" as const, belowPercent: 80 };
  const args = TOOL_INPUT_SCHEMAS.pipeline_action.parse({ clientRequestId: "pause-with-condition", pipelineId: lane.id,
    action: "pause", reason: "wait for quota recovery", resumeCondition });
  const conversationId = ["conversation", "fixture-seat"].join("_");
  const dependencies: Partial<ViewerMcpDomainDependencies> = {
    patchPipeline: (id, request, _ports, actor) => patchPipeline(id, request, h.ports, actor),
    callerAttribution: () => ({ kind: "manager", conversationId, role: "orchestrator" }),
  };
  const bindings = viewerMcpBindings(undefined, undefined, dependencies as ViewerMcpDomainDependencies);
  await bindings.pipeline_action(args);
  const pause = loadPipelines().find(p => p.id === lane.id)!.pause;
  expect(pause).toEqual({ reason: "wait for quota recovery", resumeCondition,
    actor: { kind: "agent", role: "orchestrator", conversationId } });
});

test("legacy pause callers get an explicit missing-reason record and no condition", async () => {
  const h = harness();
  const lane = await create(h.ports);
  await patchPipeline(lane.id, { action: "pause" }, h.ports);
  expect(loadPipelines().find(p => p.id === lane.id)!.pause).toEqual({ reason: "No pause reason supplied", actor: { kind: "operator" } });
});

test("only a confirmed pause queues its generation for the owning seat, once across replay and resume", async () => {
  const { savePipelines } = await import("./engine.fixture");
  const { pendingSeatAgenda, acknowledgeSeatAgenda, agendaVersionFor } = await import("@/lib/monitor/seatAgenda");
  const h = harness();
  const lane = await create(h.ports);
  lane.state = "running";
  lane.cursor!.state = "running";
  lane.runs[0]!.attempts.push({ n: 1, state: "running", effectiveRole: lane.stages[0]!.effectiveRole,
    launchId: "launch-one", conversationId: "conversation_stage_1", sessionId: "session-one",
    agentPath: "/codex/stage-1.jsonl", paneId: null, flowId: null, startedAt: lane.createdAt,
    completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null });
  savePipelines([lane]);
  const notices = (project: string) => pendingSeatAgenda(project, 100).filter(entry => entry.ref === lane.id);
  h.setConversationActive(true);
  h.setStageHost("conversation_stage_1", { outcome: "failed", error: "still resident" });
  const request = { action: "pause" as const, reason: "Wait for the data import" };
  const pending = await patchPipeline(lane.id, request, h.ports);
  expect(pending.pipeline?.stateDetail).toContain("waiting for host termination");
  expect(notices(lane.project)).toEqual([]);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  const settled = await patchPipeline(lane.id, request, h.ports);
  const id = "pause:" + settled.pipeline!.controlGeneration;
  expect(notices("other-project")).toEqual([]);
  expect(notices(lane.project)).toMatchObject([{ kind: "confirmed-stop", target: lane.project, id, text: request.reason }]);
  const attempts = h.calls.filter(line => line.startsWith("stop-host:"));
  await patchPipeline(lane.id, request, h.ports);
  expect(h.calls.filter(line => line.startsWith("stop-host:"))).toEqual(attempts);
  expect(notices(lane.project)).toHaveLength(1);
  await acknowledgeSeatAgenda(lane.project, notices(lane.project).map(agendaVersionFor));
  await patchPipeline(lane.id, request, h.ports);
  expect(notices(lane.project)).toEqual([]);
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  await patchPipeline(lane.id, request, h.ports);
  expect(notices(lane.project)).toHaveLength(1);
  expect(notices(lane.project)[0]!.id).not.toBe(id);
});
