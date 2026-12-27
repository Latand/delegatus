import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Pipeline } from "@/lib/pipelines/types";

import type { AgentLivenessRecord } from "./liveness";

/* The engine and the journal both resolve their state directory at import
   time, so pin a sandbox before either is loaded. Nothing in this file may
   reach the operator's shared registry. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-lifecycle-projector-"));

const { patchPipeline } = await import("@/lib/pipelines/engine");
const { pipelineIdentity, savePipelines } = await import("@/lib/pipelines/store");
const { queryLifecycleEvents } = await import("./journal");
const { projectLivenessEvents, refreshLifecycleJournal } = await import("./projector");

afterAll(() => fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true }));

/* The projection throttle is a `globalThis` stamp, so it outlives this file: a
   stamp left behind here silently throttles the next test file's real
   projection — and which file that is depends on the order the runner picks.
   Every case here forces its own projection, so clearing the stamps between
   them costs nothing and keeps the leak inside this file. */
afterEach(() => {
  delete (globalThis as typeof globalThis & { __llvLifecycleProjectionAt?: Record<string, number> }).__llvLifecycleProjectionAt;
});

const T0 = "2026-07-26T09:00:00.000Z";

const BUILDER_ROLE = { engine: "codex", model: null, effort: null, roleId: null, access: "read-write", promptScaffold: null };
const REVIEWER_ROLE = { engine: "codex", model: null, effort: null, roleId: null, access: "read-only", promptScaffold: null };

function pipelineFixture(id: string, overrides: Partial<Pipeline> = {}): Pipeline {
  return {
    id,
    task: "ship the lifecycle journal",
    taskIds: [],
    project: "viewer",
    repoDir: "/repo",
    ...pipelineIdentity(id, "ship the lifecycle journal", "/repo"),
    baseBranch: "main",
    baseRef: "main",
    lastPassedCommit: "",
    stages: [
      { id: "build", kind: "run", prompt: "build", next: "review", onFail: null, effectiveRole: BUILDER_ROLE },
      { id: "review", kind: "review-loop", prompt: "review", next: null, onFail: null, effectiveRole: REVIEWER_ROLE },
    ],
    runs: [{ stageId: "build", attempts: [] }, { stageId: "review", attempts: [] }],
    cursor: { stageId: "build", state: "running", input: null, activatedBy: null },
    state: "running",
    pausedState: null,
    stateDetail: null,
    srcPath: null,
    srcConversationId: null,
    createdAt: T0,
    closedAt: null,
    ...overrides,
  } as unknown as Pipeline;
}

function typesFor(pipelineId: string): string[] {
  return queryLifecycleEvents({ pipelineId, limit: 200 }).events.map((event) => event.type);
}

test("publication language hints reach the seat journal once across replay without blocking a stage", () => {
  const p = pipelineFixture("language-hints");
  p.runs[0]!.attempts.push({ n: 1, state: "passed", startedAt: T0, completedAt: T0,
    effectiveRole: BUILDER_ROLE, conversationId: null,
    publicationLanguageHints: { at: T0, hints: [{ part: "body", line: 2 }] },
  } as unknown as Pipeline["runs"][number]["attempts"][number]);
  refreshLifecycleJournal({ pipelines: [p] }, { force: true });
  refreshLifecycleJournal({ pipelines: JSON.parse(JSON.stringify([p])) }, { force: true });
  const events = queryLifecycleEvents({ pipelineId: p.id, type: "publication_language_hint" }).events;
  expect(events).toHaveLength(1);
  expect(events[0]!.summary).toContain("body line 2");
  expect(events[0]!.summary).toContain("Advisory only");
  expect(p.runs[0]!.attempts[0]!.state).toBe("passed");
});

test("the merge journal retains lane, PR and merged head after the lane leaves the hot store", () => {
  const id = "pipeline_merge_record";
  const head = "a".repeat(40);
  const pipeline = pipelineFixture(id, { state: "completed", cursor: null,
    merge: { state: "merged", prNumber: 17, mergedHead: head, mergedAt: T0, updatedAt: T0, by: "auto-merge" } as Pipeline["merge"] });
  refreshLifecycleJournal({ pipelines: [pipeline] }, { force: true });
  refreshLifecycleJournal({ pipelines: [] }, { force: true });
  const events = queryLifecycleEvents({ pipelineId: id, type: "pipeline_merged" }).events;
  expect(events).toHaveLength(1);
  expect(events[0]!.summary).toContain("ship the lifecycle journal");
  expect(events[0]!.summary).toContain("#17");
  expect(events[0]!.summary).toContain(head);
});

test("pausing and resuming a pipeline through the real action emits stage_paused and stage_resumed (#686)", async () => {
  const id = "pipeline_pause_real";
  const lane = pipelineFixture(id);
  lane.stages = [{ id: "build", kind: "run", prompt: "build", effectiveRole: BUILDER_ROLE, next: null } as Pipeline["stages"][number]];
  lane.runs = lane.runs.slice(0, 1);
  savePipelines([lane]);

  /* The production call site: the same `pipeline_action` the board and the MCP
     tool both drive. */
  const paused = await patchPipeline(id, { action: "pause" });
  expect(paused.error).toBeUndefined();
  expect(paused.pipeline?.state).toBe("paused");
  expect(paused.pipeline?.pausedAt).toBeTruthy();

  refreshLifecycleJournal({ pipelines: [paused.pipeline!] }, { force: true });
  expect(typesFor(id)).toContain("stage_paused");
  const pausedEvent = queryLifecycleEvents({ pipelineId: id, type: "stage_paused" }).events[0]!;
  expect(pausedEvent.state).toBe("waiting");
  expect(pausedEvent.at).toBe(paused.pipeline!.pausedAt!);
  expect(pausedEvent.stageId).toBe("build");

  const resumed = await patchPipeline(id, { action: "resume" });
  expect(resumed.pipeline?.state).toBe("running");
  expect(resumed.pipeline?.resumedAt).toBeTruthy();

  refreshLifecycleJournal({ pipelines: [resumed.pipeline!] }, { force: true });
  expect(typesFor(id)).toContain("stage_resumed");
  expect(queryLifecycleEvents({ pipelineId: id, type: "stage_resumed" }).events[0]!.state).toBe("running");

  /* Re-projecting the same durable record appends nothing, and a second pause
     is a genuinely new event because its timestamp differs. */
  const before = typesFor(id).length;
  refreshLifecycleJournal({ pipelines: [resumed.pipeline!] }, { force: true });
  expect(typesFor(id)).toHaveLength(before);
});

test("a traversed fail edge emits repair_ready from the durable activation record (#686)", () => {
  const id = "pipeline_repair_real";
  const pipeline = pipelineFixture(id, {
    runs: [
      {
        stageId: "build",
        attempts: [
          { n: 1, state: "passed", startedAt: T0, completedAt: "2026-07-26T09:05:00.000Z", conversationId: "conversation_builder" },
          {
            n: 2,
            state: "running",
            startedAt: "2026-07-26T09:20:00.000Z",
            completedAt: null,
            conversationId: "conversation_repair",
            /* The durable evidence that a repair round opened. */
            activatedBy: { stageId: "review", attempt: 1, edge: "fail" },
          },
        ],
      },
      {
        stageId: "review",
        attempts: [{
          n: 1,
          state: "failed",
          startedAt: "2026-07-26T09:06:00.000Z",
          completedAt: "2026-07-26T09:15:00.000Z",
          conversationId: "conversation_reviewer",
          verdict: { status: "fail", findings: ["the relay can drop a terminal event"] },
        }],
      },
    ],
    cursor: { stageId: "build", state: "running", input: "repair the findings", activatedBy: { stageId: "review", attempt: 1, edge: "fail" } },
  } as unknown as Partial<Pipeline>);

  refreshLifecycleJournal({ pipelines: [pipeline] }, { force: true });
  const repair = queryLifecycleEvents({ pipelineId: id, type: "repair_ready" }).events;
  /* The pending cursor and the spawned attempt describe ONE transition, so it
     is journaled once however many times it is observed. */
  expect(repair).toHaveLength(1);
  expect(repair[0]!.stageId).toBe("build");
  /* Dated when the findings landed, not when the projection ran. */
  expect(repair[0]!.at).toBe("2026-07-26T09:15:00.000Z");
  expect(repair[0]!.summary).toContain("review attempt 1");

  refreshLifecycleJournal({ pipelines: [pipeline] }, { force: true });
  expect(queryLifecycleEvents({ pipelineId: id, type: "repair_ready" }).count).toBe(1);
});

function livenessRecord(overrides: Partial<AgentLivenessRecord>): AgentLivenessRecord {
  return {
    conversationId: "conversation_agent_gone",
    transcriptPath: "/transcripts/stage.jsonl",
    project: "viewer",
    engine: "codex",
    title: "stage agent",
    lastRecordAt: T0,
    turnState: "busy",
    host: { state: "gone", kind: "structured", pid: 4242 },
    lifecycle: "stalled",
    reason: "host_gone_turn_open",
    silentForMs: 600_000,
    stalledForMs: 600_000,
    pipeline: null,
    evidenceSource: "transcript",
    ...overrides,
  };
}

test("a sweep journals agent_gone for an unfinished stage and agent_resumed when it comes back (#686)", () => {
  const conversationId = "conversation_lifecycle_agent";
  const pipelineRef = {
    pipelineId: "pipeline_agent_state",
    stageId: "build",
    attempt: 1,
    reportedState: "running" as const,
    reportedPipelineState: "running" as const,
    paneId: null,
  };

  /* The same entry point `agent_activity` uses. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({ conversationId, lastRecordAt: "2026-07-26T09:10:00.000Z", pipeline: pipelineRef })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId }).events.map((event) => event.type)).toEqual(["agent_stalled"]);

  /* The host exits while the pipeline still claims the stage is running. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId,
      lastRecordAt: "2026-07-26T09:12:00.000Z",
      lifecycle: "gone",
      reason: "host_gone_turn_settled",
      turnState: "idle",
      pipeline: pipelineRef,
    })],
  }, { force: true });
  const gone = queryLifecycleEvents({ conversationId, type: "agent_gone" }).events;
  expect(gone).toHaveLength(1);
  expect(gone[0]!.state).toBe("gone");
  expect(gone[0]!.summary).toContain("still reports running");

  /* The operator restarts it and records start flowing again. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId,
      lastRecordAt: "2026-07-26T09:30:00.000Z",
      lifecycle: "running",
      reason: "host_alive_turn_active",
      host: { state: "alive", kind: "structured", pid: 4343 },
      silentForMs: 5_000,
      stalledForMs: null,
      pipeline: pipelineRef,
    })],
  }, { force: true });
  const resumed = queryLifecycleEvents({ conversationId, type: "agent_resumed" }).events;
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.state).toBe("running");

  /* A settled conversation nobody is waiting on stays out of the journal: an
     inventory of finished transcripts must not bury the events that matter. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId: "conversation_long_finished",
      lifecycle: "gone",
      reason: "host_gone_turn_settled",
      turnState: "idle",
      pipeline: null,
    })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId: "conversation_long_finished" }).count).toBe(0);
});

test("a liveness-only refresh does not throttle a lifecycle refresh and vice versa", () => {
  /* A minute ahead of the clock, so the second call in each domain is throttled
     without the test sleeping through the window. */
  const now = Date.now() + 60_000;

  const livenessInput: Parameters<typeof refreshLifecycleJournal>[0] = {
    liveness: [livenessRecord({
      conversationId: "conversation_domain_a",
      lifecycle: "stalled",
      reason: "host_gone_turn_open",
      turnState: "busy",
      pipeline: null,
    })],
  };
  const pipelineInput: Parameters<typeof refreshLifecycleJournal>[0] = {
    pipelines: [pipelineFixture("pipeline_domain_throttle")],
  };

  const first = refreshLifecycleJournal(livenessInput, { now });
  expect(first.throttled).toBe(false);

  const second = refreshLifecycleJournal(pipelineInput, { now });
  expect(second.throttled).toBe(false);

  const third = refreshLifecycleJournal(livenessInput, { now });
  expect(third.throttled).toBe(true);

  const fourth = refreshLifecycleJournal(pipelineInput, { now });
  expect(fourth.throttled).toBe(true);
});

test("only a reading backed by a transcript read becomes a durable alarm (#860)", () => {
  const stale = "2026-07-26T03:00:00.000Z";

  /* The evidence budget was spent before this row came up, so its turn state
     and freshness are the scan generation's — which may be minutes old. A
     conversation that resumed since that generation completed would earn a
     durable stall here that never happened. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId: "conversation_budget_degraded",
      lastRecordAt: stale,
      evidenceSource: "projection",
    })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId: "conversation_budget_degraded" }).count).toBe(0);

  /* A tail that was read and could not be used says just as little. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId: "conversation_torn_tail",
      lastRecordAt: stale,
      evidenceSource: "unreadable",
    })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId: "conversation_torn_tail" }).count).toBe(0);

  /* The same reading, with the tail actually read, is news. */
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId: "conversation_read_tail",
      lastRecordAt: stale,
      evidenceSource: "transcript",
    })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId: "conversation_read_tail" }).events.map((event) => event.type))
    .toEqual(["agent_stalled"]);
});

test("a provider-throttled scheduled wait produces no stall alarm", () => {
  const conversationId = "conversation_provider_throttled";
  const events = projectLivenessEvents([
    livenessRecord({
      conversationId,
      lifecycle: "waiting",
      reason: "provider_throttled",
      retryAt: "2026-07-26T09:15:00.000Z",
      host: { state: "alive", kind: "structured", pid: 4242 },
      stalledForMs: null,
    }),
  ]);

  expect(events).toEqual([]);
  refreshLifecycleJournal({
    liveness: [livenessRecord({
      conversationId,
      lifecycle: "waiting",
      reason: "provider_throttled",
      retryAt: "2026-07-26T09:15:00.000Z",
      host: { state: "alive", kind: "structured", pid: 4242 },
      stalledForMs: null,
    })],
  }, { force: true });
  expect(queryLifecycleEvents({ conversationId }).count).toBe(0);
});

test("provider wait and relaunch transitions keep stable lifecycle keys", async () => {
  const { projectPipelineEvents } = await import("./projector");
  const condition = { kind: "transient" as const, scope: null, resetLabel: null, label: "auth refresh race" };
  const lane = pipelineFixture("provider-events");
  lane.runs[0]!.attempts = [{ n: 1, state: "running", startedAt: T0, effectiveRole: BUILDER_ROLE,
    providerRecoveries: [
      { at: T0, action: "wait", condition, summary: "waiting after auth refresh race" },
      { at: "2026-07-26T09:01:00Z", action: "continue", condition, summary: "continuing after auth refresh race" },
    ],
  }] as unknown as Pipeline["runs"][number]["attempts"];
  const first = projectPipelineEvents([lane]);
  expect(projectPipelineEvents([lane])).toEqual(first);
  expect(first.filter((event) => event.type === "stage_waiting")).toHaveLength(1);
  expect(first.filter((event) => event.type === "stage_relaunched")).toHaveLength(1);
});

test("explicit snapshots cannot replay a trimmed attempt or settlement on an unrelated edit", () => {
  const lane = pipelineFixture("old-stage", { pausedAt: T0 });
  const deliveries = Array.from({ length: 10_010 }, (_, i) => ({
    id: "historical-" + i, conversationId: "conversation_fixture" as const, state: "delivered" as const,
    createdAt: T0, assignedAt: null, deliveredAt: T0,
  }));
  const project = () => refreshLifecycleJournal({ pipelines: [lane], deliveries }, { force: true });
  expect(project().appended).toBe(10_011);
  lane.stateDetail = "still paused";
  expect(project()).toMatchObject({ appended: 0, skipped: 10_011 });
  lane.resumedAt = T0;
  expect(project().appended).toBe(1);
  expect(project().appended).toBe(0);
}, 60_000);

test("frozen transcript progress and the outstanding stall survive journal eviction and restart", async () => {
  const { appendLifecycleEvents } = await import("./journal");
  const record = livenessRecord({ conversationId: "conversation_frozen" });
  expect(refreshLifecycleJournal({ liveness: [record] }, { force: true }).appended).toBe(1);
  appendLifecycleEvents(Array.from({ length: 10_000 }, (_, i) => ({ key: "live-fill-" + i, type: "stage_started" as const, at: T0 })));
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { refreshLifecycleJournal } from "./src/lib/lifecycle/projector";
    const record = ${JSON.stringify(record)};
    console.log(refreshLifecycleJournal({ liveness: [record] }, { now: 12000 }).appended);
  `], { env: process.env, timeout: 30_000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString().trim()).toBe("0");
  const progressed = { ...record, lastRecordAt: "2026-07-26T10:00:00.000Z" };
  expect(refreshLifecycleJournal({ liveness: [{ ...progressed, lifecycle: "running" }] }, { force: true }).appended).toBe(1);
  expect(refreshLifecycleJournal({ liveness: [progressed] }, { force: true }).appended).toBe(1);
  expect(refreshLifecycleJournal({ liveness: [progressed] }, { force: true }).appended).toBe(0);
  expect(refreshLifecycleJournal({ liveness: [record] }, { force: true }).appended).toBe(0);
  expect(queryLifecycleEvents({ conversationId: record.conversationId! }).events.map(e => e.type)).toEqual(["agent_resumed", "agent_stalled"]);
});
