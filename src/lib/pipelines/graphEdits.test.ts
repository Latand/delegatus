import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEntry } from "@/lib/types";
import { pipelineRoleLookup } from "./roles";

/* Graph slice 1: a started pipeline's graph stays editable. Every port is a
   mock and the state directory is private to this file, so nothing here can
   reach a host, an account or the operator's registry. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-graph-edits-"));
const { adoptAttempt, createPipelineFromRequest, patchPipeline, tickPipelines } = await import("./engine");
const { registerPipelineTick } = await import("./controllerSignal");
const { loadPipelines, savePipelines } = await import("./store");
const { graphDigest, stageDigest } = await import("./stageDigest");
type PipelinePorts = import("./engine").PipelinePorts;
type Pipeline = import("./types").Pipeline;
type SpawnInput = Parameters<PipelinePorts["spawnAgent"]>[0];

registerPipelineTick(async () => {});
afterAll(() => fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true }));

const HEAD = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
const AGENT = { kind: "agent", role: "orchestrator", conversationId: "conversation_orchestrator" } as const;

function entry(pathname: string): FileEntry {
  return {
    path: pathname, root: "codex-sessions", name: path.basename(pathname), project: "viewer", title: "stage", engine: "codex",
    kind: "session", fmt: "codex", parent: null, mtime: 2_000, size: 10, activity: "idle", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null,
  };
}

function harness() {
  const messages = new Map<string, { text: string; ts: number }>();
  const spawns: SpawnInput[] = [];
  /* The persisted attempt as the spawn call found it: proof of what was bound
     before the engine was asked to launch anything. */
  const persistedAtSpawn: Array<Pipeline["runs"][number]["attempts"][number] | null> = [];
  let clock = 1_000_000;
  const ports: PipelinePorts = {
    exec: (rawCommand, rawArgs) => {
      const args = rawCommand === "timeout" ? rawArgs.slice(rawArgs.indexOf("git") + 1) : rawArgs;
      if (args[0] === "remote") return { code: 0, stdout: args[1] === "get-url" ? "https://example.invalid/project.git\n" : "origin\n", stderr: "" };
      if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
        const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
        if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${HEAD}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({ ok: true, repoDir, gitCommonDir: path.join(repoDir, ".git"), worktreeParent: path.dirname(repoDir) }),
    roleLookup: (roleId) => roleId === "builder"
      ? { engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: "Builder guidance" }
      : null,
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    spawnAgent: async (input, onReserved) => {
      spawns.push(structuredClone(input));
      const n = spawns.length;
      const run = loadPipelines()[0]?.runs.find((candidate) => candidate.stageId === input.membership.stageId);
      persistedAtSpawn.push(run?.attempts.at(-1) ? structuredClone(run.attempts.at(-1)!) : null);
      onReserved({ launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, accountId: "account-a" });
      return { launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, sessionId: `session-${n}`, transcript: `/codex/stage-${n}.jsonl`, paneId: `%${n}`, accountId: "account-a" };
    },
    paneAgentAlive: async () => true,
    stopStageAgent: async () => ({ outcome: "not-running" }),
    stopStagePane: async () => ({ outcome: "stopped" }),
    stageHostResident: async () => false,
    monotonicNow: () => Date.now(),
    worktreePresent: () => true,
    conversationAgentActive: async () => null,
    durableTurnEvidence: async () => null,
    headCwd: () => loadPipelines()[0]?.worktreeDir ?? null,
    lastMessage: (item) => messages.get(item.path) ?? null,
    pathForConversation: (id) => {
      const n = /^conversation_stage_(\d+)$/.exec(id)?.[1];
      return n ? `/codex/stage-${n}.jsonl` : null;
    },
    sourcePathAllowed: (pathname) => pathname.startsWith("/codex/") && pathname.endsWith(".jsonl"),
    conversationIdForPath: (pathname) => {
      if (pathname === "/codex/creator.jsonl") return "conversation_creator";
      const n = /stage-(\d+)\.jsonl$/.exec(pathname)?.[1];
      return n ? `conversation_stage_${n}` : null;
    },
    pipelineAdoptionCandidates: () => [],
    patchFlow: () => ({}),
    closeFlow: async () => ({}),
    getFlow: () => null,
    projectForCwd: () => "viewer",
    now: () => new Date((clock += 1_000)).toISOString(),
  };
  /** Ends the turn of the stage spawned `n`th with a verdict. */
  const finish = (n: number, status: "pass" | "fail") => {
    const pathname = `/codex/stage-${n}.jsonl`;
    messages.set(pathname, { text: `done\n\n\`\`\`json\n${JSON.stringify({ status, findings: status === "fail" ? ["broken"] : [] })}\n\`\`\``, ts: clock + 100_000 });
    return entry(pathname);
  };
  return { ports, spawns, persistedAtSpawn, finish, spawnedStages: () => spawns.map((spawn) => spawn.membership.stageId) };
}

const stage = (id: string, next: string | null, extra: Record<string, unknown> = {}) =>
  ({ id, kind: "run", role: { roleId: "builder" }, prompt: `Do ${id}`, next, ...extra });

async function started(ports: PipelinePorts, stages: unknown[]): Promise<string> {
  savePipelines([]);
  const created = await createPipelineFromRequest({ task: "Graph slice", spec: "AC", repoDir: "/repo", stages: stages as never, src: "/codex/creator.jsonl", publication: "internal" }, ports);
  if (!created.pipeline) throw new Error(created.error);
  await tickPipelines([], ports); // provision
  await tickPipelines([], ports); // spawn the entry stage
  return created.pipeline.id;
}

const current = () => loadPipelines()[0]!;
const attemptsOf = (stageId: string) => current().runs.find((run) => run.stageId === stageId)!.attempts;

test.each([
  { draft: false, action: "reorder-stage", label: "unrelated reorder" },
  { draft: false, action: "add-stage", label: "unrelated add" },
  { draft: true, action: "reorder-stage", label: "draft reorder" },
  { draft: true, action: "add-stage", label: "draft add" },
  { draft: true, action: "remove-stage", label: "unrelated remove" },
] as const)("review probe preserves legacy critic edge during $label", async ({ draft, action }) => {
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  const stages = [stage("prototype", "critic"),
    stage("critic", "publish", { role: { roleId: "visual-critic" }, onFail: { to: "proto-fix", maxRounds: 2 } }),
    stage("publish", null), stage("proto-fix", "critic")];
  let id: string;
  if (draft) {
    savePipelines([]);
    const created = await createPipelineFromRequest({ task: "Legacy critic", repoDir: "/repo", stages: stages as never,
      src: "/codex/creator.jsonl", publication: "internal", autoStart: false }, h.ports);
    expect(created.error).toBeUndefined();
    id = created.pipeline!.id;
  } else id = await started(h.ports, stages);
  // Model a saved pre-default definition: omitted exhaustion means advance.
  const legacyEdge = { to: "proto-fix", maxRounds: 2 };
  const saved = current();
  saved.stages.find(stage => stage.id === "critic")!.onFail = legacyEdge;
  savePipelines([saved]);
  const edited = await patchPipeline(id, action === "reorder-stage"
    ? { action, stageId: "publish", toIndex: 3 }
    : action === "add-stage" ? { action, stage: stage("extra", null) as never }
      : { action, stageId: "publish" }, h.ports);
  expect(edited.error).toBeUndefined();
  expect(current().stages.find(stage => stage.id === "critic")!.onFail).toEqual(legacyEdge);
});

test("a traversed legacy critic edge stays frozen through an unrelated reorder", async () => {
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  const id = await started(h.ports, [stage("prototype", "critic"),
    stage("critic", "publish", { role: { roleId: "visual-critic" }, onFail: { to: "proto-fix", maxRounds: 2 } }),
    stage("publish", null), stage("proto-fix", "critic"), stage("extra", null)]);
  const saved = current();
  const legacyEdge = { to: "proto-fix", maxRounds: 2 };
  saved.stages[1]!.onFail = legacyEdge;
  savePipelines([saved]);
  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(2, "fail")], h.ports);
  expect(current().cursor?.activatedBy).toMatchObject({ stageId: "critic", edge: "fail" });
  const refused = await patchPipeline(id, { action: "set-edge", stageId: "critic", edge: "fail",
    ...legacyEdge, onExhausted: "park" }, h.ports);
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("frozen evidence");
  expect((await patchPipeline(id, { action: "reorder-stage", stageIds: ["prototype", "critic", "extra", "proto-fix", "publish"] }, h.ports)).error).toBeUndefined();
  expect(current().stages.find(stage => stage.id === "critic")!.onFail).toEqual(legacyEdge);
});

test.each([undefined, "park", "advance", "stop-after-fix"] as const)("critic creation and graph edits preserve exhaustion policy %s", async policy => {
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  const edge = { to: "proto-fix", maxRounds: 2, ...(policy ? { onExhausted: policy } : {}) };
  const critic = stage("critic", "publish", { role: { roleId: "visual-critic" }, onFail: edge });
  const id = await started(h.ports, [stage("prototype", "critic"), critic,
    stage("proto-fix", "critic"), stage("publish", null)]);
  const expected = { ...edge, onExhausted: policy ?? "park" };
  expect(current().stages.find(stage => stage.id === "critic")!.onFail).toEqual(expected);
  const edited = await patchPipeline(id, { action: "set-edge", stageId: "critic", edge: "fail", ...edge }, h.ports);
  expect(edited.error).toBeUndefined();
  expect(current().stages.find(stage => stage.id === "critic")!.onFail).toEqual(expected);
  const added = await patchPipeline(id, { action: "add-stage", stage: { ...critic, id: "second-critic" } as never }, h.ports);
  expect(added.error).toBeUndefined();
  expect(current().stages.find(stage => stage.id === "second-critic")!.onFail).toEqual(expected);
});

test("a cap-only edit persists, changes the stale-write digest and leaves a running attempt's cap bound", async () => {
  const h = harness();
  const cap = 8 * 2 ** 30;
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  const original = structuredClone(attemptsOf("one")[0]!.definition);
  const digest = stageDigest(current().stages[0]!);
  const edited = await patchPipeline(id, { action: "override-stage", stageId: "one", agentMemoryMaxBytes: cap, expectedStageDigest: digest }, h.ports, AGENT);
  expect(edited.error).toBeUndefined();
  expect(current().stages[0]!.agentMemoryMaxBytes).toBe(cap);
  expect(attemptsOf("one")[0]!.definition).toEqual(original);
  expect(stageDigest(current().stages[0]!)).not.toBe(digest);
  expect(await patchPipeline(id, { action: "override-stage", stageId: "one", agentMemoryMaxBytes: null, expectedStageDigest: digest }, h.ports, AGENT))
    .toMatchObject({ status: 409, code: "STAGE_CHANGED" });
  expect((await patchPipeline(id, { action: "override-stage", stageId: "one", agentMemoryMaxBytes: 0 }, h.ports, AGENT)).status).toBe(400);
  expect(current().stages[0]!.agentMemoryMaxBytes).toBe(cap);
  expect((await patchPipeline(id, { action: "override-stage", stageId: "one", agentMemoryMaxBytes: null }, h.ports, AGENT)).error).toBeUndefined();
  expect(current().stages[0]!.agentMemoryMaxBytes).toBeNull();
});

test("an attempt binds its stage definition before the spawn call, and an edit under it applies from the next attempt", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("build", "verify"), stage("verify", null, { onFail: { to: "build", maxRounds: 2 } })]);

  /* The attempt that reached spawnAgent was already persisted with its definition. */
  expect(h.spawns).toHaveLength(1);
  expect(h.persistedAtSpawn[0]?.state).toBe("spawning");
  expect(h.persistedAtSpawn[0]?.definition).toMatchObject({ "prompt": "Do build", account: null });
  const runningDefinition = structuredClone(attemptsOf("build")[0]!.definition);
  const runningRole = structuredClone(attemptsOf("build")[0]!.effectiveRole);

  const edited = await patchPipeline(id, { action: "override-stage", stageId: "build", "prompt": "Do build again", effort: "high" }, h.ports, AGENT);
  expect(edited.error).toBeUndefined();
  expect(edited.graphEdit).toMatchObject({ action: "override-stage", stageId: "build", effect: "pending-next-attempt", appliesFromAttempt: 2 });

  /* The live attempt is untouched; the stage carries the edit. */
  expect(attemptsOf("build")[0]!.definition).toEqual(runningDefinition);
  expect(attemptsOf("build")[0]!.effectiveRole).toEqual(runningRole);
  expect(current().stages[0]!.prompt).toBe("Do build again");

  /* Ticks while the turn is open never launch the stage twice. */
  await tickPipelines([], h.ports);
  expect(h.spawns).toHaveLength(1);
  expect(h.spawns[0]!.role.effort).toBe("medium");

  await tickPipelines([h.finish(1, "pass")], h.ports); // build passes → verify
  await tickPipelines([], h.ports); // spawn verify
  await tickPipelines([h.finish(2, "fail")], h.ports); // verify fails → build again
  await tickPipelines([], h.ports); // spawn build attempt 2

  expect(h.spawnedStages()).toEqual(["build", "verify", "build"]);
  const [first, second] = attemptsOf("build");
  expect(first!.definition).toEqual(runningDefinition);
  expect(second!.definition).toMatchObject({ "prompt": "Do build again" });
  expect(second!.effectiveRole.effort).toBe("high");
  expect(h.spawns[2]!.role.effort).toBe("high");
});

test("an edit to a stage that has not started yet is applied to its first attempt", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("build", "verify"), stage("verify", null)]);
  const edited = await patchPipeline(id, { action: "override-stage", stageId: "verify", "prompt": "Verify the edit" }, h.ports, AGENT);
  expect(edited.graphEdit).toMatchObject({ effect: "applied", appliesFromAttempt: 1 });
  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  expect(attemptsOf("verify")[0]!.definition).toMatchObject({ "prompt": "Verify the edit" });
});

test("after an engine override the board's projection, as the client patches it in, draws the new engine on an unlaunched stage and names it as next on a launched one", async () => {
  const { filesReadSummary } = await import("@/lib/filesReadSummary");
  const { BoardEncoder } = await import("@/lib/boardEncoding");
  const { applyBoardDelta } = await import("@/lib/boardDelta");
  const { stageIdentity } = await import("@/components/kanban/stageIdentity");
  const { loadPipelinesForProjection } = await import("./store");
  const h = harness();
  const id = await started(h.ports, [stage("build", "verify"), stage("verify", null)]);
  /* The board read: the summary projection of every stored lane, encoded the
     way /api/files sends it, and the client's copy patched from the delta. */
  const encoder = new BoardEncoder();
  const read = (at: number) => encoder.encode("summary", "epoch", { ...filesReadSummary([], loadPipelinesForProjection()), readProjection: "board-summary" }, at);
  const before = read(1);
  const seen = JSON.parse(before.body) as Record<string, unknown>;
  const lane = (board: Record<string, unknown>) => (board.pipelines as Pipeline[]).find((pipeline) => pipeline.id === id)!;
  const identity = (board: Record<string, unknown>, stageId: string) => stageIdentity(lane(board), lane(board).stages.find((item) => item.id === stageId)!);
  expect(identity(seen, "build")).toMatchObject({ engine: "codex", model: "gpt-5.6-sol", source: "launched", next: null });
  expect(identity(seen, "verify")).toMatchObject({ engine: "codex", model: "gpt-5.6-sol", source: "configured", next: null });

  for (const stageId of ["verify", "build"]) {
    const edited = await patchPipeline(id, { action: "override-stage", stageId, engine: "claude", model: "opus", effort: "high" }, h.ports, AGENT);
    expect(edited.error).toBeUndefined();
  }

  const after = read(2);
  expect(after.delta).toBeDefined();
  const patched = applyBoardDelta(seen, JSON.parse(after.delta!.body));
  /* The delta carries the whole answer: no reload sees anything else. */
  expect(patched).toEqual(JSON.parse(after.body));
  expect(identity(patched, "verify")).toEqual({ engine: "claude", model: "opus", modelLabel: "Opus 5.5", effort: "high", source: "configured", modelIsDefault: true, next: null });
  expect(identity(patched, "build")).toMatchObject({
    engine: "codex", model: "gpt-5.6-sol", source: "launched",
    next: { engine: "claude", model: "opus", modelLabel: "Opus 5.5", effort: "high" },
  });
});

test("pass edges decide execution; reordering the array alone changes nothing that runs", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);

  /* During one's open turn: append three (two → three), then move two to the end of the array. */
  const added = await patchPipeline(id, { action: "add-stage", after: "two", stage: stage("three", null) as never }, h.ports, AGENT);
  expect(added.error).toBeUndefined();
  const moved = await patchPipeline(id, { action: "reorder-stage", stageId: "two", toIndex: 2 }, h.ports, AGENT);
  expect(moved.error).toBeUndefined();
  expect(current().stages.map((item) => item.id)).toEqual(["one", "three", "two"]);
  expect(current().stages.map((item) => [item.id, item.next])).toEqual([["one", "two"], ["three", null], ["two", "three"]]);
  expect(current().runs.map((run) => run.stageId)).toEqual(["one", "three", "two"]);
  expect(attemptsOf("one")).toHaveLength(1);

  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(2, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(3, "pass")], h.ports);
  expect(h.spawnedStages()).toEqual(["one", "two", "three"]);
  expect(current().state).toBe("completed");
});

test("rewiring pass edges during the first turn changes the order stages run in", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);

  expect((await patchPipeline(id, { action: "add-stage", stage: stage("three", null) as never }, h.ports, AGENT)).error).toBeUndefined();
  /* two → three from the append; now route one → three → two. */
  expect((await patchPipeline(id, { action: "set-edge", stageId: "two", edge: "pass", to: null }, h.ports, AGENT)).error).toBeUndefined();
  expect((await patchPipeline(id, { action: "set-edge", stageId: "three", edge: "pass", to: "two" }, h.ports, AGENT)).error).toBeUndefined();
  expect((await patchPipeline(id, { action: "set-edge", stageId: "one", edge: "pass", to: "three" }, h.ports, AGENT)).error).toBeUndefined();
  /* The array still lists two before three. */
  expect(current().stages.map((item) => item.id)).toEqual(["one", "two", "three"]);

  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(2, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(3, "pass")], h.ports);
  expect(h.spawnedStages()).toEqual(["one", "three", "two"]);
  expect(attemptsOf("three")[0]!.activatedBy).toEqual({ stageId: "one", attempt: 1, edge: "pass" });
  expect(attemptsOf("two")[0]!.activatedBy).toEqual({ stageId: "three", attempt: 1, edge: "pass" });
  expect(current().state).toBe("completed");

  /* A traversed pass edge stays the evidence it is. */
  const frozen = await patchPipeline(id, { action: "set-edge", stageId: "one", edge: "pass", to: "two" }, h.ports, AGENT);
  expect(frozen.status).toBe(409);
});

test("a stage with attempts keeps its place in the array", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  const refused = await patchPipeline(id, { action: "reorder-stage", stageId: "one", toIndex: 1 }, h.ports, AGENT);
  expect(refused.status).toBe(409);
  expect(current().stages.map((item) => item.id)).toEqual(["one", "two"]);
});

test("add-stage may not insert before a started stage, and inserting after the running stage still routes through the new stage", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  const before = structuredClone(current());

  /* At the front the new stage would be a head nothing routes to, and one would move. */
  const front = await patchPipeline(id, { action: "add-stage", index: 0, stage: stage("zero", null) as never }, h.ports, AGENT);
  expect(front.status).toBe(409);
  expect(front.graphEdit).toBeUndefined();
  expect(current().stages).toEqual(before.stages);
  expect(current().runs).toEqual(before.runs);
  expect(current().graphEdits).toEqual(before.graphEdits);

  const after = await patchPipeline(id, { action: "add-stage", after: "one", index: 1, stage: stage("between", null) as never }, h.ports, AGENT);
  expect(after.error).toBeUndefined();
  expect(current().stages.map((item) => [item.id, item.next])).toEqual([["one", "between"], ["between", "two"], ["two", null]]);

  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(2, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(3, "pass")], h.ports);
  expect(h.spawnedStages()).toEqual(["one", "between", "two"]);
  expect(current().state).toBe("completed");
});

test("a completed pipeline refuses graph edits, because no attempt would ever run them", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  await tickPipelines([h.finish(1, "pass")], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish(2, "pass")], h.ports);
  expect(current().state).toBe("completed");

  const completed = structuredClone(current());
  for (const request of [
    { action: "add-stage", stage: stage("three", null) },
    { action: "override-stage", stageId: "two", effort: "high" },
    { action: "set-edge", stageId: "two", edge: "fail", to: "one" },
    { action: "reorder-stage", stageIds: ["one", "two"] },
  ] as const) {
    const refused = await patchPipeline(id, request as never, h.ports, AGENT);
    expect(refused.status).toBe(409);
    expect(refused.graphEdit).toBeUndefined();
  }
  expect(current()).toEqual(completed);
});

test("a launch re-issued after the controller was unavailable keeps the definition bound before the edit", async () => {
  const h = harness();
  const baseSpawn = h.ports.spawnAgent;
  let calls = 0;
  h.ports.spawnAgent = async (input, onReserved) => {
    calls += 1;
    if (calls === 1) {
      h.spawns.push(structuredClone(input));
      throw new Error("structured delivery controller is unavailable");
    }
    return baseSpawn(input, onReserved);
  };
  const id = await started(h.ports, [stage("build", "verify"), stage("verify", null)]);

  const bounced = attemptsOf("build");
  expect(bounced).toHaveLength(1);
  expect(bounced[0]!.state).toBe("pending");
  expect(bounced[0]!.controllerWait).toMatchObject({ rounds: 1 });
  const boundDefinition = structuredClone(bounced[0]!.definition);
  const boundRole = structuredClone(bounced[0]!.effectiveRole);
  expect(boundRole.effort).toBe("medium");

  const edited = await patchPipeline(id, { action: "override-stage", stageId: "build", "prompt": "Do build differently", effort: "high" }, h.ports, AGENT);
  expect(edited.graphEdit).toMatchObject({ effect: "pending-next-attempt", appliesFromAttempt: 2 });

  for (let tick = 0; tick < 5 && calls < 2; tick += 1) await tickPipelines([], h.ports);
  expect(calls).toBe(2);
  expect(attemptsOf("build")).toHaveLength(1);
  expect(attemptsOf("build")[0]!.state).toBe("running");
  expect(attemptsOf("build")[0]!.definition).toEqual(boundDefinition);
  expect(attemptsOf("build")[0]!.effectiveRole).toEqual(boundRole);
  expect(h.spawns[1]!.role.effort).toBe("medium");
  expect(h.persistedAtSpawn.at(-1)!.definition).toEqual(boundDefinition);
  expect(current().stages[0]!.effectiveRole.effort).toBe("high");
});

test("two editors holding the same read: the second write is refused with STAGE_CHANGED and nothing is changed", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  const read = current();
  const seenStage = stageDigest(read.stages[1]!);
  const seenGraph = graphDigest(read.stages);

  expect((await patchPipeline(id, { action: "override-stage", stageId: "two", "prompt": "first editor", expectedStageDigest: seenStage }, h.ports, AGENT)).error).toBeUndefined();
  const second = await patchPipeline(id, { action: "override-stage", stageId: "two", "prompt": "second editor", expectedStageDigest: seenStage }, h.ports, AGENT);
  expect(second).toMatchObject({ status: 409, code: "STAGE_CHANGED", field: "expectedStageDigest" });
  expect(current().stages[1]!.prompt).toBe("first editor");

  /* An edge is part of the stage it leaves. */
  const oneDigest = stageDigest(current().stages[0]!);
  expect((await patchPipeline(id, { action: "add-stage", stage: stage("three", null) as never, expectedStageDigest: graphDigest(current().stages) }, h.ports, AGENT)).error).toBeUndefined();
  const staleEdge = await patchPipeline(id, { action: "set-edge", stageId: "two", edge: "pass", to: null, expectedStageDigest: stageDigest(read.stages[1]!) }, h.ports, AGENT);
  expect(staleEdge).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
  expect((await patchPipeline(id, { action: "set-edge", stageId: "one", edge: "pass", to: "three", expectedStageDigest: oneDigest }, h.ports, AGENT)).error).toBeUndefined();

  /* Structural edits guard the whole ordered graph. */
  const before = structuredClone(current().stages);
  const staleAdd = await patchPipeline(id, { action: "add-stage", stage: stage("four", null) as never, expectedStageDigest: seenGraph }, h.ports, AGENT);
  expect(staleAdd).toMatchObject({ status: 409, code: "STAGE_CHANGED", field: "expectedStageDigest" });
  const staleMove = await patchPipeline(id, { action: "reorder-stage", stageId: "three", toIndex: 1, expectedStageDigest: seenGraph }, h.ports, AGENT);
  expect(staleMove).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
  expect(current().stages).toEqual(before);
});

test("a paused pipeline accepts graph edits and a closed one refuses every one of them", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  expect((await patchPipeline(id, { action: "pause" }, h.ports, AGENT)).error).toBeUndefined();
  expect((await patchPipeline(id, { action: "add-stage", stage: stage("three", null) as never }, h.ports, AGENT)).error).toBeUndefined();
  expect((await patchPipeline(id, { action: "override-stage", stageId: "three", "prompt": "while paused" }, h.ports, AGENT)).error).toBeUndefined();
  expect(current().state).toBe("paused");

  expect((await patchPipeline(id, { action: "close" }, h.ports)).error).toBeUndefined();
  const closed = structuredClone(current());
  for (const request of [
    { action: "add-stage", stage: stage("four", null) },
    { action: "reorder-stage", stageId: "three", toIndex: 1 },
    { action: "set-edge", stageId: "two", edge: "pass", to: null },
    { action: "override-stage", stageId: "three", "prompt": "after close" },
  ] as const) {
    expect((await patchPipeline(id, request as never, h.ports, AGENT)).status).toBe(409);
  }
  expect(current()).toEqual(closed);
});

test("every accepted graph edit is recorded with who made it", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  await patchPipeline(id, { action: "add-stage", stage: stage("three", null) as never }, h.ports, AGENT);
  await patchPipeline(id, { action: "set-edge", stageId: "two", edge: "pass", to: null }, h.ports);
  await patchPipeline(id, { action: "override-stage", stageId: "one", effort: "high" }, h.ports, AGENT);
  /* A refused edit leaves no record. */
  await patchPipeline(id, { action: "reorder-stage", stageId: "one", toIndex: 2 }, h.ports, AGENT);

  expect(current().graphEdits?.map(({ seq, action, stageId, actor, effect, appliesFromAttempt }) => ({ seq, action, stageId, actor, effect, appliesFromAttempt }))).toEqual([
    { seq: 1, action: "add-stage", stageId: "three", actor: AGENT, effect: "applied", appliesFromAttempt: 1 },
    { seq: 2, action: "set-edge", stageId: "two", actor: { kind: "operator" }, effect: "applied", appliesFromAttempt: null },
    { seq: 3, action: "override-stage", stageId: "one", actor: AGENT, effect: "pending-next-attempt", appliesFromAttempt: 2 },
  ]);
  expect(current().graphEdits![0]!.summary).toContain("three");
});

test("short stage and graph digests accept current reads, refuse stale reads and keep full reads", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("one", "two"), stage("two", null)]);
  const seen = stageDigest(current().stages[1]!);
  expect((await patchPipeline(id, { action: "override-stage", stageId: "two", prompt: "short edit", expectedStageDigest: seen.slice(0, 8).toUpperCase() }, h.ports, AGENT)).error).toBeUndefined();
  expect(await patchPipeline(id, { action: "override-stage", stageId: "two", prompt: "stale", expectedStageDigest: seen.slice(0, 8) }, h.ports, AGENT)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
  const full = stageDigest(current().stages[1]!);
  expect((await patchPipeline(id, { action: "override-stage", stageId: "two", prompt: "full edit", expectedStageDigest: full }, h.ports, AGENT)).error).toBeUndefined();
  const graph = graphDigest(current().stages);
  expect((await patchPipeline(id, { action: "add-stage", stage: stage("three", null) as never, expectedStageDigest: graph.slice(0, 7) }, h.ports, AGENT)).error).toBeUndefined();
  expect(await patchPipeline(id, { action: "add-stage", stage: stage("four", null) as never, expectedStageDigest: graph.slice(0, 8) }, h.ports, AGENT)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
});

test("override-stage refuses persistent for a builder without changing the saved stage", async () => {
  const h = harness();
  const id = await started(h.ports, [stage("build", null)]);
  const before = current().stages[0]!;
  const edited = await patchPipeline(id, {
    action: "override-stage", stageId: "build", model: "gpt-6.3-astra", effort: "persistent",
  }, h.ports, AGENT);
  expect(edited.status).toBe(400);
  expect(edited.error).toContain("deep-investigator");
  expect(current().stages[0]).toEqual(before);
});

test("fallback adoption cannot attach persistent reasoning to a builder attempt", async () => {
  const h = harness();
  await started(h.ports, [stage("build", null)]);
  const lane = current();
  const child = {
    sourceConversationId: lane.runs[0]!.attempts[0]!.conversationId!,
    launchId: "launch-child", conversationId: "conversation_child", sessionId: "session-child",
    agentPath: "/codex/child.jsonl", paneId: null, startedAt: null,
  };
  const runtime = { engine: "codex" as const, model: "gpt-6.3-astra", effort: "persistent" };
  expect(adoptAttempt(lane, "build", { ...child, runtime })).toBeNull();
  expect(lane.runs[0]!.attempts).toHaveLength(1);
  expect(adoptAttempt(lane, "build", { ...child, runtime: { ...runtime, effort: "ultra" } })?.effectiveRole.effort).toBe("ultra");
});
