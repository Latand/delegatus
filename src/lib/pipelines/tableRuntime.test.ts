import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEntry } from "@/lib/types";

/* An order about engine, model or effort is a value in the project's role
   table. Every stage that starts after the change runs it; a value the stage's
   creator named, and work that already runs, stay. Every port is a mock, the
   role table is the real store in a state directory of this file's own. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-table-runtime-"));
const { createPipelineFromRequest, reportStageCompletion, tickPipelines, patchPipeline } = await import("./engine");
const { registerPipelineTick } = await import("./controllerSignal");
const { loadPipelines, savePipelines } = await import("./store");
const { pipelineRoleLookup } = await import("./roles");
const { namedStageRuntime, plannedStagesNamingAnotherRuntime, stageRowKey, tableForBoundWork, takeTableRuntime } = await import("./tableRuntime");
const { changeProjectRoleMapping, changeRoleMapping, loadRoleDefinitions, roleMappingRow } = await import("@/lib/roles/store");
const { orchestratorRoleTable } = await import("@/lib/orchestrator/prompt");
type PipelinePorts = import("./engine").PipelinePorts;
type PipelineStage = import("./types").PipelineStage;

registerPipelineTick(async () => {});
afterAll(() => fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true }));

const OLD = { engine: "codex" as const, model: "gpt-5.6-sol", effort: "medium" };
const NEW = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high" };
const NAMED = { engine: "claude" as const, model: "opus", effort: "high" };

beforeEach(() => {
  savePipelines([]);
  fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "role-project-rows.json"), { force: true });
  changeRoleMapping({ builder: { config: OLD } }, {});
});

const HEAD = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
const agent = (conversationId: string) => ({ kind: "agent", role: "builder", conversationId }) as const;

function entry(pathname: string): FileEntry {
  return {
    path: pathname, root: "codex-sessions", name: path.basename(pathname), project: "viewer", title: "stage", engine: "codex",
    kind: "session", fmt: "codex", parent: null, mtime: 2_000, size: 10, activity: "idle", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null,
  };
}

function harness() {
  const messages = new Map<string, { text: string; ts: number }>();
  const launches: { engine: string; model: string | null; effort: string | null }[] = [];
  let clock = 1_000_000;
  const ports: PipelinePorts = {
    exec: async (command, args) => {
      if (command === "timeout") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "remote" && args[1] === "get-url") return { code: 0, stdout: "https://forge.example/repo.git\n", stderr: "" };
      if (args.length === 1 && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
      if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
        const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
        if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: `${current()?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${HEAD}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({ ok: true, repoDir, gitCommonDir: path.join(repoDir, ".git"), worktreeParent: path.dirname(repoDir) }),
    roleLookup: pipelineRoleLookup,
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    spawnAgent: async (input, onReserved) => {
      launches.push({ engine: input.role.engine, model: input.role.model, effort: input.role.effort });
      const n = launches.length;
      onReserved({ launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, accountId: "account-a" });
      return { launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, sessionId: `session-${n}`, transcript: `/codex/stage-${n}.jsonl`, paneId: `%${n}`, accountId: "account-a" };
    },
    paneAgentAlive: async () => false,
    stopStageAgent: async () => ({ outcome: "not-running" }),
    stopStagePane: async () => ({ outcome: "stopped" }),
    stageHostResident: async () => false,
    monotonicNow: () => Date.now(),
    worktreePresent: () => true,
    conversationAgentActive: async () => null,
    durableTurnEvidence: async (_engine, pathname) => {
      const message = messages.get(pathname);
      return message ? { turn: "terminal", message, lastRecordAt: message.ts } : null;
    },
    headCwd: () => current()?.worktreeDir ?? null,
    lastMessage: (item) => messages.get(item.path) ?? null,
    pathForConversation: (id) => { const n = /^conversation_stage_(\d+)$/.exec(id)?.[1]; return n ? `/codex/stage-${n}.jsonl` : null; },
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
  /** The stage spawned `n`th reports and its turn ends; the tick after it starts what follows. */
  const settle = async (n: number, verdict: "pass" | "fail" = "pass") => {
    await reportStageCompletion({ verdict, summary: `${verdict} from ${n}` }, agent(`conversation_stage_${n}`), ports);
    const pathname = `/codex/stage-${n}.jsonl`;
    messages.set(pathname, { text: "Done.", ts: clock + 100_000 });
    await tickPipelines([entry(pathname)], ports);
    await tickPipelines([], ports);
  };
  return { ports, settle, launches };
}

type StageInput = Record<string, unknown> & { id: string };
const chain = (stages: StageInput[]) => stages.map((stage, index) => ({ kind: "run", role: { roleId: "builder" }, prompt: `Do ${stage.id}`, next: stages[index + 1]?.id ?? null, ...stage }));
async function create(ports: PipelinePorts, stages: StageInput[], autoStart = true): Promise<string> {
  const created = await createPipelineFromRequest({ task: "Follow the table", publication: "internal", spec: "AC", repoDir: "/repo", stages: chain(stages) as never, src: "/codex/creator.jsonl", autoStart }, ports);
  if (!created.pipeline) throw new Error(created.error);
  driven = created.pipeline.id;
  if (autoStart) { await tickPipelines([], ports); await tickPipelines([], ports); }
  return created.pipeline.id;
}
/* The lane the harness drives; the last one created until a test names another. */
let driven: string | null = null;
const current = () => loadPipelines().find((pipeline) => pipeline.id === driven)!;
const stageOf = (id: string) => loadPipelines().flatMap((pipeline) => pipeline.stages).find((stage) => stage.id === id)!;
const attemptsOf = (id: string) => loadPipelines().flatMap((pipeline) => pipeline.runs).filter((run) => run.stageId === id).flatMap((run) => run.attempts);
const plannedDiffering = () => plannedStagesNamingAnotherRuntime(loadPipelines(), new Set(["builder"]), (project, row) => roleMappingRow(loadRoleDefinitions(project), row));

test("an order in the project's table reaches every stage that starts after it; a named stage and a running one stay", async () => {
  const h = harness();
  const planned = Array.from({ length: 10 }, (_, index) => `planned-${index + 1}`);
  /* A pipeline holds up to eight stages: the ten stand in the running one and in a draft that starts after the order. */
  const draft = await create(h.ports, planned.slice(5).map((id) => ({ id })), false);
  const lane = await create(h.ports, [{ id: "running" }, { id: "named", ...NAMED }, ...planned.slice(0, 5).map((id) => ({ id }))]);
  expect(h.launches).toEqual([OLD]);
  const running = structuredClone(attemptsOf("running")[0]!.effectiveRole);

  expect(changeProjectRoleMapping(current().project, { builder: { config: NEW } }, {}).state).toBe("written");
  /* The next seat's table is read from the store, so it names the order nobody told it about. */
  const table = orchestratorRoleTable(loadRoleDefinitions(current().project));
  const builderRow = table.split("\n").find((line) => line.startsWith("| builder "))!;
  expect(builderRow).toContain(NEW.model);
  expect(builderRow).not.toContain(OLD.model);
  /* The write's answer names the one planned stage it does not reach. */
  expect(plannedDiffering()).toMatchObject([{ stageId: "named", ...NAMED, named: ["engine", "model"] }]);

  await tickPipelines([], h.ports);
  expect(h.launches).toHaveLength(1);
  expect(attemptsOf("running")[0]!.effectiveRole).toEqual(running);
  for (let n = 1; n <= 7; n += 1) await h.settle(n);
  expect(loadPipelines().find((pipeline) => pipeline.id === lane)!.state).toBe("completed");
  driven = draft;
  expect((await patchPipeline(draft, { action: "start" }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  for (let n = 8; n <= 12; n += 1) await h.settle(n);
  expect(h.launches).toEqual([OLD, NAMED, ...planned.map(() => NEW)]);
  for (const id of planned) expect(attemptsOf(id)[0]!.effectiveRole).toMatchObject(NEW);
  /* The records keep who named what. */
  expect(namedStageRuntime(stageOf("named"))).toEqual({ engine: true, model: true, effort: true });
  expect(namedStageRuntime(stageOf("planned-3"))).toEqual({ engine: false, model: false, effort: false });
}, 60_000);

test("a row that ended gives the later stages the machine's value back, and another project never sees it", async () => {
  const h = harness();
  await create(h.ports, [{ id: "first" }, { id: "second" }]);
  const now = Date.now();
  changeProjectRoleMapping("another-project", { builder: { config: NEW } }, {});
  changeProjectRoleMapping(current().project, { builder: { config: NEW } }, { now: now - 120_000, until: new Date(now - 60_000).toISOString() });
  await h.settle(1);
  expect(h.launches).toEqual([OLD, OLD]);
});

test("a machine-wide change reaches the planned stages of a project without a row of its own", async () => {
  const h = harness();
  await create(h.ports, [{ id: "first" }, { id: "second" }]);
  changeRoleMapping({ builder: { config: NEW } }, {});
  await h.settle(1);
  expect(h.launches).toEqual([OLD, NEW]);
});

test("a draft that waited across the change starts on the new value", async () => {
  const h = harness();
  const id = await create(h.ports, [{ id: "first" }], false);
  changeProjectRoleMapping(current().project, { builder: { config: NEW } }, {});
  expect((await patchPipeline(id, { action: "start" }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.launches).toEqual([NEW]);
});

test("a later round of a finished stage reads the table, and an unreadable project file leaves the planned value", async () => {
  const h = harness();
  await create(h.ports, [{ id: "build" }, { id: "check", onFail: { to: "build", maxRounds: 3 } }]);
  await h.settle(1);
  changeProjectRoleMapping(current().project, { builder: { config: NEW } }, {});
  await h.settle(2, "fail");
  expect(h.launches).toEqual([OLD, OLD, NEW]);
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "role-project-rows.json"), "{");
  await h.settle(3);
  expect(h.launches).toHaveLength(4);
  expect(attemptsOf("check")[1]!.startedAt).toBeTruthy();
});

test("override-stage names only what it was sent; the rest keeps following the table", async () => {
  const h = harness();
  const id = await create(h.ports, [{ id: "first" }, { id: "second" }]);
  const answer = await patchPipeline(id, { action: "override-stage", stageId: "second", effort: "low" }, h.ports);
  expect(answer.error).toBeUndefined();
  expect(namedStageRuntime(stageOf("second"))).toEqual({ engine: false, model: false, effort: true });
  changeProjectRoleMapping(current().project, { builder: { config: NEW } }, {});
  await h.settle(1);
  expect(h.launches[1]).toEqual({ ...NEW, effort: "low" });
});

/* Work that runs keeps its runtime: the table is read again only by a fresh start. */
const OPERATOR = { kind: "operator" } as const;
const ORDERS = {
  machine: (config: typeof NAMED) => { changeRoleMapping({ builder: { config } }, {}); },
  project: (config: typeof NAMED) => { changeProjectRoleMapping(current().project, { builder: { config } }, {}); },
};
/** A lane whose first stage runs without a terminal, so its runtime can be switched and recovered. */
async function runningLane() {
  const h = harness();
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (...args) => ({ ...await spawn(...args), paneId: null });
  return { ...h, id: await create(h.ports, [{ id: "build", access: "read-only" }, { id: "check", access: "read-only", onFail: { to: "build", maxRounds: 3 } }]) };
}

for (const [row, order] of Object.entries(ORDERS)) for (const earlier of [false, true]) {
  test(`an effort-only switch of running work keeps its engine and model after the ${row}'s row changed (earlier override: ${earlier})`, async () => {
    const h = await runningLane();
    if (earlier) expect((await patchPipeline(h.id, { action: "override-stage", stageId: "build", effort: "high" }, h.ports)).error).toBeUndefined();
    order(NAMED);
    const answer = await patchPipeline(h.id, { action: "override-stage", stageId: "build", effort: "low", applyNow: true }, h.ports, OPERATOR);
    expect(answer.error).toBeUndefined();
    expect(answer.runtimeSwitch).toMatchObject({ mode: "fork", from: OLD, to: { ...OLD, effort: "low", accountId: "account-a" } });
    expect(stageOf("build").effectiveRole).toMatchObject({ ...OLD, effort: "low" });
    expect(namedStageRuntime(stageOf("build"))).toEqual({ engine: false, model: false, effort: true });
  });
}

test("a switch that names an engine moves running work to the table's model on it", async () => {
  const h = await runningLane();
  h.ports.resolveProjectSpawn = (engine) => ({ kind: "available", account: { engine, accountId: "account-b" } }) as never;
  ORDERS.project(NAMED);
  const answer = await patchPipeline(h.id, { action: "override-stage", stageId: "build", engine: "claude", applyNow: true }, h.ports, OPERATOR);
  expect(answer.runtimeSwitch).toMatchObject({ mode: "handoff", to: NAMED });
});

test("an effort-only switch keeps the model a conversation already moved to, before its attempt's record follows", async () => {
  const h = await runningLane();
  ORDERS.project(NAMED);
  h.ports.conversationGeneration = () => ({ ...NEW, serviceTier: null, accountId: "account-a", sessionId: "session-1", agentPath: "/codex/stage-1.jsonl" });
  const answer = await patchPipeline(h.id, { action: "override-stage", stageId: "build", effort: "low", applyNow: true }, h.ports, OPERATOR);
  expect(attemptsOf("build")[0]!.effectiveRole).toMatchObject(OLD);
  expect(answer.runtimeSwitch).toMatchObject({ mode: "fork", to: { ...NEW, effort: "low" } });
});

for (const cut of ["restart", "host-death", "limit"] as const) {
  test(`work cut by a ${cut} after an effort-only override stays on its engine; the next fresh round reads the table`, async () => {
    const h = await runningLane();
    ORDERS.project(NAMED);
    expect((await patchPipeline(h.id, { action: "override-stage", stageId: "build", effort: "low" }, h.ports)).error).toBeUndefined();
    const at = Date.parse(h.ports.now());
    const read = h.ports.durableTurnEvidence;
    let ended = false;
    h.ports.durableTurnEvidence = async (engine, pathname, ...rest) => {
      if (pathname !== "/codex/stage-1.jsonl" || ended) return read(engine, pathname, ...rest);
      const history = { message: null, lastRecordAt: at, promptCount: 1, promptHistoryComplete: true, lastExternalPromptIndex: -1 };
      return cut === "limit"
        ? { ...history, turn: "terminal", terminalProviderMessage: { text: "You've hit your usage limit", errorClass: "usage_limit_exceeded", ts: at } }
        : { ...history, turn: "busy" };
    };
    if (cut === "restart") {
      const recordedAt = h.ports.now();
      h.ports.conversationRestartCut = (id) => id === "conversation_stage_1" ? { recordedAt } : null;
      h.ports.conversationTurnInterrupted = async (id) => id === "conversation_stage_1" ? "dead" : null;
      h.ports.stopInterruptedStageAgent = async () => ({ outcome: "stopped" });
    }
    if (cut === "host-death") {
      const lanes = loadPipelines();
      const now = h.ports.now();
      lanes[0]!.runs[0]!.attempts[0]!.providerWait = { condition: { kind: "host_death", label: "stage host died without output", scope: null, resetLabel: null },
        accountId: null, text: "stage host died without output", turnTs: at, tries: 0, startedAt: now, resumeAt: now, resetsAt: null };
      savePipelines(lanes);
    }
    for (let n = 0; n < 4; n += 1) await tickPipelines([entry("/codex/stage-1.jsonl")], h.ports);
    const kept = { ...OLD, effort: "low" };
    if (cut === "limit") {
      /* The limit waits on the work's own engine: nothing is launched on the table's. */
      expect(attemptsOf("build")).toHaveLength(1);
      expect(attemptsOf("build")[0]!.providerWait?.condition.kind).toBe("usage_limit");
      expect(h.launches).toEqual([OLD]);
      expect(stageOf("build").effectiveRole).toMatchObject(kept);
      return;
    }
    expect(h.launches).toEqual([OLD, kept]);
    if (cut === "restart") expect(attemptsOf("build")[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "restart" });
    ended = true;
    await h.settle(2);
    await h.settle(3, "fail");
    /* The check started after the order, and so did the build's second round, with the effort named for it. */
    expect(h.launches.slice(2)).toEqual([NAMED, { ...NAMED, effort: "low" }]);
  });
}

/** The stage's host is gone past the grace with no word from it: each pass is one lost host and its rerun. */
async function loseHost(h: Awaited<ReturnType<typeof runningLane>>, n: number, passes = 3): Promise<void> {
  h.ports.conversationHostUnavailableSince = async (id) => id === `conversation_stage_${n}` ? new Date(Date.parse(h.ports.now()) - 10 * 60_000).toISOString() : null;
  for (let pass = 0; pass < passes; pass += 1) await tickPipelines([], h.ports);
}

for (const [row, order] of Object.entries(ORDERS)) {
  test(`a read-only stage whose host was lost runs again on its own runtime after the ${row}'s row changed; the next fresh round reads the table`, async () => {
    const h = await runningLane();
    order(NAMED);
    await loseHost(h, 1);
    await loseHost(h, 2);
    expect(h.launches).toEqual([OLD, OLD, OLD]);
    expect(attemptsOf("build").map((attempt) => attempt.state)).toEqual(["failed", "failed", "running"]);
    expect(attemptsOf("build")[0]!.error).toContain("the read-only stage runs again on the same head");
    await h.settle(3);
    await h.settle(4, "fail");
    expect(h.launches.slice(3)).toEqual([NAMED, NAMED]);
  });
}

for (const accepted of ["while it ran", "between the loss and the rerun"]) {
  test(`a rerun after a lost host takes the override accepted ${accepted}, and the rest from the work it repeats`, async () => {
    const h = await runningLane();
    ORDERS.project(NAMED);
    const override = async () => expect((await patchPipeline(h.id, { action: "override-stage", stageId: "build", effort: "low" }, h.ports)).error).toBeUndefined();
    if (accepted === "while it ran") await override();
    else {
      await loseHost(h, 1, 1);
      expect(attemptsOf("build").map((attempt) => attempt.state)).toEqual(["failed"]);
      await override();
    }
    await loseHost(h, 1);
    expect(h.launches).toEqual([OLD, { ...OLD, effort: "low" }]);
  });
}

test("a rerun of a Claude stage after a lost host keeps its account", async () => {
  changeRoleMapping({ builder: { config: NAMED } }, {});
  const h = await runningLane();
  await loseHost(h, 1);
  expect(h.launches).toEqual([NAMED, NAMED]);
  expect(attemptsOf("build")[1]).toMatchObject({ accountId: "account-a", claudeAccountKept: "account-a" });
});

/* The stage's engine is held by name, or by a named model, while its row moves to another engine. */
for (const [held, first] of Object.entries({ engine: { engine: "claude" }, model: { model: "opus" } })) {
  test(`a planned stage held by its ${held} takes a later effort override after its row moved to another engine`, async () => {
    const h = harness();
    changeRoleMapping({ builder: { config: NAMED } }, {});
    const id = await create(h.ports, [{ id: "first" }, { id: "second" }]);
    const override = (fields: object) => patchPipeline(id, { action: "override-stage", stageId: "second", ...fields } as never, h.ports);
    expect((await override(first)).error).toBeUndefined();
    changeRoleMapping({ builder: { config: NEW } }, {});
    expect((await override({ effort: "low" })).error).toBeUndefined();
    expect(namedStageRuntime(stageOf("second"))).toEqual({ engine: true, model: held === "model", effort: true });
    await h.settle(1);
    expect(h.launches).toEqual([NAMED, { ...NAMED, effort: "low" }]);
  });
}

test("an override that replaces what held the engine reads the row again", async () => {
  const h = harness();
  changeRoleMapping({ builder: { config: NAMED } }, {});
  const id = await create(h.ports, [{ id: "first" }, { id: "second", model: "opus" }]);
  changeRoleMapping({ builder: { config: NEW } }, {});
  expect((await patchPipeline(id, { action: "override-stage", stageId: "second", model: OLD.model }, h.ports)).error).toBeUndefined();
  await h.settle(1);
  expect(h.launches[1]).toEqual({ ...NEW, model: OLD.model });
});

for (const [row, order] of Object.entries(ORDERS)) {
  test(`a draft starts by the engine the ${row}'s row names now, not by the one it was planned on`, async () => {
    const h = harness();
    let connected = "claude";
    h.ports.engineReadiness = (engine) => engine === connected ? "connected" : "signed-out";
    const start = (id: string) => patchPipeline(id, { action: "start" }, h.ports);
    const planned = await create(h.ports, [{ id: "first" }], false);
    const named = await create(h.ports, [{ id: "own", ...OLD }], false);
    expect(await start(planned)).toMatchObject({ status: 409, code: "ENGINE_NOT_CONNECTED" });
    order(NAMED);
    /* The stage that names the disconnected engine itself is still refused. */
    expect(await start(named)).toMatchObject({ status: 409, code: "ENGINE_NOT_CONNECTED", details: { stageId: "own", engine: "codex" } });
    /* The other direction: planned on a connected engine, the table now names a disconnected one. */
    connected = "codex";
    expect(await start(planned)).toMatchObject({ status: 409, code: "ENGINE_NOT_CONNECTED", details: { stageId: "first", engine: "claude" } });
    expect(h.launches).toEqual([]);
    connected = "claude";
    expect((await start(planned)).error).toBeUndefined();
    driven = planned;
    await tickPipelines([], h.ports); await tickPipelines([], h.ports);
    expect(h.launches).toEqual([NAMED]);
  });
}

/* One stored stage, as the earlier release writes it. */
const stored = (over: Partial<PipelineStage> = {}): PipelineStage => ({
  id: "stage", kind: "run", role: { roleId: "builder" }, prompt: "Do it", next: null,
  effectiveRole: { roleId: "builder", ...OLD, access: "read-write", promptScaffold: "as planned" }, ...over,
} as PipelineStage);
const table = (row: { engine: string; model: string; effort: string }) => (() => ({ ...row, access: "read-only", promptScaffold: "the table's text" })) as never;

test("a stage takes engine, model and effort from the table, and keeps its access and its prompt text", () => {
  const stage = stored();
  expect(takeTableRuntime(stage, table(NEW), "atlas")).toBe(true);
  expect(stage.effectiveRole).toMatchObject({ ...NEW, access: "read-write", promptScaffold: "as planned" });
  expect(stage).not.toHaveProperty("engine");
  expect(takeTableRuntime(stage, table(NEW), "atlas")).toBe(false);
});

test("an edit of unfinished work reads that work's runtime, with the row's tier only while the row names the same model", () => {
  const work = { ...stored().effectiveRole, serviceTier: "fast-a", serviceTierSource: "role-default" as const };
  const read = (row: object, engine?: string) => tableForBoundWork((() => ({ promptScaffold: "row", ...row })) as never, work, engine)!("builder");
  expect(read({ ...NAMED })).toMatchObject({ ...OLD, serviceTier: "fast-a", promptScaffold: "row" });
  expect(read({ ...OLD, effort: "high", serviceTier: "fast-b" })).toMatchObject({ ...OLD, serviceTier: "fast-b" });
  /* An engine named by the edit or the stage reads the table. */
  expect(read({ ...NAMED }, "claude")).toMatchObject(NAMED);
});

test("each named field stays, and what belongs to its engine stays with it", () => {
  const named = stored({ ...OLD });
  expect(takeTableRuntime(named, table(NEW), "atlas")).toBe(false);
  /* A named model stands on its engine; the unnamed effort still follows. */
  const model = stored({ model: OLD.model });
  expect(takeTableRuntime(model, table({ ...NAMED, effort: "low" }), "atlas")).toBe(true);
  expect(model.effectiveRole).toMatchObject({ engine: "codex", model: OLD.model, effort: "low" });
  /* An account belongs to one engine: the stage never leaves it for another. */
  const account = stored({ account: "account-a" });
  takeTableRuntime(account, table(NAMED), "atlas");
  expect(account.effectiveRole).toMatchObject({ engine: "codex", model: OLD.model });
  expect(account.account).toBe("account-a");
  const sameEngine = stored({ account: "account-a" });
  takeTableRuntime(sameEngine, table(NEW), "atlas");
  expect(sameEngine.effectiveRole).toMatchObject(NEW);
});

test("an effort the new model does not have becomes one it has", () => {
  const stage = stored({ effort: "ultra", effectiveRole: { roleId: "builder", ...OLD, effort: "ultra", access: "read-write", promptScaffold: "" } as never });
  takeTableRuntime(stage, table(NAMED), "atlas");
  expect(stage.effectiveRole).toMatchObject({ engine: "claude", model: "opus" });
  expect(["high", "xhigh", "max"]).toContain(stage.effectiveRole.effort!);
  expect(stage.effort).toBe(stage.effectiveRole.effort!);
});

test("a stage reads its variant's row, and the planned list names only stages that have not started and differ by name", () => {
  const frontend = stored({ role: { roleId: "builder", params: { domain: "frontend" } } as never });
  expect(stageRowKey(stored())).toBe("builder");
  expect(stageRowKey(frontend)).toBe("builder:frontend");
  const lane = (stage: PipelineStage, runs: unknown[] = [], state = "running") => ({ id: `p-${stage.id}`, project: "atlas", state, stages: [stage], runs }) as never;
  const differing = stored({ id: "differs", ...NAMED, effectiveRole: { roleId: "builder", ...NAMED, access: "read-write", promptScaffold: "" } as never });
  const list = plannedStagesNamingAnotherRuntime([
    lane(differing), lane(stored({ id: "follows" })), lane(stored({ id: "same", ...NEW, effectiveRole: { roleId: "builder", ...NEW, access: "read-write", promptScaffold: "" } as never })),
    lane({ ...differing, id: "started" }, [{ stageId: "started", attempts: [{ n: 1, state: "running", startedAt: "2026-12-24T00:00:00.000Z" }] }]),
    lane({ ...differing, id: "over" }, [], "closed"),
  ], new Set(["builder"]), () => NEW);
  expect(list.map((stage) => stage.stageId)).toEqual(["differs"]);
  expect(list[0]).toMatchObject({ row: "builder", ...NAMED, named: ["engine", "model"] });
});
