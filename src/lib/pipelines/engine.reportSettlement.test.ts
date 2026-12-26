import { statePath } from "@/lib/configDir";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { antigravityDefaultSessionsDir } from "@/lib/accounts/antigravity";
import {
  adoptAttempt, Database, PASS_TEXT, patchPipeline, defaultPipelinePorts, entry, expect, fs, harness, loadPipelines, path,
  recoveryReport, runningStructuredStage, savePipelines, stageTranscript, test, tickPipelines,
} from "./engine.fixture";

const engines = ["antigravity", "claude", "codex"] as const;

async function reported(engine: typeof engines[number]) {
  const h = harness();
  await runningStructuredStage(h);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.effectiveRole.engine = engine;
  attempt.effectiveRole.model = { claude: "fable", codex: "gpt-5.6-sol", antigravity: "gemini-4-neon" }[engine];
  lane.stages[0]!.effectiveRole = { ...attempt.effectiveRole };
  attempt.report = recoveryReport(h.ports.now());
  savePipelines([lane]);
  h.setConversationActive(true);
  const at = Date.parse(attempt.report.at);
  const tick = async () => {
    await tickPipelines([{ ...entry(h.ports.pathForConversation(attempt.conversationId!)!), engine, activity: "live" }], h.ports);
    return loadPipelines()[0]!.runs[0]!.attempts[0]!;
  };
  return { h, tick, at, attempt };
}

for (const engine of engines) {
  test(`${engine} settles a report on the first native turn end despite a live projection`, async () => {
    const { h, tick, at } = await reported(engine);
    const file = engine === "antigravity"
      ? path.join(antigravityDefaultSessionsDir(), "stage-1", "events.jsonl")
      : stageTranscript(engine, []);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    h.ports.pathForConversation = id => id === "conversation_stage_1" ? file : null;
    h.ports.sourcePathAllowed = name => engine !== "antigravity" && name === file;
    h.ports.durableTurnEvidence = defaultPipelinePorts().durableTurnEvidence;
    const append = (offset: number, record: object) => fs.appendFileSync(file,
      JSON.stringify({ timestamp: new Date(at + offset).toISOString(), ...record }) + "\n");
    fs.writeFileSync(file, "");
    if (engine === "antigravity") {
      append(-1, { type: "assistant.turn_end", data: { stopReason: "end_turn" } });
      append(1, { type: "session.model_change", data: {} });
      expect((await tick()).state).toBe("running");
      append(2, { type: "assistant.message", data: { content: "Final details" } });
    } else if (engine === "claude") {
      append(2, { type: "assistant", message: { role: "assistant", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tool" }] } });
    } else {
      append(2, { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } });
    }
    expect((await tick()).state).toBe("running");
    if (engine === "antigravity") append(3, { type: "assistant.turn_end", data: { stopReason: "end_turn" } });
    if (engine === "claude") append(3, { type: "assistant", message: { role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: "Final details" }] } });
    if (engine === "codex") append(3, { type: "event_msg", payload: { type: "task_complete", turn_id: "turn",
      last_agent_message: "Final details" } });
    const settled = await tick();
    expect(settled.state).toBe("passed");
    expect(settled.completedAt).toBeTruthy();
    expect(settled.output).toContain("Final details");
  });

  test(`${engine} settles a stored report when the recorded process dies before turn end`, async () => {
    const { h, tick } = await reported(engine);
    h.ports.conversationHostProcess = async () => ({ state: "unknown", pid: null });
    expect((await tick()).state).toBe("running");
    h.ports.conversationHostProcess = async (_, options) => ({
      state: options?.requireProcessEvidence ? "gone" : "unknown", pid: 42,
    });
    expect((await tick()).state).toBe("passed");
  });
}

test("an idle Antigravity host settles only the latest turn if activity changes during lookup", async () => {
  const { h, tick, at } = await reported("antigravity");
  const file = path.join(antigravityDefaultSessionsDir(), "changed", "events.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (type: string, offset: number) => JSON.stringify({ type, timestamp: new Date(at + offset).toISOString(),
    data: type === "assistant.turn_end" ? { stopReason: "end_turn" } : {} }) + "\n";
  fs.writeFileSync(file, line("assistant.turn_end", 1));
  h.ports.pathForConversation = id => id === "conversation_stage_1" ? file : null;
  h.ports.durableTurnEvidence = defaultPipelinePorts().durableTurnEvidence;
  h.ports.conversationHostProcess = async () => ({ state: "alive", pid: 42 });
  let changed = false;
  h.ports.conversationAgentActive = async () => {
    if (!changed) fs.appendFileSync(file, line("assistant.turn_start", 2));
    changed = true;
    return null;
  };
  expect((await tick()).state).toBe("running");
  fs.appendFileSync(file, line("assistant.turn_end", 3));
  expect((await tick()).state).toBe("passed");
});

test("a launch exit must still match after checking for a live successor", async () => {
  const { h, tick, attempt } = await reported("antigravity");
  h.setConversationActive(null);
  const receipt = { state: "completed" as const, launchId: attempt.launchId!, conversationId: attempt.conversationId!,
    sessionId: attempt.sessionId, "transcript": attempt.agentPath, paneId: null,
    currentGeneration: true, generationMatches: true, writerClaimReleased: true };
  h.ports.spawnReceipt = () => receipt;
  let exited = true;
  h.ports.conversationHostExited = (id, launch) => exited && id === attempt.conversationId && launch === attempt.launchId;
  h.ports.conversationHostProcess = async () => ({ state: "alive", pid: 42 });
  expect((await tick()).state).toBe("running");
  h.ports.conversationHostProcess = async () => { exited = false; return { state: "unknown", pid: null }; };
  expect((await tick()).state).toBe("running");
  exited = true;
  h.ports.conversationHostProcess = async () => { receipt.currentGeneration = false; return { state: "unknown", pid: null }; };
  expect((await tick()).state).toBe("running");
  receipt.currentGeneration = true;
  h.ports.conversationHostProcess = async () => ({ state: "unknown", pid: null });
  expect((await tick()).state).toBe("passed");
});

test("Antigravity stage evidence rejects links outside its root and leaves source admission unchanged", async () => {
  const { sourcePathAllowed, durableTurnEvidence } = defaultPipelinePorts();
  const dir = path.join(antigravityDefaultSessionsDir(), "path-check");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "events.jsonl");
  fs.writeFileSync(file, "");
  expect(sourcePathAllowed(file)).toBe(false);
  expect(await durableTurnEvidence("antigravity", file)).toBeTruthy();
  fs.unlinkSync(file);
  fs.symlinkSync(stageTranscript("outside", []), file);
  expect(await durableTurnEvidence("antigravity", file)).toBeNull();
});

test.each(["before", "during"])("an old launch exit cannot settle a successor rebound %s the process probe", async when => {
  const { h, attempt } = await reported("codex");
  const p = h.ports;
  const file = stageTranscript("successor", [{ type: "event_msg", timestamp: p.now(),
    payload: { type: "task_started", turn_id: "working" } }]);
  let moved = when === "before";
  p.spawnReceipt = launchId => ({ launchId, state: "completed", conversationId: attempt.conversationId!,
    sessionId: attempt.sessionId, "transcript": attempt.agentPath, paneId: null, generationMatches: !moved,
    currentGeneration: !moved, writerClaimReleased: !moved });
  p.conversationGeneration = () => moved ? { sessionId: "successor", agentPath: file, engine: "codex",
    accountId: attempt.accountId ?? null, model: attempt.effectiveRole.model, effort: attempt.effectiveRole.effort, serviceTier: null } : null;
  p.pathForConversation = () => moved ? file : attempt.agentPath;
  p.sourcePathAllowed = () => true;
  p.durableTurnEvidence = defaultPipelinePorts().durableTurnEvidence;
  p.conversationHostExited = () => true;
  p.conversationHostProcess = async () => { moved = true; return { state: "unknown", pid: null }; };
  p.stageHostResident = async () => true;
  await tickPipelines([], p);
  const lane = loadPipelines()[0]!;
  expect(moved).toBe(true);
  expect(lane.runs[0]!.attempts[0]).toMatchObject({ state: "running", completedAt: null });
  expect(lane.cursor?.stageId).toBe("plan");
});

test("a missing transcript keeps the recorded command until a process check clears it", async () => {
  const { h, at } = await reported("claude");
  const p = h.ports;
  const step = async () => {
    await tickPipelines([], p);
    return loadPipelines()[0]!.runs[0]!.attempts[0]!;
  };
  p.durableTurnEvidence = async () => ({ turn: "terminal", lastRecordAt: at + 2, message: null,
    backgroundTasks: [{ id: "worker", kind: "command", startedAt: at + 1, expiresAt: null }] });
  p.conversationHostProcess = async () => ({ state: "alive", pid: 42 });
  expect((await step()).backgroundWait?.tasks[0]?.id).toBe("worker");
  p.durableTurnEvidence = async () => null;
  p.conversationHostProcess = async () => ({ state: "gone", pid: 42 });
  let checked: readonly string[] = [];
  p.conversationBackgroundCommands = (_, ids) => { checked = ids; return new Map([["worker", 77]]); };
  expect((await step()).completedAt).toBeNull();
  expect(checked).toEqual(["worker"]);
  delete p.conversationBackgroundCommands;
  expect((await step()).backgroundWait?.tasks[0]?.id).toBe("worker");
  p.conversationBackgroundCommands = () => new Map();
  expect(await step()).toMatchObject({ state: "passed" });
});

async function withHelper(completed: boolean, outsideWindow = false) {
  const { h, at } = await reported("antigravity");
  const lane = loadPipelines()[0]!, parent = lane.runs[0]!.attempts[0]!, p = h.ports;
  if (completed) {
    Object.assign(lane, { state: "completed", cursor: null, taskIds: ["task"] });
    Object.assign(parent, { state: "passed", verdict: { status: "pass" }, completedAt: p.now() });
  }
  const addFinished = (index: number) => {
    const helper = adoptAttempt(lane, "plan", { sourceConversationId: parent.conversationId!, launchId: null,
      conversationId: "conversation_finished_" + index, agentPath: "/codex/finished-" + index + ".jsonl",
      sessionId: "finished-" + index, paneId: null, startedAt: p.now() })!;
    Object.assign(helper, { state: "passed", verdict: { status: "pass" }, completedAt: p.now() });
  };
  if (outsideWindow) for (let i = 0; i < 15; i++) addFinished(i);
  const child = adoptAttempt(lane, "plan", { sourceConversationId: parent.conversationId!, launchId: "late-helper",
    conversationId: "conversation_helper", agentPath: "/codex/helper.jsonl", sessionId: "helper",
    paneId: null, startedAt: p.now() })!;
  if (outsideWindow) addFinished(15);
  savePipelines([lane]);
  let now = at + 10_000, done = false;
  p.now = () => new Date(now).toISOString();
  p.stageHostResident = async () => !completed && !done;
  p.conversationAgentActive = async id => !completed && !done && id === child.conversationId;
  p.conversationHostProcess = async () => ({ state: completed || done ? "gone" : "alive", pid: 42 });
  p.durableTurnEvidence = async (_, file) => file === child.agentPath && !done
    ? completed ? null : { turn: "busy", message: null }
    : { turn: "terminal", message: { ts: now, text: PASS_TEXT } };
  const pass = async () => {
    now += 31_000;
    await tickPipelinesController([], p);
    await settlePipelineControllerJobs();
    return loadPipelines()[0]!;
  };
  return { pass, finish: () => { done = true; } };
}

test("a reported stage waits for an adopted helper and advances once after its terminal result", async () => {
  const { pass, finish } = await withHelper(false);
  const waiting = await pass();
  expect(waiting.runs[0]!.attempts.map(item => item.state)).toEqual(["running", "running"]);
  expect(waiting.runs[0]!.attempts[0]!.completedAt).toBeNull();
  expect(waiting.cursor?.stageId).toBe("plan");
  finish();
  const settled = await pass();
  expect(settled.runs[0]!.attempts.map(item => item.state)).toEqual(["passed", "passed"]);
  expect(settled.cursor?.stageId).toBe("build");
});

test("a helper beyond the 16 selected attempts fences its parent until the next window", async () => {
  const { pass, finish } = await withHelper(false, true);
  const first = await pass();
  expect(first.runs[0]!.attempts[0]!.completedAt).toBeNull();
  expect(first.runs[0]!.attempts[16]!.state).toBe("running");
  finish();
  expect((await pass()).cursor?.stageId).toBe("build");
});

test("retiring Git and reaping hosts leave a late historical result queued until consumed", async () => {
  const { pass, finish } = await withHelper(true);
  const db = new Database(statePath("state.sqlite"));
  const queued = () => db.query("SELECT row_key FROM pipeline_tick_work").all();
  try {
    for (let i = 0; i < 4; i++) await pass();
    expect(loadPipelines()[0]!.terminalReap?.settledAt).toBeTruthy();
    expect(queued()).toHaveLength(1);
    finish();
    expect((await pass()).runs[0]!.attempts.at(-1)?.state).toBe("passed");
    expect(queued()).toHaveLength(0);
  } finally { db.close(); }
});

test.each(["idle", "open", "outside"])("retry validates an %s Antigravity writer before stopping it", async scenario => {
  const { h, at } = await reported("antigravity");
  const p = h.ports, native = defaultPipelinePorts();
  const lane = loadPipelines()[0]!, a = lane.runs[0]!.attempts[0]!;
  const file = path.join(antigravityDefaultSessionsDir(), "retry-" + scenario, "events.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (type: string, offset: number) => JSON.stringify({ type, timestamp: new Date(at + offset).toISOString(),
    data: { stopReason: "end_turn" } }) + "\n";
  fs.writeFileSync(file, line("assistant.turn_end", 1));
  a.agentPath = file;
  a.report!.verdict = { status: "fail", findings: ["P1 — failed build"] };
  p.sourcePathAllowed = native.sourcePathAllowed;
  p.durableTurnEvidence = native.durableTurnEvidence;
  p.pathForConversation = id => id === a.conversationId ? file : null;
  p.conversationIdForPath = name => name === file ? a.conversationId : null;
  p.conversationHostProcess = async () => ({ state: "alive", pid: 42 });
  p.conversationDeliveryOutstanding = () => false;
  savePipelines([lane]);
  await tickPipelines([], p);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("failed");
  h.setConversationActive(null);
  if (scenario === "open") fs.appendFileSync(file, line("assistant.turn_start", 2));
  if (scenario === "outside") {
    const outside = path.join(process.env.TMPDIR!, "events.jsonl");
    fs.renameSync(file, outside);
    fs.symlinkSync(outside, file);
  }
  let stops = 0;
  p.stopSettledStageWriter = async () => {
    stops++;
    p.conversationHostProcess = async () => ({ state: "gone", pid: 42 });
    return { outcome: "stopped" };
  };
  p.spawnReceipt = launchId => ({ state: "completed", launchId, conversationId: a.conversationId!,
    "transcript": file, sessionId: a.sessionId, paneId: null });
  const result = await patchPipeline(lane.id, { action: "retry-stage" }, p);
  expect(stops).toBe(scenario === "idle" ? 1 : 0);
  if (scenario === "idle") expect(result.pipeline?.state).toBe("running");
  else expect(result.status).toBe(409);
});
