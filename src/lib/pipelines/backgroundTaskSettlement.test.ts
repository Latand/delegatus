import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { isolatedEnvironment } from "../../../scripts/local-gate";
import { projectPipelineEvents } from "../lifecycle/projector";
import { physical, custodyClock, writeEnvelope } from "../recordedChecks/wire";
import { publishGateRun } from "../runtime/gateCheckRecord";
import { cpuOwnerIdentity } from "../runtime/signalSandboxContext";
import { withoutInheritedGate } from "../testing/inheritedGateEnv";
import { ownFixtureTree, signalFixtureIdentity, stopFixtureTree } from "../testing/fixtureProcess";
import { captureProcessIdentity } from "../processIdentity";


/* Isolated state only: this suite drives the production pipeline controller
   over a store of its own and must never read or write the operator's. */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "llv-background-settlement-"));
process.env.LLV_STATE_DIR = path.join(ROOT, "state");
delete process.env.LLV_SIGNAL_SANDBOX;
const { createPipelineFromRequest, patchPipeline, reportStageCompletion, tickPipelines } = await import("./engine");
const { durableStageTurnEvidence } = await import("./durableEvidence");
const { loadPipelines, pipelineRevision, savePipelines } = await import("./store");
const { registerPipelineTick } = await import("./controllerSignal");
const { tickPipelinesController } = await import("./controllerPass");
const { AttemptTempStore } = await import("../runtime/attemptTempRetention");
type PipelinePorts = import("./engine").PipelinePorts;

/* A tick this suite did not ask for must never reach the real ports. */
registerPipelineTick(async () => {});

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
afterEach(() => setSystemTime());

const STAGE_CONVERSATION = "conversation_stage_bg";
const BASE_SHA = "9".repeat(40);
const STAGE_HEAD = "7".repeat(40);
const TASK_ID = "bqx7task1";
const MONITOR_ID = "bmx7mon1";
const agent = { kind: "agent", role: "builder", conversationId: STAGE_CONVERSATION } as const;

let transcript = "";
let fileSerial = 0;

beforeEach(() => {
  fileSerial += 1;
  transcript = path.join(ROOT, `stage-${fileSerial}.jsonl`);
  fs.writeFileSync(transcript, "");
});

function fenced(status: "pass" | "fail", finding?: string): string {
  const verdict = status === "pass"
    ? { status, findings: [], confidence: 0.9 }
    : { status, findings: [finding ?? "P1 — not finished"], confidence: 0.9 };
  return ["```json", JSON.stringify(verdict), "```"].join("\n");
}

/** Records in the shape Claude Code writes them, as read from the two stage
    transcripts behind #1441; every id and path here is invented. */
const records = {
  prompt(ts: number, text: string) {
    return { type: "user", timestamp: iso(ts), message: { role: "user", content: text } };
  },
  toolUse(ts: number, id: string, name: string, input: Record<string, unknown>) {
    return {
      type: "assistant",
      timestamp: iso(ts),
      message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] },
    };
  },
  toolResult(ts: number, id: string, text: string, toolUseResult: Record<string, unknown>) {
    return {
      type: "user",
      timestamp: iso(ts),
      message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content: text }] },
      toolUseResult,
    };
  },
  backgroundStart(ts: number, taskId = TASK_ID, toolUseId = "toolu_bg_start_1") {
    return [
      records.toolUse(ts, toolUseId, "Bash", { command: "bun run build", run_in_background: true }),
      records.toolResult(ts + 20, toolUseId, `Command running in background with ID: ${taskId}. You will be notified when it completes.`, {
        stdout: "",
        stderr: "",
        interrupted: false,
        backgroundTaskId: taskId,
      }),
    ];
  },
  monitorStart(ts: number, taskId = MONITOR_ID, toolUseId = "toolu_monitor_1") {
    return [
      records.toolUse(ts, toolUseId, "Monitor", { command: "until test -f done; do sleep 2; done", timeout_ms: 600_000 }),
      records.toolResult(ts + 10, toolUseId, `Monitor started (task ${taskId}, expires in 10m unless the source ends first).`, {
        taskId,
        timeoutMs: 600_000,
        persistent: false,
      }),
    ];
  },
  notification(ts: number, taskId: string, status: string | null, toolUseId = "toolu_bg_start_1") {
    const body = [
      "<task-notification>",
      `<task-id>${taskId}</task-id>`,
      `<tool-use-id>${toolUseId}</tool-use-id>`,
      ...(status ? [`<status>${status}</status>`] : []),
      `<summary>${status ? "Background command completed" : "Monitor event: \"build\""}</summary>`,
      "</task-notification>",
    ].join("\n");
    return [
      { type: "queue-operation", operation: "enqueue", timestamp: iso(ts), content: body },
      { type: "queue-operation", operation: "dequeue", timestamp: iso(ts + 5) },
      { type: "user", timestamp: iso(ts + 10), message: { role: "user", content: body } },
    ];
  },
  monitorExpiry(ts: number, taskId = MONITOR_ID, toolUseId = "toolu_monitor_1") {
    const body = [
      "<task-notification>",
      `<task-id>${taskId}</task-id>`,
      `<tool-use-id>${toolUseId}</tool-use-id>`,
      "<summary>[Monitor expired after 5m with no events delivered]</summary>",
      "</task-notification>",
    ].join("\n");
    return [
      { type: "queue-operation", operation: "enqueue", timestamp: iso(ts), content: body },
      { type: "queue-operation", operation: "dequeue", timestamp: iso(ts + 5) },
      { type: "user", timestamp: iso(ts + 10), message: { role: "user", content: body } },
    ];
  },
  /** After a restart the harness reports every task the previous process
      left without a record in one notification: several ids, one status, and
      a scan marker that names no task. */
  orphanNotification(ts: number, taskIds: readonly string[]) {
    const body = [
      "<task-notification>",
      ...taskIds.map((id) => `<task-id>${id}</task-id>`),
      "<task-id>__orphan_summary__:shell</task-id>",
      "<status>stopped</status>",
      `<summary>${taskIds.length} background shell command task(s) from the previous session have no completion record. They have been marked stopped. Task ids: ${taskIds.join(", ")}.</summary>`,
      "</task-notification>",
    ].join("\n");
    return [
      { type: "queue-operation", operation: "enqueue", timestamp: iso(ts), content: body },
      { type: "queue-operation", operation: "dequeue", timestamp: iso(ts + 5) },
      { type: "user", timestamp: iso(ts + 10), message: { role: "user", content: body } },
    ];
  },
  endTurn(ts: number, text: string) {
    return {
      type: "assistant",
      timestamp: iso(ts),
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] },
    };
  },
};

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

function append(...lines: Array<Record<string, unknown> | Array<Record<string, unknown>>>): void {
  fs.appendFileSync(transcript, lines.flat().map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function harness(forge = true) {
  let wall = Date.parse("2026-09-19T12:15:00.000Z");
  const requests: string[] = [];
  const stops: string[] = [];
  const commands: string[] = [];
  let head = BASE_SHA;
  let spawns = 0;
  const ports: PipelinePorts = {
    exec: (rawCommand, rawArgs) => {
      commands.push([rawCommand, ...rawArgs].join(" "));
      const args = rawCommand === "timeout" ? rawArgs.slice(rawArgs.indexOf("git") + 1) : rawArgs;
      if (rawCommand === "gh" && forge) {
        const pr = { number: 1, state: "OPEN", headRefName: loadPipelines()[0]!.branch,
          baseRefName: "main", headRefOid: head, isCrossRepository: false };
        return { code: 0, stdout: JSON.stringify(args[1] === "list" ? [pr] : pr), stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") return { code: 0, stdout: `${BASE_SHA}\n`, stderr: "" };
      if (args[0] === "branch") return { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "remote" && args[1] === "get-url") return { code: 0, stdout: forge ? "https://github.com/example/project.git\n" : "git@example.invalid:owner/repo.git\n", stderr: "" };
      if (args.length === 1 && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
      if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
        const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
        if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
      }
      if (args[0] === "ls-remote") {
        return { code: 0, stdout: `${head}\trefs/heads/${loadPipelines()[0]?.branch ?? "pipeline/test"}\n`, stderr: "" };
      }
      if (args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({
      ok: true,
      repoDir,
      gitCommonDir: path.join(repoDir, ".git"),
      worktreeParent: path.dirname(repoDir),
    }),
    roleLookup: () => ({ engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: "Builder guidance" }),
    spawnAgent: async (_input, onReserved) => {
      spawns += 1;
      onReserved({ launchId: `launch-${spawns}`, conversationId: STAGE_CONVERSATION, accountId: "default" });
      return {
        launchId: `launch-${spawns}`,
        conversationId: STAGE_CONVERSATION,
        sessionId: `session-${spawns}`,
        /* Quoted so the publication gate does not read the key as a transcript line. */
        "transcript": transcript,
        paneId: null,
        accountId: "default",
      };
    },
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    paneAgentAlive: async () => false,
    stopStageAgent: async (target) => {
      stops.push(`${target.stageId}:${target.attempt}`);
      return { outcome: "not-running" };
    },
    stopStagePane: async () => ({ outcome: "not-running" }),
    stageHostResident: async () => true,
    monotonicNow: () => wall,
    worktreePresent: () => true,
    /* A finished structured agent is hosted and idle, and the runtime ledger
       answers null for it: only the transcript says how the turn stands. */
    conversationAgentActive: async () => null,
    runtimeHostEpoch: async () => 1_020,
    conversationDeliveryOutstanding: () => false,
    transcriptPresent: () => true,
    resumeSeveredTurn: async (input) => {
      requests.push(input.text);
      return true;
    },
    /* The production reader over the real transcript file. */
    durableTurnEvidence: durableStageTurnEvidence,
    headCwd: () => loadPipelines()[0]?.worktreeDir ?? null,
    lastMessage: () => null,
    pathForConversation: (id) => id === STAGE_CONVERSATION ? transcript : null,
    conversationGeneration: () => ({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: transcript }),
    sourcePathAllowed: (pathname) => pathname.endsWith(".jsonl"),
    conversationIdForPath: (pathname) => pathname === transcript
      ? STAGE_CONVERSATION
      : pathname === "/claude/creator.jsonl" ? "conversation_creator" : null,
    pipelineAdoptionCandidates: () => [],
    patchFlow: () => ({}),
    closeFlow: async () => {},
    getFlow: () => null,
    projectForCwd: () => "viewer",
    now: () => new Date(wall).toISOString(),
  };
  return {
    ports,
    requests,
    stops,
    commands,
    now: () => wall,
    advance: (milliseconds: number) => { wall += milliseconds; },
    setHead: (sha: string) => { head = sha; },
  };
}

/** A pipeline whose one stage is running on a pane-less structured host. */
async function runningStage(h: ReturnType<typeof harness>, withReview = false) {
  savePipelines([]);
  const created = await createPipelineFromRequest({
    task: "Finish the lane",
    spec: "AC1",
    repoDir: "/repo",
    src: "/claude/creator.jsonl",
    stages: [
      { id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", prompt: "Build", next: withReview ? "review" : null },
      ...(withReview ? [{ id: "review", kind: "run", role: { roleId: "reviewer" }, access: "read-only", prompt: "Review", next: null }] : []),
    ],
  } as never, h.ports);
  if (!created.pipeline) throw new Error(created.error);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines()[0]!;
  expect(running.runs[0]!.attempts[0]).toMatchObject({ state: "running", paneId: null, conversationId: STAGE_CONVERSATION });
  append(records.prompt(h.now() + 1_000, "Build"));
  return running;
}

/** Ticks the way the controller does across a wait: many passes, time moving. */
async function tickAcross(h: ReturnType<typeof harness>, totalMs: number, stepMs = 30_000) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    h.advance(stepMs);
    await tickPipelines([], h.ports);
  }
}

function attempt() {
  return loadPipelines()[0]!.runs[0]!.attempts[0]!;
}

async function backgroundPark(h: ReturnType<typeof harness>) {
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting for the check."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  h.advance(61 * 60_000);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("needs_decision");
}

test("a turn that ends on a fenced fail while its background task runs stays open, and the verdict after the notification settles it", async () => {
  const h = harness();
  await runningStage(h);

  /* The 14b93cd8 shape: the capture starts in the background and the turn
     ends on an interim fail. */
  append(
    records.backgroundStart(h.now() + 2_000),
    records.endTurn(h.now() + 3_000, `The capture is still running.\n\n${fenced("fail", "P1 — not finished: the capture is still running")}`),
  );
  await tickAcross(h, 10 * 60_000);

  const waiting = loadPipelines()[0]!;
  expect(attempt().state).toBe("running");
  expect(attempt().verdict ?? null).toBeNull();
  expect(attempt().completedAt ?? null).toBeNull();
  expect(attempt().backgroundWait?.tasks).toEqual([{ id: TASK_ID, kind: "command" }]);
  expect(waiting.state).toBe("running");
  expect(waiting.stateDetail).toStartWith(`waiting: background task ${TASK_ID}`);
  /* Nothing asked the agent for a verdict, no recovery check was spent and no
     host was stopped while it waited. */
  expect(h.requests).toEqual([]);
  expect(attempt().verdictRecovery).toBeUndefined();
  expect(h.stops).toEqual([]);

  /* The harness re-invokes the agent with the task notification, and the turn
     it starts files the stage's real answer. */
  h.setHead(STAGE_HEAD);
  append(
    records.notification(h.now() + 1_000, TASK_ID, "completed"),
    records.endTurn(h.now() + 5_000, `The capture passed.\n\n${fenced("pass")}`),
  );
  h.advance(10_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  const settled = loadPipelines()[0]!;
  expect(attempt().state).toBe("passed");
  expect(attempt().verdict).toMatchObject({ status: "pass" });
  expect(attempt().backgroundWait).toBeUndefined();
  expect(settled.stateDetail ?? "").not.toStartWith("waiting: ");
});

test("a background task that never reports parks the lane at the deadline, naming it, and stops nothing", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.backgroundStart(h.now() + 2_000),
    records.endTurn(h.now() + 3_000, "The bench is running in the background; I'll pick up the table when it completes."),
  );
  await tickAcross(h, 59 * 60_000, 60_000);
  expect(attempt().state).toBe("running");
  expect(loadPipelines()[0]!.state).toBe("running");

  await tickAcross(h, 2 * 60_000, 60_000);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain(`background task ${TASK_ID}`);
  expect(parked.stateDetail).toContain("exceeded 60 min");
  expect(parked.stateDetail).toContain("waiting for the agent's stage_report");
  expect(parked.stateDetail).toContain("the same live generation can still report and resume this attempt");
  expect(attempt().error).toBe(parked.stateDetail!);
  /* The park stamps no completion, so the terminal-host reaper leaves the
     agent and its task alone. */
  expect(attempt().completedAt ?? null).toBeNull();
  expect(h.stops).toEqual([]);
  expect(h.requests).toEqual([]);
});

test("a background-bound park accepts its own agent's later report and settles the original attempt", async () => {
  const h = harness(true);
  await runningStage(h, true);
  await backgroundPark(h);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(attempt().completedAt ?? null).toBeNull();
  expect(h.stops).toEqual([]);
  const before = loadPipelines();
  const unfinished = await reportStageCompletion({ verdict: "pass", summary: "Still waiting." }, agent, h.ports);
  expect(unfinished.code).toBe("STAGE_REPORT_BACKGROUND_TASK_RUNNING");
  // The refused report is kept aside; the lane, its park and its journal stay as they were.
  expect(attempt().refusedReport).toMatchObject({ verdict: { status: "pass" }, summary: "Still waiting." });
  const kept = loadPipelines();
  delete kept[0]!.runs[0]!.attempts[0]!.refusedReport;
  expect(kept).toEqual(before);

  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  h.setHead(STAGE_HEAD);
  const accepted = await reportStageCompletion({ verdict: "pass", summary: "The check finished." }, agent, h.ports);
  expect(accepted.error).toBeUndefined();
  expect(accepted.report?.verdict.status).toBe("pass");
  append(records.endTurn(h.now() + 1_000, "The check finished."));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("passed");
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(attempt().backgroundWait).toBeUndefined();
  expect(loadPipelines()[0]!.cursor?.stageId).toBe("review");
  expect(loadPipelines()[0]!.publishedCommit).toBe(STAGE_HEAD);
  expect(loadPipelines()[0]!.delivery?.target.pr).toBe(1);
});

test.each(["skipped", "retried", "superseded", "closed", "settled", "wrong-conversation", "new-generation", "stale-receipt"] as const)(
  "a background-bound report keeps %s fenced and records nothing", async (scenario) => {
    const h = harness();
    await runningStage(h);
    await backgroundPark(h);
    append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
    h.advance(2_000);
    const pipelines = loadPipelines();
    const pipeline = pipelines[0]!;
    const original = pipeline.runs[0]!.attempts[0]!;
    if (scenario === "skipped") original.state = "skipped";
    if (scenario === "retried") pipeline.runs[0]!.attempts.push({ ...original, n: 2, state: "running", conversationId: "conversation_replacement" });
    if (scenario === "superseded") original.historical = true;
    if (scenario === "closed") { pipeline.state = "closed"; pipeline.cursor = null; pipeline.closedAt = h.ports.now(); }
    if (scenario === "settled") { original.verdict = { status: "fail" }; original.completedAt = h.ports.now(); }
    if (scenario === "new-generation") h.ports.conversationGeneration = () => ({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-2", agentPath: transcript });
    if (scenario === "stale-receipt") h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1", conversationId: STAGE_CONVERSATION, sessionId: "session-1", transcript, paneId: null, accountId: "default", currentGeneration: false });
    savePipelines(pipelines);
    const before = loadPipelines();
    const commandCount = h.commands.length;
    const refused = await reportStageCompletion({ verdict: "pass", summary: "Finished." },
      scenario === "wrong-conversation" ? { ...agent, conversationId: "conversation_stranger" } : agent, h.ports);
    expect(refused.code).toBe(scenario === "wrong-conversation" || scenario === "superseded" ? "STAGE_REPORT_NOT_AN_ATTEMPT" : "STAGE_REPORT_SETTLED");
    expect(refused.report).toBeUndefined();
    expect(loadPipelines()).toEqual(before);
    expect(h.commands).toHaveLength(commandCount);
    expect(h.requests).toEqual([]);
    expect(h.stops).toEqual([]);
  },
);

test("a legacy background park remains reportable after its persisted record is reloaded", async () => {
  const h = harness();
  await runningStage(h);
  await backgroundPark(h);
  const pipelines = loadPipelines();
  const original = pipelines[0]!.runs[0]!.attempts[0]!;
  original.error = original.error!.split("; waiting for the agent's stage_report")[0]!;
  pipelines[0]!.stateDetail = original.error;
  savePipelines(pipelines);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  expect((await reportStageCompletion({ verdict: "pass", summary: "Finished." }, agent, h.ports)).report?.verdict.status).toBe("pass");
  expect(attempt().state).toBe("running");
});

test("a generation changed during the report's transcript read refuses without reopening the parked attempt", async () => {
  const h = harness();
  await runningStage(h);
  await backgroundPark(h);
  const before = loadPipelines();
  h.ports.durableTurnEvidence = async () => {
    h.ports.conversationGeneration = () => null;
    return null;
  };
  const refused = await reportStageCompletion({ verdict: "pass", summary: "Finished." }, agent, h.ports);
  expect(refused.code).toBe("STAGE_REPORT_SETTLED");
  expect(loadPipelines()).toEqual(before);
});

test("an idle agent after a recorded task completion says it waits for the next turn and report", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.stateDetail).toStartWith("waiting: background work has ended; waiting for the agent's next turn and stage_report");
  expect(attempt().verdictRecovery).toBeUndefined();
  expect(attempt().backgroundWait?.tasks).toEqual([]);
  expect(h.requests).toEqual([]);
});

test("an agent that takes no turn after its background work ended parks the lane, and its later report still settles", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  await tickAcross(h, 59 * 60_000, 60_000);
  expect(loadPipelines()[0]!.state).toBe("running");
  await tickAcross(h, 3 * 60_000, 60_000);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(attempt().completedAt ?? null).toBeNull();
  expect(h.stops).toEqual([]);

  h.setHead(STAGE_HEAD);
  expect((await reportStageCompletion({ verdict: "pass", summary: "The check finished." }, agent, h.ports)).report?.verdict.status).toBe("pass");
  append(records.endTurn(h.now() + 1_000, "The check finished."));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  expect(attempt().verdict?.status).toBe("pass");
});

/** The incident's shape: two commands in the background, the first notice as
    an ordinary prompt, a compaction, then the second notice queued into the
    turn that files the report. */
function compactedWait(now: number) {
  const second = "bqx7task2";
  const queued = records.notification(now + 60_000, second, "completed", "toolu_bg_start_2")[2] as { message: { content: string } };
  return {
    open: [records.backgroundStart(now + 1_000), records.backgroundStart(now + 2_000, second, "toolu_bg_start_2"),
      records.endTurn(now + 3_000, "Both checks are running.")],
    firstNotice: [records.notification(now + 30_000, TASK_ID, "completed"),
      { type: "system", subtype: "compact_boundary", timestamp: iso(now + 40_000), content: "Conversation compacted", compactMetadata: { trigger: "auto", preTokens: 150_000 } },
      { type: "user", timestamp: iso(now + 40_001), isCompactSummary: true, isVisibleInTranscriptOnly: true,
        message: { role: "user", content: `The first check passed; ${second} is still running.` } },
      records.toolUse(now + 50_000, "toolu_read", "Read", { file_path: "notes.md" }),
      records.toolResult(now + 50_100, "toolu_read", "notes", {})],
    finish: [{ type: "queue-operation", operation: "enqueue", timestamp: iso(now + 60_000), content: queued.message.content },
      { type: "queue-operation", operation: "remove", timestamp: iso(now + 60_100) },
      { type: "attachment", timestamp: iso(now + 60_100), attachment: { type: "queued_command", prompt: queued.message.content, commandMode: "task-notification" } },
      records.toolUse(now + 61_000, "toolu_report", "mcp__viewer__stage_report", { verdict: "pass" })],
    end: [records.toolResult(now + 63_000, "toolu_report", "recorded", {}), records.endTurn(now + 64_000, "Both checks passed.")],
  };
}

test.each([["before", 60_000], ["long after", 90 * 60_000]] as const)(
  "a stage whose compacted transcript heard both tasks end settles on its report when the lane is next read %s the wait's deadline", async (_when, late) => {
    const h = harness();
    await runningStage(h);
    const shape = compactedWait(h.now());
    append(...shape.open);
    h.advance(10_000);
    await tickPipelines([], h.ports);
    expect(attempt().backgroundWait?.tasks).toHaveLength(2);
    append(...shape.firstNotice);
    h.advance(45_000);
    await tickPipelines([], h.ports);
    expect(attempt().state).toBe("running");
    append(...shape.finish);
    h.advance(7_000);
    h.setHead(STAGE_HEAD);
    expect((await reportStageCompletion({ verdict: "pass", summary: "Both checks passed." }, agent, h.ports)).report?.verdict.status).toBe("pass");
    append(...shape.end);
    // No pass has looked at the lane since the wait was written.
    h.advance(late);
    await tickPipelines([], h.ports);
    expect(attempt().verdict?.status).toBe("pass");
    expect(attempt().backgroundWait).toBeUndefined();
  });

test.each(["unreadable transcript", "stale open-turn scan"] as const)("an expired wait moves the lane past an %s", async (obstacle) => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting for the check."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  const scan = obstacle === "stale open-turn scan"
    ? [{ path: transcript, root: "claude-projects", name: path.basename(transcript), project: "viewer", title: "stage", engine: "claude", kind: "session",
        fmt: "claude", parent: null, mtime: 1, size: 1, activity: "live", activityReason: "jsonl_turn_open", proc: null, pid: null, model: null,
        pendingQuestion: null, waitingInput: null } as never]
    : [];
  if (obstacle === "unreadable transcript") h.ports.durableTurnEvidence = async () => null;
  h.advance(30 * 60_000);
  await tickPipelines(scan, h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  h.advance(31 * 60_000);
  await tickPipelines(scan, h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(attempt().completedAt ?? null).toBeNull();
  expect(h.stops).toEqual([]);

  /* The same agent can still finish: its report reopens the attempt. */
  h.ports.durableTurnEvidence = durableStageTurnEvidence;
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  expect((await reportStageCompletion({ verdict: "pass", summary: "Finished." }, agent, h.ports)).report?.verdict.status).toBe("pass");
  expect(attempt().state).toBe("running");
});

test("the controller's next visit to a waiting lane is its wait's deadline, and that visit parks it", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  h.advance(10_000);
  await tickPipelinesController([], h.ports);
  const until = Date.parse(attempt().backgroundWait!.until);
  h.advance(until - h.now() - 5_000);
  await tickPipelinesController([], h.ports);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
  try { expect(db.query("SELECT due_at,dirty FROM pipeline_tick_work").all()).toEqual([{ due_at: until, dirty: 0 }]); }
  finally { db.close(); }
  h.advance(5_000);
  await tickPipelinesController([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
});

test("one unreadable read at an expired wait does not park work a second read can see", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"), records.toolUse(h.now() + 3_000, "toolu_next", "Read", { file_path: "notes.md" }));
  let reads = 0;
  h.ports.durableTurnEvidence = async (...args) => ++reads === 1 ? null : durableStageTurnEvidence(...args);
  h.advance(61 * 60_000);
  await tickPipelines([], h.ports);
  expect(reads).toBeGreaterThan(1);
  expect(loadPipelines()[0]!.state).toBe("running");
});

test("an expired wait never settles or parks an agent the scan and transcript both show at work", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  h.advance(10_000);
  await tickPipelines([], h.ports);
  h.advance(61 * 60_000);
  append(records.notification(h.now() - 20_000, TASK_ID, "completed"),
    records.endTurn(h.now() - 15_000, fenced("pass")), records.prompt(h.now() - 10_000, "One more check"),
    records.toolUse(h.now() - 5_000, "toolu_next", "Read", { file_path: "notes.md" }));
  await tickPipelines([], h.ports);
  expect(attempt()).toMatchObject({ state: "running" });
  expect(attempt().verdict ?? null).toBeNull();
});

test("the generation is checked again after resolving the parked report under the mutation lease", async () => {
  const h = harness();
  await runningStage(h);
  await backgroundPark(h);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  const before = loadPipelines();
  const generation = h.ports.conversationGeneration!;
  let reads = 0;
  h.ports.conversationGeneration = id => ++reads < 3 ? generation(id) : null;
  const refused = await reportStageCompletion({ verdict: "pass", summary: "Finished." }, agent, h.ports);
  expect(refused.code).toBe("STAGE_REPORT_CHANGED");
  expect(loadPipelines()).toEqual(before);
});

test("a completion enqueued in the transcript names the notification still owed to the idle agent", async () => {
  const h = harness();
  await runningStage(h);
  append(records.backgroundStart(h.now() + 2_000), records.endTurn(h.now() + 3_000, "Waiting."));
  append(records.notification(h.now() + 4_000, TASK_ID, "completed")[0]!);
  h.advance(10_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.stateDetail).toStartWith(`waiting: background task ${TASK_ID}; waiting for its completion notification;`);
  expect(attempt().state).toBe("running");
  expect(h.requests).toEqual([]);
});

test("a persistent monitor the agent keeps answering parks the lane at the whole-wait bound, naming it, and stops nothing", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.toolUse(h.now() + 2_000, "toolu_monitor_p", "Monitor", { command: "tail -f build.log", persistent: true }),
    records.toolResult(h.now() + 2_010, "toolu_monitor_p", `Monitor started (task ${MONITOR_ID}, persistent).`, {
      taskId: MONITOR_ID,
      timeoutMs: 600_000,
      persistent: true,
    }),
    records.endTurn(h.now() + 3_000, "Watching the log."),
  );
  /* An event every ten minutes re-invokes the agent, so the transcript is
     never silent for the hour the silence bound needs. */
  for (let elapsed = 0; elapsed < 3 * 60 + 50; elapsed += 10) {
    append(
      records.notification(h.now() + 1_000, MONITOR_ID, null, "toolu_monitor_p"),
      records.endTurn(h.now() + 2_000, "Another line; still watching."),
    );
    await tickAcross(h, 10 * 60_000, 5 * 60_000);
    expect(loadPipelines()[0]!.state).toBe("running");
  }
  append(
    records.notification(h.now() + 1_000, MONITOR_ID, null, "toolu_monitor_p"),
    records.endTurn(h.now() + 2_000, "Another line; still watching."),
  );
  await tickAcross(h, 20 * 60_000, 5 * 60_000);

  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain(`monitor ${MONITOR_ID}`);
  expect(parked.stateDetail).toContain("exceeded 4 h in all");
  expect(attempt().completedAt ?? null).toBeNull();
  expect(h.stops).toEqual([]);
  expect(h.requests).toEqual([]);
  append(records.notification(h.now() + 1_000, MONITOR_ID, "completed", "toolu_monitor_p"));
  h.advance(2_000);
  expect((await reportStageCompletion({ verdict: "pass", summary: "The monitor finished." }, agent, h.ports)).report?.verdict.status).toBe("pass");
  append(records.endTurn(h.now() + 1_000, "The monitor finished."));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  expect(attempt().verdict?.status).toBe("pass");
  expect(attempt().backgroundWait).toBeUndefined();
});

test("one orphan notification after a restart ends every task it lists, and the stage reports and settles", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.backgroundStart(h.now() + 2_000, "bqx7orph1", "toolu_bg_o1"),
    records.backgroundStart(h.now() + 3_000, "bqx7orph2", "toolu_bg_o2"),
    records.backgroundStart(h.now() + 4_000, "bqx7orph3", "toolu_bg_o3"),
    records.endTurn(h.now() + 5_000, "Three checks are running in the background."),
  );
  await tickAcross(h, 60_000);
  expect(attempt().state).toBe("running");
  expect(attempt().backgroundWait?.tasks.map((task) => task.id)).toEqual(["bqx7orph1", "bqx7orph2", "bqx7orph3"]);
  const refused = await reportStageCompletion({ verdict: "pass", summary: "done" }, agent, h.ports);
  expect(refused.code).toBe("STAGE_REPORT_BACKGROUND_TASK_RUNNING");

  /* The process restarted; the new one reports all three as stopped at once. */
  h.setHead(STAGE_HEAD);
  append(records.orphanNotification(h.now() + 1_000, ["bqx7orph1", "bqx7orph2", "bqx7orph3"]));
  h.advance(2_000);
  const accepted = await reportStageCompletion({ verdict: "pass", summary: "the checks passed before the restart" }, agent, h.ports);
  expect(accepted.code).toBeUndefined();
  expect(accepted.report?.verdict).toMatchObject({ status: "pass" });

  append(records.endTurn(h.now() + 1_000, "Done."));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("passed");
  expect(attempt().backgroundWait).toBeUndefined();
});

test("a turn with no background task settles on its first end exactly as before", async () => {
  const h = harness();
  await runningStage(h);

  append(records.endTurn(h.now() + 3_000, `Not finished.\n\n${fenced("fail", "P1 — the build is red")}`));
  h.advance(5_000);
  await tickPipelines([], h.ports);

  expect(attempt().state).toBe("failed");
  expect(attempt().verdict).toMatchObject({ status: "fail" });
  expect(attempt().backgroundWait).toBeUndefined();
});

test("a background task that already reported inside the turn does not hold it", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.backgroundStart(h.now() + 2_000),
    records.notification(h.now() + 3_000, TASK_ID, "completed"),
    records.endTurn(h.now() + 5_000, `Red.\n\n${fenced("fail", "P1 — the build is red")}`),
  );
  h.advance(10_000);
  await tickPipelines([], h.ports);

  expect(attempt().state).toBe("failed");
});

test("a monitor holds the stage through its event notices and releases it on its terminal one", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.monitorStart(h.now() + 2_000),
    records.endTurn(h.now() + 3_000, `Watching the build.\n\n${fenced("fail", "P1 — waiting on the build")}`),
  );
  await tickAcross(h, 60_000);
  expect(attempt().state).toBe("running");
  expect(loadPipelines()[0]!.stateDetail).toStartWith(`waiting: monitor ${MONITOR_ID}`);

  /* An event notice carries no status: the monitor is still watching. */
  append(
    records.notification(h.now() + 1_000, MONITOR_ID, null, "toolu_monitor_1"),
    records.endTurn(h.now() + 3_000, `Half the checks passed.\n\n${fenced("fail", "P1 — still waiting")}`),
  );
  await tickAcross(h, 60_000);
  expect(attempt().state).toBe("running");

  h.setHead(STAGE_HEAD);
  append(
    records.notification(h.now() + 1_000, MONITOR_ID, "completed", "toolu_monitor_1"),
    records.endTurn(h.now() + 3_000, `All checks passed.\n\n${fenced("pass")}`),
  );
  h.advance(5_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("passed");
});

test("stage_report accepts after its monitor expires while the watched source remains alive", async () => {
  const h = harness();
  await runningStage(h);

  append(records.monitorStart(h.now() + 2_000));
  h.advance(3_000);
  const refused = await reportStageCompletion({ verdict: "pass", summary: "the source is still running" }, agent, h.ports);
  expect(refused.code).toBe("STAGE_REPORT_BACKGROUND_TASK_RUNNING");

  /* The Monitor lifetime ends here; this does not claim its command/source
     ended, so a separate live monitor would still hold the same stage. */
  append(records.monitorExpiry(h.now() + 300_000));
  h.advance(300_020);
  const accepted = await reportStageCompletion({ verdict: "pass", summary: "the watch expired" }, agent, h.ports);
  expect(accepted.code).toBeUndefined();
  expect(accepted.report?.verdict).toMatchObject({ status: "pass" });
});

test("stage_report's production reader retires only the monitor named by a text-only TaskStop miss", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.monitorStart(h.now() + 2_000, "bm-old", "toolu_monitor_old"),
    records.monitorStart(h.now() + 2_100, "bm-live", "toolu_monitor_live"),
    records.toolUse(h.now() + 3_000, "toolu_stop_old", "TaskStop", { task_id: "bm-old" }),
    {
      type: "user", timestamp: iso(h.now() + 3_010),
      message: { role: "user", content: [{ tool_use_id: "toolu_stop_old", type: "tool_result", content: "<tool_use_error>No task found with ID: bm-old</tool_use_error>" }] },
      toolUseResult: "No task found with ID: bm-old",
    },
  );
  h.advance(5_000);
  const stillLive = await reportStageCompletion({ verdict: "pass", summary: "the old watch was already gone" }, agent, h.ports);
  expect(stillLive.code).toBe("STAGE_REPORT_BACKGROUND_TASK_RUNNING");
  expect(stillLive.error).toContain("monitor bm-live");
  expect(stillLive.error).not.toContain("monitor bm-old");

  append(
    records.toolUse(h.now() + 1_000, "toolu_stop_live", "TaskStop", { task_id: "bm-live" }),
    {
      type: "user", timestamp: iso(h.now() + 1_010),
      message: { role: "user", content: [{ tool_use_id: "toolu_stop_live", type: "tool_result", content: "<tool_use_error>No task found with ID: bm-live</tool_use_error>" }] },
      toolUseResult: "No task found with ID: bm-live",
    },
  );
  h.advance(2_000);
  const accepted = await reportStageCompletion({ verdict: "pass", summary: "both watches are terminal" }, agent, h.ports);
  expect(accepted.code).toBeUndefined();
  expect(accepted.report?.verdict).toMatchObject({ status: "pass" });
});

test("stage_report refuses a verdict while a background task runs, records nothing, and accepts it once the task reports", async () => {
  const h = harness();
  await runningStage(h);

  append(records.backgroundStart(h.now() + 2_000));
  h.advance(3_000);
  const refused = await reportStageCompletion({ verdict: "fail", summary: "the capture is still running" }, agent, h.ports);
  expect(refused.report).toBeUndefined();
  expect(refused.code).toBe("STAGE_REPORT_BACKGROUND_TASK_RUNNING");
  expect(refused.status).toBe(409);
  expect(refused.error).toContain(`background task ${TASK_ID}`);
  expect(refused.error).toContain("TaskStop");
  expect(refused.error).toContain("Wait for its task notification");
  expect(attempt().report).toBeUndefined();
  expect(attempt().state).toBe("running");
  expect(loadPipelines()[0]!.stageReports ?? []).toEqual([]);

  h.setHead(STAGE_HEAD);
  append(records.notification(h.now() + 1_000, TASK_ID, "completed"));
  h.advance(2_000);
  const accepted = await reportStageCompletion({ verdict: "pass", summary: "capture passed" }, agent, h.ports);
  expect(accepted.code).toBeUndefined();
  expect(attempt().refusedReport).toBeUndefined();
  expect(accepted.report?.verdict).toMatchObject({ status: "pass" });

  append(records.endTurn(h.now() + 1_000, "Done: the capture passed."));
  h.advance(2_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("passed");
});

test("stage_report is accepted once the agent stops its background task", async () => {
  const h = harness();
  await runningStage(h);

  append(
    records.backgroundStart(h.now() + 2_000),
    records.toolUse(h.now() + 3_000, "toolu_stop_1", "TaskStop", { task_id: TASK_ID }),
    records.toolResult(h.now() + 3_010, "toolu_stop_1", `{"message":"Successfully stopped task: ${TASK_ID}"}`, {
      message: `Successfully stopped task: ${TASK_ID} (bun run build)`,
      task_id: TASK_ID,
      task_type: "local_bash",
    }),
  );
  h.advance(5_000);
  const accepted = await reportStageCompletion({ verdict: "fail", findings: [{ severity: "P1", text: "the build never finished" }] }, agent, h.ports);
  expect(accepted.code).toBeUndefined();
  expect(accepted.report?.verdict).toMatchObject({ status: "fail" });
});

test("a report filed before background work started is interim, and the answer after the notification replaces it", async () => {
  const h = harness();
  await runningStage(h);

  h.advance(1_000);
  const early = await reportStageCompletion({ verdict: "pass", summary: "looks done" }, agent, h.ports);
  expect(early.report).toBeDefined();
  append(
    records.backgroundStart(h.now() + 1_000),
    records.endTurn(h.now() + 2_000, "Running the last check in the background."),
  );
  await tickAcross(h, 60_000);
  expect(attempt().state).toBe("running");

  append(
    records.notification(h.now() + 1_000, TASK_ID, "failed"),
    records.endTurn(h.now() + 3_000, `The last check failed.\n\n${fenced("fail", "P1 — the last check failed")}`),
  );
  h.advance(5_000);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("failed");
  expect(attempt().verdict).toMatchObject({ status: "fail" });
});

const waitRunId = "a".repeat(64);

function stageScratch() {
  const lane = loadPipelines()[0]!;
  const parent = path.join(fs.realpathSync(ROOT), "state", "scratch");
  fs.mkdirSync(parent, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(parent, "llv-stage-"));
  const tmp = path.join(scratch, "tmp");
  fs.mkdirSync(tmp);
  const ledger = new AttemptTempStore();
  try {
    ledger.register({ directory: scratch, pipelineId: lane.id, launchId: attempt().launchId!,
      createdAt: Date.now(), retainUntilClose: true });
  } finally { ledger.close(); }
  return tmp;
}

function recordFixture(tmp: string, runId = waitRunId, corruption?: "root" | "completion" | "log") {
  const log = path.join(corruption === "log" ? path.dirname(tmp) : tmp, `${runId}.log`);
  const directory = `${log}.gate`;
  fs.mkdirSync(directory);
  fs.writeFileSync(log, "check output\n");
  const recorder = cpuOwnerIdentity(process.pid) as import("../runtime/gateCheckRecord").GateRunRecord["recorder"];
  const record = { runId, log, recorder, directoryIdentity: physical(directory),
    rootDirectoryIdentity: corruption === "root" ? physical(path.dirname(tmp)) : physical(tmp),
    deadlineUptimeMs: custodyClock() + 2 * 60 * 60_000 };
  writeEnvelope(path.join(directory, "owner.json"), recorder);
  writeEnvelope(path.join(directory, "completion.json"), corruption === "completion"
    ? { ...record, deadlineUptimeMs: record.deadlineUptimeMs + 1 } : record);
  publishGateRun(tmp, record);
  return { log, directory, finish: (code = 0, completedAt?: number) => {
    const exit = path.join(directory, "exit");
    fs.writeFileSync(exit, `${code}\n`);
    if (completedAt !== undefined) fs.utimesSync(exit, new Date(completedAt), new Date(completedAt));
  } };
}

function checkEvents() {
  return projectPipelineEvents(loadPipelines()).filter(event => event.type === "stage_blocked" || event.type === "stage_completed");
}

function endForCheck(h: ReturnType<typeof harness>, text = fenced("pass")) {
  append(records.endTurn(h.now() + 1_000, text));
  h.advance(2_000);
}

function fixtureCommand(argv: string[], tmp: string, env: NodeJS.ProcessEnv, pattern: RegExp) {
  const child = ownFixtureTree(spawn(argv[0]!, argv.slice(1), { cwd: tmp, env, stdio: ["pipe", "pipe", "pipe"] }));
  const identity = captureProcessIdentity(child.pid!);
  let stdout = "", stderr = "";
  let publishReady!: (match: RegExpMatchArray) => void;
  let refuseReady!: (error: Error) => void;
  const ready = new Promise<RegExpMatchArray>((resolve, reject) => { publishReady = resolve; refuseReady = reject; });
  void ready.catch(() => {});
  const deadline = setTimeout(() => refuseReady(new Error(`fixture command startup timed out: ${stderr}`)), 10_000);
  child.stdout!.on("data", data => {
    stdout += data;
    const match = stdout.match(pattern);
    if (match) { clearTimeout(deadline); publishReady(match); }
  });
  child.stderr!.on("data", data => { stderr += data; });
  child.stdin!.on("error", () => {});
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("error", refuseReady);
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      refuseReady(new Error(`fixture command closed before readiness: ${stderr}`));
      resolve({ code, signal });
    });
  });
  return { child, identity, ready, closed, stderr: () => stderr };
}

function recorderEnvironment(tmp: string): NodeJS.ProcessEnv {
  const root = path.dirname(tmp);
  const env = withoutInheritedGate(isolatedEnvironment(root, checkEnvironment(process.env)));
  for (const key of ["LLV_CHECK_BROKER", "DELEGATUS_CHECK_BROKER", "LLV_DOCKER_NSENTER_SHIMS", "LLV_GATE_CHECK_ROOT",
    "LLV_GATE_CHECK_LAUNCH_ROOT", "LLV_GATE_CHECK_ROOT_DIRECTORY_IDENTITY", "LLV_GATE_RECORD_WAIT_REQUEST",
    "LLV_GATE_RECORD_WAIT_PARENT", "LLV_GATE_RECORD_WAIT_ONLY", "LLV_RECORDED_CHECK_DIRECTORY", "LLV_RECORDED_CHECK_ID"]) delete env[key];
  return { ...env, TMPDIR: tmp, DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/no-bus`,
    LLV_GATE_BUN: process.execPath, LLV_GATE_LOCK_DIR: tmp, LLV_GATE_SLOTS: "1",
    LLV_CHECK_ADMISSION_FILE: path.join(root, "checks.sqlite"),
    DELEGATUS_CPU_PRESSURE: "off", DELEGATUS_AGENT_CPU: "off", LLV_GATE_RUNNER: "off" };
}

const recorderScript = fileURLToPath(new URL("../../../scripts/gate-wait.ts", import.meta.url));

for (const engine of ["claude", "codex"] as const) {
  test.skipIf(process.platform !== "linux")(`a queued ${engine} recorder holds the lane beyond an hour and its receipt resumes it once`, async () => {
    const h = harness();
    if (engine === "codex") h.ports.roleLookup = () => ({
      engine, model: "gpt-6-astra", effort: "high", access: "read-write", promptScaffold: "Builder guidance",
    });
    const lane = await runningStage(h, true);
    if (engine === "codex") {
      const terminalAt = h.now() + 1_000;
      h.ports.durableTurnEvidence = async () => ({ turn: "terminal", message: { ts: terminalAt, text: fenced("pass") }, lastRecordAt: terminalAt });
      h.ports.conversationGeneration = () => ({ engine, model: "gpt-6-astra", effort: "high", serviceTier: null,
        accountId: "default", sessionId: "session-1", agentPath: transcript });
    }
    const tmp = stageScratch();
    const env = recorderEnvironment(tmp);
    const lock = fixtureCommand(["/bin/bash", "-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release',
      "lock", path.join(tmp, "llv-heavy-gate.slot1.lock")], tmp, env, /ready\n/);
    let recorder: ReturnType<typeof fixtureCommand> | undefined;
    try {
      await lock.ready;
      recorder = fixtureCommand([process.execPath, recorderScript, "--record", path.join(tmp, "queued.log"),
        "/bin/bash", "-c", 'printf "check tail\n"; exit 17'], tmp, env, /runId=([a-f0-9]{64})\n/);
      const runId = (await recorder.ready)[1]!;
      const sent: Parameters<NonNullable<PipelinePorts["resumeSeveredTurn"]>>[0][] = [];
      h.ports.resumeSeveredTurn = async input => {
        if (!await input.continuationAllowed?.()) return false;
        sent.push(input);
        return true;
      };
      endForCheck(h);
      await tickPipelines([], h.ports);
      const deadline = attempt().stageCheckWaits?.[0]?.until;
      expect(attempt().backgroundWait?.tasks).toEqual([{ id: runId, kind: "recorded" }]);
      h.advance(75 * 60_000);
      await tickPipelines([], h.ports);
      expect(attempt().stageCheckWaits).toMatchObject([{ runId, until: deadline }]);
      expect(loadPipelines()[0]!.cursor?.stageId).toBe("build");
      expect(attempt().state).toBe("running");
      expect(attempt().verdict ?? null).toBeNull();
      expect(checkEvents()).toEqual([]);
      expect(sent).toEqual([]);
      expect(h.requests).toEqual([]);
      lock.child.stdin!.end("release\n");
      expect((await lock.closed).code).toBe(0);
      expect((await recorder.closed).code, recorder.stderr()).toBe(17);
      await tickPipelines([], h.ports);
      await tickPipelines([], h.ports);
      expect(sent.map(input => input.clientMessageId)).toEqual([`stage-check-${lane.id}-build-1-${runId}`]);
      expect(sent[0]?.text).toContain("finished exit=17");
      expect(sent[0]?.text).toContain("check tail");
      expect(sent[0]?.text).toContain("queued.log");
      expect(attempt().stageCheckWaits?.[0]?.outcome).toBe("resumed");
      expect(checkEvents()).toEqual([]);
      h.setHead(STAGE_HEAD);
      expect((await reportStageCompletion({ verdict: "pass", summary: "Check result reviewed" }, agent, h.ports)).report?.verdict.status).toBe("pass");
      if (engine === "codex") {
        h.ports.durableTurnEvidence = async () => ({ turn: "terminal", message: null, lastRecordAt: h.now() });
      } else endForCheck(h, "Check result reviewed");
      await tickPipelines([], h.ports);
      await tickPipelines([], h.ports);
      expect(attempt().state).toBe("passed");
    } finally {
      lock.child.stdin?.end();
      const children = recorder ? [recorder, lock] : [lock];
      const cleanup = await Promise.allSettled(children.map(async child => { await stopFixtureTree(child.child); await child.closed; }));
      for (const result of cleanup) if (result.status === "rejected") throw result.reason;
    }
  }, 30_000);
}

test.skipIf(process.platform !== "linux")("a check already finished when the turn ends leaves no wait row", async () => {
  const h = harness();
  await runningStage(h);
  const tmp = stageScratch();
  const recorder = fixtureCommand([process.execPath, recorderScript, "--record", path.join(tmp, "fast.log"), "/bin/true"],
    tmp, recorderEnvironment(tmp), /runId=([a-f0-9]{64})\n/);
  try {
    await recorder.ready;
    expect((await recorder.closed).code, recorder.stderr()).toBe(0);
    h.setHead(STAGE_HEAD);
    endForCheck(h);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    expect(attempt().stageCheckWaits).toBeUndefined();
    expect(attempt().state).toBe("passed");
    expect(h.requests).toEqual([]);
  } finally { await stopFixtureTree(recorder.child); await recorder.closed; }
}, 30_000);

test("the cleanup bound parks once and names the check", async () => {
  const h = harness();
  await runningStage(h);
  recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  const until = Date.parse(attempt().stageCheckWaits![0]!.until);
  h.advance(until - h.now() - 1);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("running");
  h.advance(1);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("needs_decision");
  expect(attempt().stageCheckWaits).toMatchObject([{ runId: waitRunId, settledAt: h.ports.now(), outcome: "parked" }]);
  expect(checkEvents()).toHaveLength(1);
  expect(checkEvents()[0]).toMatchObject({ type: "stage_blocked" });
  expect(checkEvents()[0]?.summary).toContain(waitRunId);
});

test("stage_report refuses both verdicts and accepts an explicit decision during a recorded wait", async () => {
  const h = harness();
  await runningStage(h);
  recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  for (const verdict of ["pass", "fail"] as const) {
    const result = await reportStageCompletion({ verdict, summary: "Check still running" }, agent, h.ports);
    expect(result).toMatchObject({ code: "STAGE_REPORT_RECORDED_CHECK_RUNNING", status: 409 });
    expect(result.error).toContain("SIGTERM");
    expect(attempt().report).toBeUndefined();
    expect(loadPipelines()[0]!.stageReports ?? []).toEqual([]);
  }
  const decision = await reportStageCompletion({ verdict: "needs_decision", summary: "Choose an input" }, agent, h.ports);
  expect(decision.report?.verdict.status).toBe("needs_decision");
  expect(attempt().stageCheckWaits?.[0]?.outcome).toBe("reported");
});

test("an interim report stays open through a later recorded run and requires a fresh verdict", async () => {
  const h = harness();
  await runningStage(h);
  const early = await reportStageCompletion({ verdict: "pass", summary: "Before the final check" }, agent, h.ports);
  expect(early.report).toBeDefined();
  const run = recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits).toMatchObject([{ interimReportSeq: early.report!.seq }]);
  run.finish(17, h.now() + 1_000);
  const delivered: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (await input.continuationAllowed?.()) delivered.push(input.clientMessageId);
    return true;
  };
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(delivered).toEqual([`stage-check-${loadPipelines()[0]!.id}-build-1-${waitRunId}`]);
  expect(attempt().state).toBe("running");
  expect(attempt().verdict).toBeNull();
  const fresh = await reportStageCompletion({ verdict: "fail", findings: [{ severity: "P1", text: "check exited 17" }] }, agent, h.ports);
  expect(fresh.report?.seq).toBe(early.report!.seq + 1);
  endForCheck(h, "Done.");
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("failed");
});

test("an interim report with an unreadable transcript parks at the recorded check's bound, naming the check", async () => {
  const h = harness();
  await runningStage(h);
  const early = await reportStageCompletion({ verdict: "pass", summary: "Before the final check" }, agent, h.ports);
  expect(early.report).toBeDefined();
  recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  const { until } = attempt().stageCheckWaits![0]!;
  h.ports.durableTurnEvidence = async () => null;
  h.advance(Date.parse(until) - h.now() - 1);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("running");
  h.advance(1);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("needs_decision");
  expect(attempt().error).toContain(`recorded check ${waitRunId} exceeded its wait bound`);
  expect(attempt().stageCheckWaits).toMatchObject([{ outcome: "parked" }]);
  expect(attempt().backgroundWait).toBeUndefined();
});

test("a notification from another harness task before the run exit cannot consume its continuation", async () => {
  const h = harness();
  await runningStage(h);
  const run = recordFixture(stageScratch());
  append(records.backgroundStart(h.now() + 100));
  endForCheck(h);
  await tickPipelines([], h.ports);
  append(records.notification(h.now() + 300, TASK_ID, "completed"),
    records.endTurn(h.now() + 400, fenced("pass")));
  h.setHead(STAGE_HEAD);
  await tickPipelines([], h.ports);
  run.finish(17, h.now() + 500);
  const sent: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (await input.continuationAllowed?.()) sent.push(input.clientMessageId);
    return true;
  };
  await tickPipelines([], h.ports);
  expect(sent).toEqual([`stage-check-${loadPipelines()[0]!.id}-build-1-${waitRunId}`]);
  expect(attempt().state).toBe("running");
});

test("the newest pending run retains a report refusal after 32 older waits settle", async () => {
  const h = harness();
  await runningStage(h);
  const tmp = stageScratch();
  const old = Array.from({ length: 32 }, (_, index) => recordFixture(tmp, (index + 1).toString(16).padStart(2, "0").repeat(32)));
  endForCheck(h);
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits).toHaveLength(32);
  old.forEach(run => run.finish(0, h.now() + 100));
  const newestId = "f".repeat(64);
  recordFixture(tmp, newestId);
  for (const verdict of ["pass", "fail"] as const) {
    const report = await reportStageCompletion({ verdict, summary: "Must wait" }, agent, h.ports);
    expect(report).toMatchObject({ code: "STAGE_REPORT_RECORDED_CHECK_RUNNING", status: 409 });
    expect(attempt().report).toBeUndefined();
  }
});

for (const corruption of ["root", "completion", "log"] as const) {
  test(`an invalid recorded check ${corruption} holds nothing`, async () => {
    const h = harness();
    await runningStage(h);
    recordFixture(stageScratch(), waitRunId, corruption);
    h.setHead(STAGE_HEAD);
    endForCheck(h);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    expect(attempt().stageCheckWaits).toBeUndefined();
    expect(attempt().state).toBe("passed");
  });
}

test("two recorded runs retain the second hold and deliver distinct keys", async () => {
  const h = harness();
  await runningStage(h);
  const tmp = stageScratch();
  const first = recordFixture(tmp);
  const secondId = "b".repeat(64);
  const second = recordFixture(tmp, secondId);
  endForCheck(h);
  const sends: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (!await input.continuationAllowed?.()) return false;
    sends.push(input.clientMessageId);
    return true;
  };
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits).toHaveLength(2);
  first.finish();
  await tickPipelines([], h.ports);
  endForCheck(h, "One check remains");
  await tickPipelines([], h.ports);
  expect(sends.map(key => key.slice(-64))).toEqual([waitRunId]);
  expect(attempt().backgroundWait?.tasks).toEqual([{ kind: "recorded", id: secondId }]);
  second.finish();
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(sends.map(key => key.slice(-64))).toEqual([waitRunId, secondId]);
});

test("a Claude harness notification owns its recorded check continuation", async () => {
  const h = harness();
  await runningStage(h);
  const run = recordFixture(stageScratch());
  append(records.backgroundStart(h.now() + 300));
  endForCheck(h);
  await tickPipelines([], h.ports);
  run.finish(0, h.now() + 200);
  await tickPipelines([], h.ports);
  expect(h.requests).toEqual([]);
  expect(attempt().state).toBe("running");
  append(records.notification(h.now() + 250, TASK_ID, "completed"));
  h.setHead(STAGE_HEAD);
  endForCheck(h);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().state).toBe("passed");
  expect(h.requests).toEqual([]);
});

test("the same check key is retried and the third refusal parks once with its reason", async () => {
  const h = harness();
  await runningStage(h);
  const run = recordFixture(stageScratch());
  const keys: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (!await input.continuationAllowed?.()) return false;
    keys.push(input.clientMessageId);
    input.onRefused?.("idle writer unavailable");
    return false;
  };
  endForCheck(h);
  await tickPipelines([], h.ports);
  run.finish();
  for (let send = 1; send <= 3; send++) {
    await tickPipelines([], h.ports);
    expect(keys).toHaveLength(send);
    if (send < 3) {
      expect(checkEvents()).toEqual([]);
      h.advance(3 * 60_000);
    }
  }
  await tickPipelines([], h.ports);
  expect(new Set(keys).size).toBe(1);
  expect(attempt().error).toContain("idle writer unavailable");
  expect(checkEvents()).toHaveLength(1);
});

test("a definite pre-admission refusal refreshes the same key with the restart notice", async () => {
  const h = harness();
  await runningStage(h);
  h.ports.restartRecoveryBootId = () => "original-controller";
  const run = recordFixture(stageScratch());
  const messages: Array<{ key: string; text: string }> = [];
  let refuses = true;
  h.ports.resumeSeveredTurn = async input => {
    if (!await input.continuationAllowed?.()) return false;
    messages.push({ key: input.clientMessageId, text: input.text });
    if (refuses) {
      refuses = false;
      input.onRefused?.("delivery rejected before reservation", "refused");
      return false;
    }
    return true;
  };
  endForCheck(h);
  await tickPipelines([], h.ports);
  run.finish(0, h.now() + 100);
  await tickPipelines([], h.ports);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.text).not.toContain("Delegatus restarted");
  h.advance(3 * 60_000);
  h.ports.restartRecoveryBootId = () => "restarted-controller";
  await tickPipelines([], h.ports);
  expect(messages).toHaveLength(2);
  expect(messages[1]!.key).toBe(messages[0]!.key);
  expect(messages[1]!.text).toContain("Delegatus restarted");
  expect(attempt().state).toBe("running");
});

test("a receipt changed during delivery preflight fences the send", async () => {
  const h = harness();
  await runningStage(h);
  const run = recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  run.finish();
  const admitted: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    fs.unlinkSync(path.join(run.directory, "exit"));
    run.finish(7);
    if (await input.continuationAllowed?.()) admitted.push(input.clientMessageId);
    return false;
  };
  await tickPipelines([], h.ports);
  expect(admitted).toEqual([]);
  expect(attempt().state).toBe("running");
  expect(checkEvents()).toEqual([]);
});

async function observeFromRestart(tmp: string, now: string, cutAt: string, scanCompletedAt: string) {
  const script = path.join(tmp, "controller-restart.ts");
  const source = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  fs.writeFileSync(script, `
    import { defaultPipelinePorts, tickPipelines } from ${source("./engine.ts")};
    import { loadPipelines } from ${source("./store.ts")};
    import { registerPipelineTick } from ${source("./controllerSignal.ts")};
    import { shutdownTaskPageWorker } from ${source("../links/taskPageWorker.ts")};
    registerPipelineTick(async () => {});
    const lane = loadPipelines()[0];
    const attempt = lane.runs[0].attempts[0];
    const sent = [];
    const ports = { ...defaultPipelinePorts(),
      now: () => ${JSON.stringify(now)}, monotonicNow: () => 0,
      restartRecoveryBootId: () => "restarted-controller",
      restartRecoveryBootStartedAt: () => Date.parse(${JSON.stringify(cutAt)}),
      firstScanCompletedAt: ${JSON.stringify(scanCompletedAt)},
      conversationRestartCut: () => ({ recordedAt: ${JSON.stringify(cutAt)} }),
      conversationRestartCutHeld: () => false, conversationInterruption: () => null,
      conversationHostProcess: async () => ({ state: "alive", pid: null }),
      conversationOperatorStopped: async () => false, conversationAgentActive: async () => null,
      conversationTurnInterrupted: async () => "idle", conversationOutOfMemory: async () => null,
      conversationGeneration: () => ({ ...attempt.effectiveRole, sessionId: attempt.sessionId, agentPath: attempt.agentPath }),
      conversationRegistered: () => true, conversationDeliveryOutstanding: () => false, conversationDeliveryCompleted: () => false,
      spawnReceipt: () => null, accountExhausted: () => false, allowedAccountIds: () => null,
      worktreePresent: () => true, headCwd: () => lane.worktreeDir,
      sourcePathAllowed: () => true, pathForConversation: () => attempt.agentPath,
      resumeSeveredTurn: async input => {
        if (!await input.continuationAllowed()) return false;
        sent.push({ key: input.clientMessageId, message: input.text });
        return true;
      },
      scheduleTick: () => {},
    };
    await tickPipelines([], ports);
    await shutdownTaskPageWorker();
    console.log("check-observation " + JSON.stringify({ sent, state: loadPipelines()[0].state }));
  `);
  const child = fixtureCommand([process.execPath, script], tmp,
    { ...recorderEnvironment(tmp), LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_STRUCTURED_HOSTS: "0" },
    /^check-observation (.+)$/m);
  try {
    const [, json] = await child.ready;
    expect((await child.closed).code, child.stderr()).toBe(0);
    return JSON.parse(json!) as { sent: { key: string; message: string }[]; state: string };
  } finally { await stopFixtureTree(child.child); await child.closed; }
}

test.skipIf(process.platform !== "linux")("a fresh controller defers restore while the check lives and resumes once after its exit", async () => {
  const h = harness();
  const lane = await runningStage(h);
  h.ports.restartRecoveryBootId = () => "original-controller";
  const tmp = stageScratch();
  const run = recordFixture(tmp);
  endForCheck(h);
  await tickPipelines([], h.ports);
  h.advance(30_000);
  const cutAt = h.ports.now();
  h.advance(30_000);
  const firstScan = h.ports.now();
  expect(await observeFromRestart(tmp, firstScan, cutAt, firstScan)).toEqual({ sent: [], state: "running" });
  expect(attempt().restoreContinuation).toBeUndefined();
  run.finish(9);
  h.advance(30_000);
  const resumed = await observeFromRestart(tmp, h.ports.now(), cutAt, firstScan);
  expect(resumed.sent.map(input => input.key)).toEqual([`stage-check-${lane.id}-build-1-${waitRunId}`]);
  expect(resumed.sent[0]?.message).toContain("restarted");
  expect(resumed.sent[0]?.message).toContain("finished exit=9");
  expect(attempt().stageCheckWaits?.[0]?.delivery?.attempts).toEqual([{ at: h.ports.now(), scanCompletedAt: firstScan }]);
  expect(await observeFromRestart(tmp, h.ports.now(), cutAt, firstScan)).toEqual({ sent: [], state: "running" });
  expect(checkEvents()).toEqual([]);
}, 30_000);

for (const restart of [false, true]) {
  test.skipIf(process.platform !== "linux")(`an owned recorder killed without an exit resumes as unknown (restart=${restart})`, async () => {
    const h = harness();
    await runningStage(h);
    h.ports.restartRecoveryBootId = () => "original-controller";
    const tmp = stageScratch();
    const script = path.join(tmp, "recorder-before-dispatch.ts");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import { openGateRecording } from ${JSON.stringify(new URL("../../../scripts/gate-wait.ts", import.meta.url).href)};
      const ticket = await openGateRecording("killed.log", ["/bin/true"]);
      fs.writeSync(ticket.fd, "owned recorder output\\n");
      fs.closeSync(ticket.fd);
      console.log("recorded " + ticket.runId);
      process.stdin.resume();
    `);
    const recorder = fixtureCommand([process.execPath, script], tmp, recorderEnvironment(tmp), /recorded ([a-f0-9]{64})\n/);
    try {
      const [, runId] = await recorder.ready;
      endForCheck(h);
      await tickPipelines([], h.ports);
      expect(attempt().stageCheckWaits).toMatchObject([{ runId }]);
      h.advance(30_000);
      const cutAt = h.ports.now();
      expect(signalFixtureIdentity(recorder.identity, "SIGKILL")).toBe(true);
      expect(await recorder.closed).toEqual({ code: null, signal: "SIGKILL" });
      expect(fs.existsSync(path.join(tmp, "killed.log.gate", "exit"))).toBe(false);
      h.advance(30_000);
      const sent: string[] = [];
      if (restart) {
        const observed = await observeFromRestart(tmp, h.ports.now(), cutAt, h.ports.now());
        sent.push(...observed.sent.map(input => input.message));
        expect(sent[0]).toContain("restarted");
      } else {
        h.ports.resumeSeveredTurn = async input => {
          if (!await input.continuationAllowed?.()) return false;
          sent.push(input.text);
          return true;
        };
        await tickPipelines([], h.ports);
        await tickPipelines([], h.ports);
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("result unknown");
      expect(sent[0]).toContain("owned recorder output");
      expect(attempt().stageCheckWaits?.[0]?.outcome).toBe("interrupted");
      expect(checkEvents()).toEqual([]);
    } finally { await stopFixtureTree(recorder.child); await recorder.closed; }
  }, 30_000);
}

/* A host can go away while its stage waits on a recorded check. The check's
   exit is still on disk, but a command the engine tracked will never report. */
test.each(["a lost command", "nothing else"] as const)("a host gone during a recorded check with %s outstanding", async outstanding => {
  const h = harness();
  await runningStage(h);
  recordFixture(stageScratch());
  if (outstanding === "a lost command") append(records.backgroundStart(h.now() + 300));
  endForCheck(h, "Waiting for the check.");
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits).toMatchObject([{ runId: waitRunId }]);
  const keys: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (!await input.continuationAllowed?.()) return false;
    keys.push(input.clientMessageId);
    return true;
  };
  h.ports.conversationAgentActive = async () => false;
  h.ports.conversationHostProcess = async () => ({ state: "gone", pid: null });
  h.advance(1_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  if (outstanding === "a lost command") {
    expect(keys).toEqual([expect.stringMatching(/^stage-restore-/)]);
    expect(attempt()).toMatchObject({ state: "running", restoreContinuation: { lostTasks: `background task ${TASK_ID}` } });
    expect(checkEvents()).toEqual([]);
    return;
  }
  expect(keys).toEqual([]);
  expect(attempt()).toMatchObject({ state: "failed", stageCheckWaits: [{ runId: waitRunId, outcome: "parked" }] });
  expect(attempt().error).toContain("stage host died while waiting for background work");
});

test("a person's answer reaches a parked stage at once while its recorded check still runs", async () => {
  const h = harness();
  const lane = await runningStage(h);
  recordFixture(stageScratch());
  endForCheck(h, "Waiting for the check.");
  await tickPipelines([], h.ports);
  h.ports.conversationOperatorStopped = async () => true;
  h.advance(1_000);
  await tickPipelines([], h.ports);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  const answer = await patchPipeline(lane.id, { action: "resolve-decision", expectedStageId: "build", expectedAttempt: 1,
    expectedRevision: pipelineRevision(parked), answer: "Go on with the smaller scope", clientRequestId: "answer-1" } as never,
  h.ports, { kind: "operator" });
  expect(answer.error).toBeUndefined();
  h.ports.conversationOperatorStopped = async () => false;
  await tickPipelines([], h.ports);
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toContain("Go on with the smaller scope");
  expect(attempt().state).toBe("running");
});

test("closing a held lane supersedes the recorded wait row", async () => {
  const h = harness();
  const lane = await runningStage(h);
  recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits?.[0]?.settledAt).toBeUndefined();
  const result = await patchPipeline(lane.id, { action: "close" }, h.ports);
  expect(result.error).toBeUndefined();
  expect(loadPipelines()[0]!.state).toBe("closed");
  expect(attempt().stageCheckWaits).toMatchObject([{ runId: waitRunId, outcome: "superseded" }]);
});

test("an explicit retry retires an idle check wait and ignores the interim fenced verdict", async () => {
  const h = harness();
  const lane = await runningStage(h);
  recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  h.ports.conversationTurnInterrupted = async () => "idle";
  h.ports.spawnReceipt = launchId => ({ launchId, state: "completed", conversationId: STAGE_CONVERSATION,
    sessionId: "session-1", transcript, paneId: null, accountId: "default" });
  const terminated: string[] = [];
  h.ports.stopSettledStageWriter = async target => {
    terminated.push(target.launchId!);
    return { outcome: "stopped" };
  };
  const result = await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, h.ports);
  expect(result.error).toBeUndefined();
  expect(terminated).toEqual(["launch-1"]);
  expect(attempt().stageCheckWaits).toMatchObject([{ runId: waitRunId, outcome: "superseded" }]);
  expect(attempt().verdict ?? null).toBeNull();
});

test("a lost acknowledgement is recovered from the original keyed delivery receipt", async () => {
  const h = harness();
  await runningStage(h);
  const run = recordFixture(stageScratch());
  endForCheck(h);
  await tickPipelines([], h.ports);
  run.finish();
  const admitted: string[] = [];
  h.ports.resumeSeveredTurn = async input => {
    if (!await input.continuationAllowed?.()) return false;
    admitted.push(input.clientMessageId);
    input.onUncertain?.();
    return false;
  };
  h.ports.conversationDeliveryCompleted = (_id, key) => admitted.includes(key);
  await tickPipelines([], h.ports);
  expect(attempt().stageCheckWaits?.[0]?.outcome).toBeUndefined();
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(admitted).toHaveLength(1);
  expect(attempt().stageCheckWaits?.[0]?.outcome).toBe("resumed");
  expect(checkEvents()).toEqual([]);
});

test("stage_report rechecks a recorder that starts during report preflight", async () => {
  const h = harness();
  await runningStage(h);
  const tmp = stageScratch();
  h.ports.durableTurnEvidence = async () => {
    recordFixture(tmp);
    return null;
  };
  const report = await reportStageCompletion({ verdict: "pass", summary: "Check still running" }, agent, h.ports);
  expect(report).toMatchObject({ status: 409, code: "STAGE_REPORT_RECORDED_CHECK_RUNNING" });
  expect(attempt().report).toBeUndefined();
  expect(loadPipelines()[0]!.stageReports ?? []).toEqual([]);
});
