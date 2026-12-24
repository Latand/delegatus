import { expect, test, fs, path, spawn, harness, idleStageHostFixture, stopFixtureProcess, defaultPipelinePorts,
  patchPipeline, pipelineRevision, tickPipelines, loadPipelines, savePipelines, durableStageTurnEvidence, engineModule } from "./engine.fixture";
import type { PipelinePorts } from "./engine";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";

/*
 * How a stage comes back after a Delegatus restart. Each case replays one shape
 * recorded on 2026-12-24, when one restart stopped nine stages: the lane
 * waited on work that had ended with its host, gave a continuation one window
 * of three, dropped a report it already held, or refused the action its own
 * message named. The stage host is a real child process under a real registry,
 * so "gone" is process evidence and never a row's status.
 */

const WINDOW = 3 * 60_000;
const TASK = "bgtask001";

async function stage(options: { task?: string | null; closing?: string } = {}) {
  const h = harness();
  const f = await idleStageHostFixture(h);
  const lane = loadPipelines()[0]!;
  lane.runs[0]!.attempts[0]!.sessionId = f.key.sessionId;
  savePipelines([lane]);
  let wall = Date.parse(f.attempt.startedAt!) + 60_000;
  h.ports.now = () => new Date(wall).toISOString();
  const iso = (offset = 0) => new Date(wall + offset).toISOString();
  const records: Record<string, unknown>[] = [
    { type: "user", timestamp: iso(-50_000), message: { role: "user", content: "Finish the stage" } }];
  const write = (...rows: Record<string, unknown>[]) => {
    records.push(...rows);
    fs.writeFileSync(f.transcriptPath, records.map(row => JSON.stringify(row)).join("\n") + "\n");
  };
  const startTask = (offset: number, id = TASK) => write(
    { type: "assistant", timestamp: iso(offset), message: { role: "assistant", model: "claude-test", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: `use-${id}`, name: "Bash", input: { command: "check", run_in_background: true } }] } },
    { type: "user", timestamp: iso(offset + 20), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `use-${id}`,
      content: `Command running in background with ID: ${id}. You will be notified when it completes.` }] },
      toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: id } });
  const say = (text: string, offset = 0) => write({ type: "assistant", timestamp: iso(offset), message: { role: "assistant",
    model: "claude-test", stop_reason: "end_turn", content: [{ type: "text", text }] } });
  const prompt = (text: string, offset = 0) => write({ type: "user", timestamp: iso(offset), origin: { kind: "human" }, message: { role: "user", content: text } });
  if (options.task !== null) startTask(-40_000, options.task);
  say(options.closing ?? "The check runs in the background; I report when it completes.", -30_000);

  const production = defaultPipelinePorts();
  const revisions: Record<string, string> = {};
  const sends: Parameters<NonNullable<PipelinePorts["resumeSeveredTurn"]>>[0][] = [];
  const state = { cut: null as string | null, active: null as boolean | null, interrupted: "idle" as "idle" | "dead" | null,
    outstanding: false, completed: true, refuse: null as string | null, launchedAt: null as number | null };
  const ports: PipelinePorts = { ...h.ports,
    durableTurnEvidence: durableStageTurnEvidence,
    conversationRestartCut: () => state.cut ? { recordedAt: state.cut } : null,
    conversationAgentActive: async () => state.active,
    conversationTurnInterrupted: async () => state.interrupted,
    conversationOperatorStopped: async () => false,
    conversationDeliveryOutstanding: () => state.outstanding,
    conversationDeliveryCompleted: () => state.completed,
    conversationHostProcess: production.conversationHostProcess,
    conversationHostLaunchedAt: () => state.launchedAt,
    conversationGeneration: production.conversationGeneration,
    spawnReceipt: production.spawnReceipt,
    resumeSeveredTurn: async input => {
      if (input.continuationAllowed && !await input.continuationAllowed()) return false;
      if (state.refuse) { input.onRefused?.(state.refuse); return false; }
      sends.push(input);
      return true;
    },
    pathForConversation: () => f.transcriptPath,
    sourcePathAllowed: pathname => pathname === f.transcriptPath,
  };
  const now = () => ({ lane: loadPipelines()[0]!, attempt: loadPipelines()[0]!.runs[0]!.attempts.at(-1)!, attempts: loadPipelines()[0]!.runs[0]!.attempts.length });
  return { h, f, ports, state, sends, write, startTask, say, prompt, iso, now,
    advance: (ms: number) => { wall += ms; },
    tick: () => tickPipelines([], ports),
    killHost: () => stopFixtureProcess(f.child),
    report: (verdict: "pass" | "fail" = "pass", summary = "Work and checks completed") => engineModule.reportStageCompletion(
      { verdict, summary }, { kind: "agent", role: "builder", conversationId: f.attempt.conversationId! }, ports),
    // One key is one request: a repeat of it carries the revision it was first asked with.
    answer: (text: string, key = "answer-1") => patchPipeline(loadPipelines()[0]!.id, { action: "resolve-decision", expectedStageId: "build",
      expectedAttempt: loadPipelines()[0]!.runs[0]!.attempts.length, answer: text, clientRequestId: key,
      expectedRevision: revisions[key] ??= pipelineRevision(loadPipelines()[0]!) }, ports, { kind: "operator" }),
  };
}
type Stage = Awaited<ReturnType<typeof stage>>;

async function parkOnRestoreDeadline(s: Stage) {
  s.state.cut = s.iso();
  s.advance(1_000);
  s.state.refuse = "recipient is not ready for an idle continuation";
  for (let round = 0; round < 6 && s.now().lane.state === "running"; round++) { await s.tick(); s.advance(WINDOW); }
  s.state.refuse = null;
  expect(s.now().lane.state).toBe("needs_decision");
  expect(s.now().attempt).toMatchObject({ state: "needs_decision" });
}

// Shape 1: the turn had ended before the restart, waiting on a background task.
test("a background task of a host proven gone is over: the same conversation resumes at once and hears which task it lost", async () => {
  const s = await stage();
  try {
    await s.tick();
    expect(s.now().lane.stateDetail).toContain(`background task ${TASK}`);
    expect(s.sends).toEqual([]);

    await s.killHost();
    s.state.interrupted = "dead";
    s.advance(30_000);
    await s.tick();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0]).toMatchObject({ conversationId: s.f.attempt.conversationId, transcriptPath: s.f.transcriptPath });
    expect(s.sends[0]!.text).toContain(TASK);
    expect(s.now()).toMatchObject({ attempts: 1, lane: { state: "running" }, attempt: { state: "running" } });
    expect(s.now().attempt.backgroundWait).toBeUndefined();

    // One continuation, however often the controller looks.
    s.advance(20_000);
    await s.tick();
    expect(s.sends).toHaveLength(1);

    s.say("The check died with the restart; I ran it again and it passed.");
    s.advance(1_000);
    expect(await s.report()).toHaveProperty("report.verdict.status", "pass");
    s.say("Done.", 500);
    s.advance(1_000);
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, attempt: { verdict: { status: "pass" } } });
  } finally { await s.f.end(); }
});

test("a task started by the process that still runs keeps the stage waiting; one from the process before it does not", async () => {
  const s = await stage();
  try {
    s.state.launchedAt = Date.parse(s.iso(-55_000));
    await s.tick();
    s.advance(WINDOW);
    await s.tick();
    expect(s.sends).toEqual([]);
    expect(s.now().lane.stateDetail).toContain(`background task ${TASK}`);

    // The restarted Viewer restored the conversation idle in a new process.
    s.state.launchedAt = Date.parse(s.iso(-1_000));
    await s.tick();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0]!.text).toContain(TASK);
  } finally { await s.f.end(); }
});

test("a lane already parked on that wait runs again once its host is proven gone", async () => {
  const s = await stage();
  try {
    await s.tick();
    s.advance(61 * 60_000);
    await s.tick();
    expect(s.now().lane).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("exceeded 60 min") });
    s.advance(60_000);
    await s.tick();
    expect(s.now().lane.state).toBe("needs_decision");

    await s.killHost();
    s.state.interrupted = "dead";
    await s.tick();
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, lane: { state: "running" }, attempt: { state: "running", error: null } });
    expect(s.sends).toHaveLength(1);
  } finally { await s.f.end(); }
});

// Shape 2: the continuation could not be taken inside its first window.
test("a continuation nobody could take keeps its key through all three windows and is delivered once", async () => {
  const s = await stage({ task: null });
  try {
    s.state.cut = s.iso();
    s.advance(1_000);
    s.state.refuse = "recipient is not ready for an idle continuation";
    await s.tick();
    const key = s.now().attempt.restoreContinuation!.clientMessageId;
    s.advance(WINDOW);
    await s.tick();
    expect(s.now()).toMatchObject({ lane: { state: "running" }, attempt: { restoreContinuation: { count: 2, clientMessageId: key } } });
    s.state.refuse = null;
    s.advance(60_000);
    await s.tick();
    expect(s.sends.map(send => send.clientMessageId)).toEqual([key]);
    s.advance(60_000);
    await s.tick();
    expect(s.sends).toHaveLength(1);
  } finally { await s.f.end(); }
});

test("a stage its seat's message already resumed drops the unsent continuation and waits on its new task", async () => {
  const s = await stage();
  try {
    s.state.cut = s.iso();
    s.advance(1_000);
    s.state.refuse = "recipient is not ready for an idle continuation";
    await s.tick();
    s.advance(30_000);
    s.prompt("How far is the stage?");
    s.startTask(1_000, "bgtask002");
    s.say("I started the check again.", 2_000);
    s.state.launchedAt = Date.parse(s.iso(-10_000));
    s.advance(WINDOW);
    s.state.refuse = null;
    await s.tick();
    await s.tick();
    expect(s.sends).toEqual([]);
    expect(s.now()).toMatchObject({ attempts: 1, lane: { state: "running", stateDetail: expect.stringContaining("bgtask002") } });
    expect(s.now().attempt.restoreContinuation).toBeUndefined();
  } finally { await s.f.end(); }
});

test("an engine that outlived the Viewer and went idle is stopped, and its conversation continues", async () => {
  const s = await stage({ task: null });
  try {
    s.state.cut = s.iso();
    s.advance(1_000);
    let orphaned = true;
    let grace: number | null = Date.parse(s.iso(60_000));
    const stops: string[] = [];
    s.ports.conversationRestartSurvivor = () => orphaned;
    s.ports.stopOrphanedStageHost = async id => {
      stops.push(id);
      if (grace !== null) return { state: "grace", until: grace, detail: "background work" };
      orphaned = false;
      return { state: "stopped" };
    };
    s.state.active = false;
    s.state.interrupted = "dead";
    await s.tick();
    expect(s.now().lane).toMatchObject({ state: "running", stateDetail: expect.stringContaining(new Date(grace).toISOString()) });
    expect(s.sends).toEqual([]);
    grace = null;
    s.advance(61_000);
    await s.tick();
    await s.killHost();
    await s.tick();
    expect(stops.length).toBeGreaterThan(1);
    expect(s.sends).toHaveLength(1);
    expect(s.now().attempts).toBe(1);
  } finally { await s.f.end(); }
});

// Shape 3: the report was on record before the restart.
test("a filed report settles its stage when the host is gone, whatever the transcript was left at", async () => {
  const s = await stage({ task: null });
  try {
    expect(await s.report()).toHaveProperty("report.verdict.status", "pass");
    s.write({ type: "assistant", timestamp: s.iso(1_000), message: { role: "assistant", model: "claude-test", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "after-report", name: "Bash", input: { command: "git status" } }] } });
    s.advance(2_000);
    await s.tick();
    expect(s.now().attempt.verdict).toBeFalsy();

    await s.killHost();
    s.state.interrupted = "dead";
    const since = s.iso();
    s.ports.conversationHostUnavailableSince = async () => since;
    s.advance(10 * 60_000);
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, attempt: { verdict: { status: "pass" }, error: null } });
    expect(s.sends).toEqual([]);
  } finally { await s.f.end(); }
});

// Shape 4: the parked stage takes the actions its own message names.
test("a decision for a stage parked by a restart reaches its own conversation, and its report settles the same attempt", async () => {
  const s = await stage({ task: null });
  try {
    await parkOnRestoreDeadline(s);
    expect(s.now().lane.stateDetail).toContain("resolve-decision");
    const answered = await s.answer("Keep the smaller schema and finish.");
    expect(answered.error).toBeUndefined();
    expect(s.now()).toMatchObject({ attempts: 1, lane: { state: "running" }, attempt: { state: "running", error: null } });
    // The same request is a replay, never a second answer.
    expect(await s.answer("Keep the smaller schema and finish.")).toMatchObject({ replayed: true });
    await s.tick();
    await s.tick();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0]).toMatchObject({ conversationId: s.f.attempt.conversationId });
    expect(s.sends[0]!.text).toContain("Keep the smaller schema and finish.");

    s.advance(5_000);
    s.say("Finished with the smaller schema.");
    expect(await s.report()).toHaveProperty("report.verdict.status", "pass");
    s.advance(1_000);
    s.say("Done.");
    s.advance(1_000);
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, attempt: { verdict: { status: "pass" } } });
  } finally { await s.f.end(); }
});

test("an answer the conversation cannot take starts one fresh attempt with the answer and the last message", async () => {
  const s = await stage({ task: null, closing: "The parser is done; the exporter is half written." });
  try {
    await parkOnRestoreDeadline(s);
    await s.killHost();
    s.state.interrupted = "dead";
    expect((await s.answer("Use the new exporter.")).error).toBeUndefined();
    s.state.refuse = "the conversation cannot be resumed";
    for (let round = 0; round < 5 && s.now().attempts === 1; round++) { await s.tick(); s.advance(WINDOW); }
    const { lane, attempts } = s.now();
    expect(attempts).toBe(2);
    expect(lane.runs[0]!.attempts[0]!.completedAt).toBeTruthy();
    expect(lane.runs[0]!.attempts[1]!.input).toContain("Use the new exporter.");
    expect(lane.runs[0]!.attempts[1]!.input).toContain("the exporter is half written");
    expect(s.sends).toEqual([]);
  } finally { await s.f.end(); }
});

test("a message a parked stage took puts its lane back to work", async () => {
  const s = await stage({ task: null });
  try {
    await parkOnRestoreDeadline(s);
    await s.tick();
    expect(s.now().lane.state).toBe("needs_decision");
    s.advance(60_000);
    s.prompt("Go on, please.");
    s.state.active = true;
    s.state.interrupted = null;
    s.advance(1_000);
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, lane: { state: "running" }, attempt: { state: "running", error: null } });
  } finally { await s.f.end(); }
});

test("a current parked attempt settles on its own report, and a replaced one is refused with the way on", async () => {
  const s = await stage({ task: null });
  try {
    await parkOnRestoreDeadline(s);
    const lane = loadPipelines()[0]!;
    lane.runs[0]!.attempts[0]!.error = lane.stateDetail = "another reason the stage was parked";
    savePipelines([lane]);
    expect(await s.report()).toHaveProperty("report.verdict.status", "pass");
    expect(s.now()).toMatchObject({ lane: { state: "running" }, attempt: { state: "running" } });
  } finally { await s.f.end(); }
});

test("a refused decision names what works instead", async () => {
  const s = await stage({ task: null });
  try {
    const running = await s.answer("Go on.");
    expect(running).toMatchObject({ status: 409, error: expect.stringContaining(s.f.attempt.conversationId!) });
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    attempt.state = "failed";
    attempt.verdict = { status: "fail" };
    attempt.completedAt = s.iso();
    lane.state = "needs_decision";
    savePipelines([lane]);
    expect(await s.answer("Go on.", "answer-2")).toMatchObject({ status: 409, error: expect.stringContaining("retry-stage") });
  } finally { await s.f.end(); }
});

// Shape 5: the report was refused because the task still ran.
test("a report refused for a running task counts once that task is gone with its host", async () => {
  const s = await stage();
  try {
    expect(await s.report("pass", "Everything but the last check is done")).toMatchObject({ code: "STAGE_REPORT_BACKGROUND_TASK_RUNNING" });
    expect(s.now().attempt.report).toBeFalsy();
    s.say("I report again when the check completes.", 100);
    s.advance(1_000);
    await s.tick();
    expect(s.now().attempt.verdict).toBeFalsy();
    await s.killHost();
    s.state.interrupted = "dead";
    s.state.active = false;
    s.advance(1_000);
    await s.tick();
    expect(s.now()).toMatchObject({ attempts: 1, attempt: { verdict: { status: "pass" }, report: { summary: "Everything but the last check is done" } } });
    expect(s.sends).toEqual([]);
  } finally { await s.f.end(); }
});

test("a task that reported, or a message after the refusal, leaves the answer to the agent", async () => {
  const s = await stage();
  try {
    expect(await s.report()).toMatchObject({ code: "STAGE_REPORT_BACKGROUND_TASK_RUNNING" });
    s.advance(1_000);
    s.prompt("Hold the result until I read it.");
    s.say("Holding.", 500);
    s.advance(1_000);
    await s.killHost();
    s.state.interrupted = "dead";
    await s.tick();
    expect(s.now().attempt.verdict).toBeFalsy();
    expect(s.now().attempt.report).toBeFalsy();
    expect(s.sends).toHaveLength(1);
  } finally { await s.f.end(); }
});

/** The controller of a restarted Viewer: another process over the same state
    and registry, with the production readings of hosts and transcripts. Only
    the transport is replaced, by a file that records what it was asked. */
async function restartedController(s: Stage, wall: string) {
  const sent = path.join(path.dirname(s.f.transcriptPath), "sent.ndjson");
  const probe = path.join(path.dirname(s.f.transcriptPath), "restarted-controller.ts");
  const at = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  fs.writeFileSync(probe, `
    import fs from "node:fs";
    import { defaultPipelinePorts, tickPipelines } from ${at("./engine.ts")};
    import { loadPipelines } from ${at("./store.ts")};
    import { registerPipelineTick } from ${at("./controllerSignal.ts")};
    import { AgentRegistry, setAgentRegistryForTests } from ${at("../agent/registry.ts")};
    registerPipelineTick(async () => {});
    setAgentRegistryForTests(new AgentRegistry(${JSON.stringify(s.f.registry.filename)}, undefined, undefined, { sqliteMode: "off" }));
    const lane = loadPipelines()[0];
    const keys = () => fs.existsSync(${JSON.stringify(sent)}) ? fs.readFileSync(${JSON.stringify(sent)}, "utf8").trim().split("\\n") : [];
    const ports = { ...defaultPipelinePorts(), now: () => process.argv[2], monotonicNow: () => 0,
      worktreePresent: () => true, headCwd: () => lane.worktreeDir, sourcePathAllowed: () => true,
      accountExhausted: () => false, allowedAccountIds: () => null, conversationOutOfMemory: async () => null,
      conversationOperatorStopped: async () => false,
      conversationDeliveryCompleted: (id, key) => keys().includes(key), scheduleTick: () => {},
      resumeSeveredTurn: async input => {
        if (!await input.continuationAllowed()) return false;
        if (!keys().includes(input.clientMessageId)) fs.appendFileSync(${JSON.stringify(sent)}, input.clientMessageId + "\\n");
        return true;
      } };
    await tickPipelines([], ports);
    const current = loadPipelines()[0];
    console.log(JSON.stringify({ sent: keys(), state: current.state, detail: current.stateDetail, attempts: current.runs[0].attempts.length }));
    await (await import(${at("../links/taskPageWorker.ts")})).shutdownTaskPageWorker();
  `);
  const child = spawn(process.execPath, [probe, wall], { env: { ...process.env, LLV_STRUCTURED_HOSTS: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", chunk => { stdout += chunk; });
  child.stderr!.on("data", chunk => { stderr += chunk; });
  assertStateChildSuccess(await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }), stderr);
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as { sent: string[]; state: string; detail: string | null; attempts: number };
}

test("rehearsal: the host dies with the Viewer, and the controllers of two later boots continue the stage exactly once", async () => {
  const s = await stage();
  try {
    await s.tick();
    expect(s.now().lane.stateDetail).toContain("waiting: ");
    await s.killHost();
    s.advance(30_000);
    const first = await restartedController(s, s.iso());
    expect(first).toMatchObject({ state: "running", attempts: 1 });
    expect(first.sent).toHaveLength(1);
    s.advance(30_000);
    const second = await restartedController(s, s.iso());
    expect(second).toMatchObject({ state: "running", attempts: 1, sent: first.sent });
  } finally { await s.f.end(); }
});
