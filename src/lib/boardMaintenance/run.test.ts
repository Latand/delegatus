import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { drainFile, writeDrain, releaseDrain } from "@/lib/selfUpdate/drain";
import { statePath } from "@/lib/configDir";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import type { BoardTask, TaskHoldKind } from "@/lib/tasks/types";
import { buildPipeline } from "@/lib/pipelines/store";
import { AgentRegistry } from "@/lib/agent/registry";
import { defaultSeatTickSources, type SeatTickSources } from "@/lib/monitor/seatTickSources";
import { productionBoardMaintenanceController, type BoardMaintenancePorts, type MaintenanceObservation } from "./run";
import { saveRoleMapping } from "@/lib/roles/store";
import { MAINTENANCE_LAUNCH_GRACE_MS } from "./types";
import { claim, sandbox, input, PROJECT, NOW } from "./testFixture";
import { maintenanceRuns, readMaintenanceProject, readMaintenanceRun, recordMaintenanceChange } from "./store";
import type { TaskWorkEvidence } from "./evidence";
import { composeStructuredFirstMessage } from "@/lib/runtime/structuredFirstMessage";
import { setMergeOnReview } from "@/lib/projects/settings";
import { defaultSeatTickSettings, effectiveSeatTickSettings, writeSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { SEAT_TICK_WAKE_INTERVAL_MS } from "@/lib/monitor/seatTick";
let held: ReturnType<typeof sandbox>;
afterEach(() => held?.restore());
const tasks = () => loadTasks(statePath("tasks.json"));
function harness(archiveOverride = true, evidenceOrOverrides: TaskWorkEvidence[] | Partial<BoardMaintenancePorts> = []) {
  const evidence = Array.isArray(evidenceOrOverrides) ? evidenceOrOverrides : [];
  const overrides = Array.isArray(evidenceOrOverrides) ? {} : evidenceOrOverrides;
  held = sandbox(); let now = NOW;
  const registry = new AgentRegistry(statePath("fixture-registry.json"));
  const bodies: Record<string, unknown>[] = [], archived: string[] = [];
  let observation: MaintenanceObservation = { state: "running" };
  let response = { status: 202, body: { state: "starting", conversationId: ["conversation", "fixture-worker"].join("_"), launchId: "fixture-launch", path: "/fixtures/worker.jsonl" } as Record<string, unknown> };
  const sources: SeatTickSources = { ...defaultSeatTickSources(), now: () => now, tasks, pipelines: () => [{ repoDir: "/fixtures/repository", project: PROJECT, createdAt: new Date(NOW).toISOString() } as never], registry: () => registry, latestDeployment: () => ({ state: "ok", value: null }) };
  sources.settings = project => ({ ...defaultSeatTickSettings(project), maintenance: { enabled: true, intervalHours: 3, updatedAt: new Date(NOW).toISOString(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  const ports: BoardMaintenancePorts = { sources, evidence: async () => evidence, ...(archiveOverride ? { archive: run => { archived.push(run.runId); } } : {}), locale: () => "uk", timeZone: () => "UTC", launch: async body => { bodies.push(body); return response; }, observe: async () => observation };
  return { controller: productionBoardMaintenanceController(sources, { ...ports, ...overrides }), sources, registry, bodies, archived, run: () => readMaintenanceRun(readMaintenanceProject(PROJECT)!.currentRunId!)!, observe: (value: MaintenanceObservation) => { observation = value; }, respond: (value: typeof response) => { response = value; }, now: (value: number) => { now = value; } };
}
test("a project nobody configured is maintained, and its run triages stuck lanes once, before the agent", async () => {
  const closes: string[] = [];
  const stuck = (id: string, daysStopped: number, extra: Record<string, unknown> = {}) => ({ id, project: PROJECT, repoDir: "/fixtures/absent", worktreeDir: "/fixtures/absent-worktree",
    branch: `pipeline/${id}`, baseBranch: "main", baseRef: "", lastPassedCommit: "", taskIds: [], runs: [], state: "needs_decision", pausedState: null, stateDetail: "a stage asked a question",
    createdAt: new Date(NOW - daysStopped * 86_400_000).toISOString(), closedAt: null, ...extra }) as never;
  const stale = stuck("pipeline_stale", 20);
  const mine = stuck("pipeline_kept", 2);
  let lanes = [stale, mine];
  const h = harness(true, { triage: {
    record: async id => { const pipeline = lanes.find(lane => (lane as { id: string }).id === id); return pipeline ? { pipeline, revision: "fixed" } : null; },
    closeLane: async id => { closes.push(id); lanes = lanes.map(lane => (lane as { id: string }).id === id ? { ...(lane as object), state: "closed" } as never : lane); return { ok: true }; },
  } });
  h.sources.pipelines = () => lanes;
  h.sources.settings = project => defaultSeatTickSettings(project);
  const request = input();
  request.settings = effectiveSeatTickSettings(defaultSeatTickSettings(PROJECT), NOW, SEAT_TICK_WAKE_INTERVAL_MS);
  expect(await h.controller.launchIfDue(request)).toContain("launched");
  expect(closes).toEqual(["pipeline_stale"]);
  expect(h.run().log.triage).toMatchObject({ done: true, closed: [{ pipelineId: "pipeline_stale", rule: "stale" }], seat: [{ pipelineId: "pipeline_kept" }] });
  expect(String(h.bodies[0].prompt)).toContain("pipeline_stale");
  await h.controller.reconcile(PROJECT);
  expect(closes).toEqual(["pipeline_stale"]);
  h.observe({ state: "ended", finalText: "Verdict: pass" });
  await h.controller.reconcile(PROJECT);
  const card = tasks().find(task => task.id === maintenanceRuns(PROJECT)[0]!.taskId)!;
  expect(card.text).toContain("закрито 1, передано оркестратору 1");
  expect(maintenanceRuns(PROJECT)[0]!.log.triage!.closed).toHaveLength(1);
});
test("a triage that cannot read the board says so on the run and the agent still launches", async () => {
  const h = harness(true, { triage: { record: async () => { throw new Error("pipeline store unreadable"); } } });
  h.sources.pipelines = () => [{ id: "pipeline_unread", project: PROJECT, repoDir: "/fixtures/repository", state: "needs_decision", runs: [], taskIds: [], closedAt: null,
    createdAt: new Date(NOW - 86_400_000).toISOString() } as never];
  const request = input();
  expect(await h.controller.launchIfDue(request)).toContain("launched");
  expect(h.run().log.triage).toMatchObject({ done: true, closed: [], error: "pipeline store unreadable" });
});
test("off, no seat, live run and deploy defer without spending the slot", async () => {
  const h = harness(); await h.controller.launchIfDue(input(false)); expect(h.bodies).toHaveLength(0);
  await h.controller.launchIfDue({ ...input(), seat: null }); expect(readMaintenanceProject(PROJECT)).toBeNull();
  h.sources.latestDeployment = () => ({ state: "ok", value: { terminal: false } as never });
  expect(await h.controller.launchIfDue(input())).toContain("deployment"); expect(readMaintenanceProject(PROJECT)).toBeNull();
  h.sources.latestDeployment = () => ({ state: "ok", value: null });
  await h.controller.launchIfDue(input()); await h.controller.launchIfDue(input()); expect(h.bodies).toHaveLength(1);
});
test("wakes off spends no maintenance slot, and resuming wakes launches once", async () => {
  const h = harness();
  const paused = input(); paused.settings.enabled = false;
  expect(await h.controller.launchIfDue(paused)).toContain("wakes are off");
  expect(readMaintenanceProject(PROJECT)).toBeNull(); expect(tasks()).toHaveLength(0);
  await h.controller.launchIfDue(input()); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(1);
});
for (const outcome of ["expired", "expired while paused", "legacy pause", "retry", "receipt"] as const) test(`timed-out maintenance launch: ${outcome}`, async () => {
  const attempts: unknown[] = [];
  let originalGuard: (() => void) | undefined;
  const h = harness(true, { launchTimeoutMs: 0, launch: async (body, authorize) => {
    attempts.push(body.clientAttemptId);
    originalGuard ??= authorize;
    if (attempts.length === 1) return new Promise<never>(() => {});
    return { status: 202, body: { state: "starting" } };
  } });
  expect(await h.controller.launchIfDue(input())).toContain("launch pending");
  const { runId } = h.run();
  if (outcome === "retry") {
    await h.controller.reconcile(PROJECT);
    expect(attempts).toEqual([runId, runId]);
    return;
  }
  if (outcome === "legacy pause") {
    const { patchMaintenanceRun } = await import("./store");
    patchMaintenanceRun(runId, { launchPendingSince: undefined });
  }
  const settings = h.sources.settings;
  if (outcome !== "expired") h.sources.settings = project => ({ ...settings(project), enabled: false });
  h.now(NOW + MAINTENANCE_LAUNCH_GRACE_MS);
  if (outcome === "receipt") {
    const createdAt = new Date(NOW).toISOString();
    h.registry.spawnReceiptForClientAttempt = key => key === runId ? { createdAt } as never : null;
    h.observe({ state: "ended", finalText: "Verdict: pass" });
    await h.controller.reconcile(PROJECT);
    expect(readMaintenanceRun(runId)).toMatchObject({ state: "succeeded", launchedAt: createdAt });
    h.sources.settings = settings;
    expect(await h.controller.launchIfDue(input())).toBeNull();
    expect(originalGuard!).not.toThrow();
  } else {
    await h.controller.reconcile(PROJECT);
    expect(readMaintenanceRun(runId)).toMatchObject({ state: "failed", failure: { kind: "launch-failed" }, launchedAt: null, endedAt: new Date(h.sources.now()).toISOString() });
    expect(readMaintenanceProject(PROJECT)?.lastLaunchAt).toBeNull();
    expect(attempts).toEqual([runId]);
    h.now(NOW + 20 * 60_000);
    h.sources.settings = settings;
    expect(await h.controller.launchIfDue(input())).toContain("launched");
    expect(await h.controller.launchIfDue(input())).toBeNull();
    expect(originalGuard!).toThrow();
    expect(readMaintenanceRun(runId)?.state).toBe("failed");
    expect(h.run().runId).not.toBe(runId);
    expect(attempts).toEqual([runId, h.run().runId]);
    return;
  }
  expect(attempts).toEqual([runId]);
});
test("a recovered claim waits while wakes are off without dispatching or losing its key", async () => {
  const h = harness(); const run = claim();
  const originalSettings = h.sources.settings;
  h.sources.settings = project => ({ ...originalSettings(project), enabled: false });
  expect(await h.controller.reconcile(PROJECT)).toContain("wakes are off");
  expect(h.bodies).toHaveLength(0); expect(tasks()).toHaveLength(0);
  h.sources.settings = originalSettings;
  await h.controller.reconcile(PROJECT);
  expect(h.bodies[0].clientAttemptId).toBe(run.runId);
});
for (const enabled of [true, false]) test(`launch brief reads this project's mergeOnReview setting: ${enabled}`, async () => {
  const h = harness();
  expect(setMergeOnReview(PROJECT, enabled, "fixture", new Date(NOW).toISOString())).not.toBeNull();
  // An unrelated project's setting must not govern this run.
  expect(setMergeOnReview("other-project", !enabled, "fixture", new Date(NOW).toISOString())).not.toBeNull();
  await h.controller.launchIfDue(input());
  expect(String(h.bodies[0].prompt)).toContain(`Project mergeOnReview: ${enabled ? "on" : "off"}`);
});
test("the launch classifies this project's Waiting cards and the settled run carries the seat handoff", async () => {
  const h = harness();
  const at = new Date(NOW).toISOString();
  const blocked = (id: string, kind: TaskHoldKind, project = PROJECT): BoardTask => ({
    id, project, text: "Review fixture status", status: "blocked", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at,
    hold: { kind, since: at, note: "Fixture wait", by: "agent" },
  });
  saveTasks([blocked("aabbccdd", "external"), blocked("aabbccee", "operator"), blocked("aabbccff", "external"),
    blocked("bbccddee", "external", "other-project")], statePath("tasks.json"));
  const running = buildPipeline({ id: "fixture-running", project: PROJECT, task: "Continue work", taskIds: ["aabbccff"], repoDir: "/fixtures/repository",
    stages: [], srcPath: null, srcConversationId: null, now: at });
  h.sources.pipelines = () => [{ ...running, state: "running" }];
  await h.controller.launchIfDue(input());
  const runId = h.run().runId;
  const brief = String(h.bodies[0]!.prompt);
  expect(brief).toContain("1 need the operator, 2 routed to the seat or agents");
  expect(brief).toContain("aabbccdd | seat/unowned | Verify the wait");
  expect(brief).toContain("aabbccff | agents/running | Let the current work continue.");
  expect(brief).not.toContain("bbccddee");
  h.observe({ state: "ended", finalText: "seat: aabbccdd | lane settled | check the running build\nVerdict: pass" });
  await h.controller.reconcile(PROJECT);
  expect(readMaintenanceRun(runId)).toMatchObject({ state: "succeeded", log: { seat: [
    { taskId: "aabbccdd", reason: "lane settled", action: "check the running build" },
  ] } });
});
for (const pullRequest of ["open", "merged"] as const) test(`the launch brief classifies waits with the prerequisite evidence the seat tick reads: PR ${pullRequest}`, async () => {
  const { updateForgeCache, emptyRepositoryEntry } = await import("@/lib/forge/cache");
  const { insertSeatRound, clearSeatRoundsForTests } = await import("@/lib/prototypeReview/seatRounds");
  const h = harness();
  const at = new Date(NOW).toISOString();
  const roundId = `pr_${"a".repeat(32)}`;
  const pr = { number: 41, url: "https://github.com/fixture/repo/pull/41", headRefName: "fixture-change", createdAt: at, checkedAt: at, closes: [] };
  updateForgeCache(cache => { cache.repositories["fixture/repo"] = { ...emptyRepositoryEntry(), prs: { 41: { ...pr, state: pullRequest } } }; });
  const blocked = (id: string, hold: Partial<NonNullable<BoardTask["hold"]>>): BoardTask => ({
    id, project: PROJECT, text: "Review fixture status", status: "blocked", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at,
    hold: { kind: "operator", since: at, note: "Fixture wait", by: "agent", ...hold },
  });
  clearSeatRoundsForTests();
  try {
    insertSeatRound({ id: roundId, taskId: null, project: PROJECT, title: "Choose", createdAt: at, publicationKey: "maintenance-form", inputDigest: "fixture", source: { conversationId: null }, variants: [] });
    saveTasks([blocked("aabbcc01", { ref: roundId }), blocked("aabbcc02", { kind: "pr", ref: pr.url }), blocked("aabbcc03", { ref: "no-such-round" })], statePath("tasks.json"));
    await h.controller.launchIfDue(input());
    const brief = String(h.bodies[0]!.prompt);
    expect(brief).toContain("1 need the operator, 2 routed to the seat or agents");
    expect(brief).toContain(pullRequest === "open" ? "aabbcc02 | agents/dependency" : "aabbcc02 | seat/wait-cleared");
    expect(brief).toContain("aabbcc03 | seat/unowned");
    expect(brief).not.toContain("aabbcc01 |");
  } finally { clearSeatRoundsForTests(); }
});
test("card exists before spawn, with icon, colour, description and task binding in body", async () => {
  const h = harness(); await h.controller.launchIfDue(input());
  const run = h.run(), card = tasks().find(t => t.id === run.taskId)!;
  expect(card.dueAt).toBeUndefined(); expect(card.dueTz).toBeUndefined();
  expect(card).toMatchObject({ icon: "brush-cleaning", color: "slate" }); expect(card.text).toContain("30.09 12:00 · Обслуговування дошки"); expect(card.details).toStartWith("Delegatus board maintenance run");
  expect(h.bodies[0]).toMatchObject({ role: "maintainer", taskId: card.id, cwd: "/fixtures/repository", project: PROJECT, clientAttemptId: run.runId });
});
test("large board-maintenance briefs reach the shared structured composer and keep a stable full-file reference", async () => {
  const evidence: TaskWorkEvidence[] = Array.from({ length: 80 }, (_, task) => ({
    taskId: `maintenance-${task.toString().padStart(8, "0")}`,
    status: "assigned",
    verdict: "quiet",
    lastWorkAt: null,
    lanes: [],
    workers: Array.from({ length: 5 }, (_, worker) => ({
      conversationId: `conversation_${task}_${worker}_${"evidence".repeat(9)}`,
      via: "assignment" as const,
      lifecycle: "unknown" as const,
      lastRecordAt: null,
    })),
  }));
  const h = harness(true, evidence);
  await h.controller.launchIfDue(input());
  const original = String(h.bodies[0]!.prompt);
  expect(Buffer.byteLength(original, "utf8")).toBeGreaterThan(32_000);
  const cwd = path.join(held!.dir, "repository");
  fs.mkdirSync(cwd, { recursive: true });
  const bounded = await composeStructuredFirstMessage(original, cwd);
  expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(32_000);
  const file = bounded.match(/Full structured first message file: (.+)\n/)?.[1];
  expect(file).toBeDefined();
  expect(fs.readFileSync(file!, "utf8")).toBe(original);
  expect(await composeStructuredFirstMessage(original, cwd)).toBe(bounded);

  const run = h.run();
  const { patchMaintenanceRun } = await import("./store");
  patchMaintenanceRun(run.runId, { conversationId: null, state: "launching" });
  await h.controller.reconcile(PROJECT);
  expect(await composeStructuredFirstMessage(String(h.bodies[1]!.prompt), cwd)).toBe(bounded);
});
test("no account leaves one blocked visible card, success summarizes, hides and archives", async () => {
  const h = harness(); h.respond({ status: 409, body: { code: "project_account_refused", error: "fixture no allowed account" } });
  await h.controller.launchIfDue(input()); const blocked = tasks()[0]; expect(blocked.status).toBe("blocked"); expect(blocked.board).toBe("shown");
  h.now(NOW + 3 * 3600000); h.respond({ status: 202, body: { state: "starting", conversationId: ["conversation", "fixture-worker"].join("_"), path: "/fixtures/worker.jsonl" } }); await h.controller.launchIfDue(input());
  const run = h.run(); recordMaintenanceChange(run.runId, { at: run.claimedAt, taskId: "aabbccdd", tool: "update_task", fields: ["status"], statusFrom: "assigned", statusTo: "inbox" });
  h.observe({ state: "ended", finalText: "attention: aabbccdd | Choose | keep | split | waits: start implementation\nleft: ddeeffaa | open pipeline\nVerdict: pass" }); await h.controller.reconcile(PROJECT);
  const done = tasks().find(t => t.id === run.taskId)!; expect(done).toMatchObject({ status: "done", board: "hidden" }); expect(done.text).toContain("змінено 1 задач"); expect(done.text).toContain("Choose"); expect(h.archived).toEqual([run.runId]); expect(tasks().find(t => t.id === blocked.id)?.status).toBe("done");
  const ended = readMaintenanceRun(run.runId)!; expect(ended.log.leftAlone).toHaveLength(1);
  const snapshot = JSON.stringify(tasks()); await h.controller.reconcile(PROJECT); expect(JSON.stringify(tasks())).toBe(snapshot);
});
test("a launch refused for lack of an account records the engine the maintainer row runs on", async () => {
  const h = harness(); h.respond({ status: 409, body: { code: "ENGINE_NOT_CONNECTED", error: "fixture engine not connected" } });
  await h.controller.launchIfDue(input());
  expect(maintenanceRuns(PROJECT)).toHaveLength(1); expect(maintenanceRuns(PROJECT)[0]!.failure).toMatchObject({ kind: "no-account", engine: "codex" });
  expect(tasks()[0]!.text).toContain("немає доступного акаунта Codex");
  saveRoleMapping({ maintainer: { config: { engine: "claude", model: "opus", effort: "medium" } } });
  h.now(NOW + 3 * 3600000); await h.controller.launchIfDue(input());
  const claude = maintenanceRuns(PROJECT)[1]!;
  expect(claude.failure).toMatchObject({ kind: "no-account", engine: "claude" });
  expect(tasks().find(t => t.id === claude.taskId)!.text).toContain("немає доступного акаунта Claude");
});
test("reconcile resumes claimed card and spawn under same key", async () => {
  const h = harness(); const run = claim(); await h.controller.reconcile(PROJECT);
  expect(h.bodies[0].clientAttemptId).toBe(run.runId); expect(tasks()).toHaveLength(1);
});

test("cooldown starts at durable dispatch time after a restart during claim grace", async () => {
  const h = harness(); claim(); h.now(NOW + 14 * 60000);
  await h.controller.reconcile(PROJECT);
  const run = h.run(); expect(run.launchedAt).toBe(new Date(NOW + 14 * 60000).toISOString());
  h.observe({ state: "ended", finalText: "Verdict: pass" }); await h.controller.reconcile(PROJECT);
  h.now(NOW + 3 * 3600000); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(1);
  h.now(NOW + 3 * 3600000 + 14 * 60000); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(2);
});
for (const [name, observation] of [
  ["launch-failed", { state: "failed", failure: { kind: "launch-failed", detail: "receipt failed" } }],
  ["host-died", { state: "failed", failure: { kind: "host-died", detail: "host gone over open turn" } }],
  ["turn-error", { state: "ended", turnError: "engine error", finalText: "Starting the inventory" }],
  ["agent-fail", { state: "ended", finalText: "forge unavailable\nVerdict: fail" }],
  ["timed-out", { state: "running" }],
] as const) test(`${name} settles resumable maintenance failure in Inbox`, async () => {
  const h = harness(); await h.controller.launchIfDue(input()); const run = h.run(); h.observe(observation as MaintenanceObservation);
  if (name === "timed-out") h.now(NOW + 91 * 60000);
  await h.controller.reconcile(PROJECT); const ended = readMaintenanceRun(run.runId)!;
  expect(ended.failure?.kind).toBe(name); expect(tasks().find(t => t.id === run.taskId)).toMatchObject({ status: "inbox", board: "shown" });
});


test("restart replays the stored spawn payload and does not repeat settlement details", async () => {
  const h = harness(); await h.controller.launchIfDue(input()); const run = h.run();
  const { patchMaintenanceRun } = await import("./store");
  patchMaintenanceRun(run.runId, { conversationId: null, state: "launching" });
  await h.controller.reconcile(PROJECT);
  expect(h.bodies).toHaveLength(2); expect(h.bodies[1]).toEqual(h.bodies[0]);
  h.observe({ state: "ended", finalText: "Verdict: pass" });
  let calls = 0;
  const { reconcileBoardMaintenance } = await import("./run");
  const ports = { sources: h.sources, observe: async () => ({ state: "ended" as const, finalText: "Verdict: pass" }), archive: () => { calls++; if (calls === 1) throw new Error("fixture archive race"); }, locale: () => "uk" as const };
  await expect(reconcileBoardMaintenance(PROJECT, ports)).rejects.toThrow("fixture archive race");
  await reconcileBoardMaintenance(PROJECT, ports);
  const card = tasks().find(t => t.id === run.taskId)!;
  expect(card.details!.split("\n").filter(l => l.startsWith("Result:"))).toHaveLength(1);
});


test("a full board still creates one bound visible card and records a failed launch", async () => {
  const h = harness();
  const { saveTasks } = await import("@/lib/tasks/store");
  const { BOARD_TASKS_PER_PROJECT_LIMIT } = await import("@/lib/tasks/commands");
  const full = Array.from({ length: BOARD_TASKS_PER_PROJECT_LIMIT }, (_, i) => ({ id: `fixture-task-${i}`, project: PROJECT, text: "Fixture task", status: "inbox" as const, placement: "unplaced" as const, assignments: [], createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }));
  saveTasks(full, statePath("tasks.json"));
  h.respond({ status: 409, body: { code: "project_account_refused", error: "fixture no account" } });
  await h.controller.launchIfDue(input());
  const runs = await import("./store");
  const failed = runs.maintenanceRuns(PROJECT)[0];
  expect(failed.state).toBe("failed"); expect(tasks().find(t => t.id === failed.taskId)).toMatchObject({ status: "blocked", board: "shown" });
  expect(h.bodies[0].taskId).toBe(failed.taskId);
  h.now(NOW + 3 * 3600000);
  await h.controller.launchIfDue(input());
  const retry = runs.maintenanceRuns(PROJECT).at(-1)!;
  h.observe({ state: "failed", failure: { kind: "host-died", detail: "host exited over an open turn" } });
  await h.controller.reconcile(PROJECT);
  expect(tasks().find(t => t.id === retry.taskId)).toMatchObject({ status: "blocked", board: "shown" });
  expect(tasks().find(t => t.id === failed.taskId)).toMatchObject({ status: "done", board: "hidden" });
});

test("needs_decision remains blocked and visible with its operator reason", async () => {
  const h = harness(); await h.controller.launchIfDue(input()); const run = h.run();
  h.observe({ state: "ended", finalText: "Cannot read the forge without operator access.\nVerdict: needs_decision" });
  await h.controller.reconcile(PROJECT);
  const ended = readMaintenanceRun(run.runId)!;
  expect(ended).toMatchObject({ state: "failed", failure: { kind: "needs-decision" }, log: { verdict: "needs_decision" } });
  expect(ended.failure?.detail).toContain("operator access");
  expect(tasks().find(t => t.id === run.taskId)).toMatchObject({ status: "blocked", board: "shown", hold: { kind: "operator" } });
  expect(h.archived).toHaveLength(0);
});

test("a long operator result settles maintenance and leaves the next schedule available", async () => {
  const h = harness(); await h.controller.launchIfDue(input()); const run = h.run();
  const result = `${"operator result ".repeat(17)}\nVerdict: needs_decision`;
  h.observe({ state: "ended", finalText: result });
  await h.controller.reconcile(PROJECT);
  expect(readMaintenanceRun(run.runId)).toMatchObject({ state: "failed", failure: { kind: "needs-decision", detail: result.replace(/\s+/g, " ") } });
  const held = tasks().find(task => task.id === run.taskId)!;
  expect(held).toMatchObject({ status: "blocked", hold: { kind: "operator", note: "Review the maintenance failure and choose the next action." } });
  expect(held.hold!.note.length).toBeLessThanOrEqual(200);
  h.now(NOW + 3 * 3600000); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(2);
});

test("a later successful turn is not failed by an earlier recovered turn", async () => {
  const h = harness(); await h.controller.launchIfDue(input()); const run = h.run();
  h.observe({ state: "ended", finalText: "Inventory and reconciliation completed.\nVerdict: pass", turnError: null });
  await h.controller.reconcile(PROJECT);
  expect(readMaintenanceRun(run.runId)).toMatchObject({ state: "succeeded", failure: null, log: { verdict: "pass" } });
  expect(tasks().find(t => t.id === run.taskId)).toMatchObject({ status: "done", board: "hidden" });
  expect(h.archived).toEqual([run.runId]);
});

test("production observation uses the latest turn extracted from the transcript tail", async () => {
  const h = harness(); const run = { ...claim(), launchedAt: new Date(NOW).toISOString() };
  const { observeMaintenanceRun } = await import("./run");
  const { transcriptErrorFromRecords } = await import("@/lib/spawnNotice/production");
  const records = [
    { type: "event_msg", payload: { type: "task_started", turn_id: "first" } },
    { type: "event_msg", payload: { type: "turn_aborted", turn_id: "first", reason: "provider interruption" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "second" } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "second", last_agent_message: "Inventory complete. Verdict: pass" } },
  ];
  const sources = { ...h.sources, registry: () => ({ spawnReceiptForClientAttempt: () => ({ state: "completed", conversationId: "conversation_fixture-worker", launchId: "fixture-launch", artifactPath: "/fixtures/worker.jsonl" }) }) as never,
    liveness: async () => [{ conversationId: "conversation_fixture-worker", reason: "host_alive_turn_idle", lifecycle: "idle", lastRecordAt: new Date(NOW + 1000).toISOString() }] as never };
  const observed = await observeMaintenanceRun(run, sources, () => ({ text: "Inventory complete. Verdict: pass", error: transcriptErrorFromRecords(records, "codex") }));
  expect(observed).toMatchObject({ state: "ended", finalText: "Inventory complete. Verdict: pass", turnError: null });
});

test("superseding a failed run archives its linked worker and removes its hidden band", async () => {
  const h = harness(false); await h.controller.launchIfDue(input()); const old = h.run();
  const oldTaskId = old.taskId!;
  const { patchMaintenanceRun } = await import("./store");
  const { boardFor } = await import("@/lib/board/store");
  const { taskShowsOnBoard } = await import("@/lib/tasks/boardVisibility");
  const { saveTasks } = await import("@/lib/tasks/store");
  const transcriptPath = "/fixtures/worker.jsonl";
  const conversation = h.registry.ensureConversation("codex", transcriptPath, null);
  patchMaintenanceRun(old.runId, { conversationId: conversation.id, launchId: "fixture-launch", transcriptPath });
  saveTasks(tasks().map(task => task.id === oldTaskId ? { ...task, assignments: [...task.assignments, { path: transcriptPath, conversationId: conversation.id, panePid: null, state: "delivered" as const, error: null, at: new Date(NOW).toISOString() }] } : task), statePath("tasks.json"));
  h.observe({ state: "failed", failure: { kind: "host-died", detail: "host exited over an open turn" } }); await h.controller.reconcile(PROJECT);
  const cardBefore = tasks().find(t => t.id === oldTaskId)!;
  expect(taskShowsOnBoard(cardBefore, true)).toBe(true);
  h.now(NOW + 3 * 3600000); await h.controller.launchIfDue(input()); const latest = h.run();
  h.observe({ state: "failed", failure: { kind: "host-died", detail: "host exited over an open turn" } }); await h.controller.reconcile(PROJECT);
  expect(readMaintenanceRun(latest.runId)!.supersededTaskIds).toContain(oldTaskId);
  expect(boardFor(PROJECT).prefs.hidden).toContain(transcriptPath);
  const cardAfter = tasks().find(t => t.id === oldTaskId)!;
  expect(taskShowsOnBoard(cardAfter, false)).toBe(false);
  expect(tasks().find(t => t.id === latest.taskId)).toMatchObject({ status: "inbox", board: "shown" });
});


test("production evidence gathering reads transcript and real branch activity; failed reads remain unknown", async () => {
  const h = harness();
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const repo = statePath("fixture-repo"); fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "noreply@example.invalid", GIT_AUTHOR_DATE: new Date(NOW).toISOString(), GIT_COMMITTER_DATE: new Date(NOW).toISOString() }, stdio: "pipe" });
  git("init"); git("commit", "--allow-empty", "-m", "Fixture change"); git("branch", "fixture-branch");
  const task = { id: "aabbccdd", project: PROJECT, status: "assigned", assignments: [{ conversationId: "fixture-worker" }] };
  const pipeline = { id: "fixture-lane", project: PROJECT, taskIds: [task.id], state: "running", branch: "fixture-branch", runs: [{ stageId: "build", attempts: [{ conversationId: "fixture-worker", startedAt: new Date(NOW - 3 * 3600000).toISOString() }] }] };
  const { maintenanceWorkEvidence } = await import("./run");
  const sources = { ...h.sources, tasks: () => [task] as never, pipelines: () => [pipeline] as never, liveness: async () => [{ conversationId: "fixture-worker", lifecycle: "running", lastRecordAt: new Date(NOW - 4 * 3600000).toISOString() }] as never };
  const proof = await maintenanceWorkEvidence(PROJECT, NOW, sources, repo);
  expect(proof[0].verdict).toBe("working"); expect(proof[0].lanes[0].branchCommitAt).toBe(new Date(NOW).toISOString()); expect(proof[0].workers).toHaveLength(2);
  const unknown = await maintenanceWorkEvidence(PROJECT, NOW, { ...sources, liveness: async () => { throw new Error("fixture unreadable"); } }, "/fixtures/missing-repository");
  expect(unknown[0].verdict).toBe("quiet"); expect(unknown[0].workers[0].lifecycle).toBe("unknown"); expect(unknown[0].lanes[0].branchCommitAt).toBeNull();
});


test("production observation distinguishes failed receipts, dead hosts, idle turns and provider waits", async () => {
  const h = harness(); const run = claim();
  const { observeMaintenanceRun } = await import("./run");
  let receipt = { state: "completed", conversationId: "fixture-worker", launchId: "fixture-launch", artifactPath: "/fixtures/worker.jsonl", error: null } as Record<string, unknown>;
  let activity = { conversationId: "fixture-worker", reason: "host_alive_turn_idle", lifecycle: "idle", host: { state: "alive" }, lastRecordAt: new Date(NOW + 1000).toISOString() };
  const sources = { ...h.sources, registry: () => ({ spawnReceiptForClientAttempt: () => receipt }) as never, liveness: async () => [activity] as never };
  expect((await observeMaintenanceRun(run, sources)).state).toBe("ended");
  activity = { ...activity, reason: "provider_throttled", lifecycle: "waiting" }; expect((await observeMaintenanceRun(run, sources)).state).toBe("running");
  activity = { ...activity, reason: "host_gone_turn_open", lifecycle: "stalled", host: { state: "gone" } }; expect((await observeMaintenanceRun(run, sources)).failure?.kind).toBe("host-died");
  receipt = { ...receipt, state: "failed", error: "fixture launch failed" }; expect((await observeMaintenanceRun(run, sources)).failure?.kind).toBe("launch-failed");
});

for (const state of ["terminal", "unreadable"] as const) test(`${state} deployment ledger permits maintenance`, async () => {
  const h = harness();
  h.sources.latestDeployment = () => state === "terminal"
    ? { state: "ok", value: { terminal: true } as never }
    : { state: "unreadable", error: "fixture unreadable" };
  await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(1);
});

const holdUpdate = () => writeDrain(drainFile(), { id: "maintenance-drain", target: "a".repeat(40), since: new Date().toISOString(), until: 0, persistent: true });
test("update admission holds fresh maintenance claims and release admits one run", async () => {
  const h = harness(); holdUpdate();
  await h.controller.launchIfDue(input()); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(0); expect(readMaintenanceProject(PROJECT)).toBeNull();
  releaseDrain(drainFile(), "maintenance-drain");
  await h.controller.launchIfDue(input()); await h.controller.launchIfDue(input());
  expect(h.bodies).toHaveLength(1);
});
test("update admission rechecks after evidence and retains an undispatched claim across cold recovery", async () => {
  let entered!: () => void, resume!: () => void;
  const collecting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const h = harness(true, { evidence: async () => { entered(); await gate; return []; } });
  const launch = h.controller.launchIfDue(input());
  await collecting; holdUpdate(); resume(); await launch;
  const run = h.run();
  expect(h.bodies).toHaveLength(0); expect(run.launchId).toBeNull();
  h.now(NOW + 7 * 3600000);
  const recovered = productionBoardMaintenanceController(h.sources, { observe: async () => ({ state: "running" }), evidence: async () => [], launch: async body => {
    h.bodies.push(body); return { status: 202, body: { state: "starting", conversationId: "conversation_fixture_held", launchId: "held-launch" } };
  } });
  await recovered.reconcile(PROJECT);
  expect(h.run().state).not.toBe("failed"); expect(h.bodies).toHaveLength(0);
  releaseDrain(drainFile(), "maintenance-drain");
  await recovered.reconcile(PROJECT); await recovered.reconcile(PROJECT);
  expect(h.bodies).toHaveLength(1); expect(h.bodies[0].clientAttemptId).toBe(run.runId);
});
test("submitted maintenance settles its receipt during update hold", async () => {
  const h = harness(); await h.controller.launchIfDue(input()); holdUpdate();
  h.observe({ state: "ended", finalText: "Verdict: pass" });
  await h.controller.reconcile(PROJECT);
  expect(maintenanceRuns(PROJECT)[0].state).toBe("succeeded"); expect(h.bodies).toHaveLength(1);
});

test("an undispatched launch payload retains its key and restarts its dispatch clock after update admission", async () => {
  const h = harness(); const run = claim();
  const { patchMaintenanceRun } = await import("./store");
  const body = { clientAttemptId: run.runId, role: "maintainer", prompt: "fixture maintenance" };
  patchMaintenanceRun(run.runId, { state: "launching", launchBody: body, launchedAt: new Date(NOW).toISOString() });
  holdUpdate(); h.now(NOW + 7 * 3600000);
  await h.controller.reconcile(PROJECT);
  expect(h.bodies).toHaveLength(0); expect(h.run().launchBody).toEqual(body);
  releaseDrain(drainFile(), "maintenance-drain");
  await h.controller.reconcile(PROJECT); await h.controller.reconcile(PROJECT);
  expect(h.bodies).toEqual([body]);
  expect(h.run().launchedAt).toBe(new Date(NOW + 7 * 3600000).toISOString());
  expect(readMaintenanceProject(PROJECT)!.lastLaunchAt).toBe(h.run().launchedAt);
});
test("admission deferred by the production spawn lane retries its payload after release", async () => {
  let refuse = true;
  const h = harness(true, { launch: async body => {
    if (refuse) { holdUpdate(); return { status: 503, body: { code: "AUTO_UPDATE_DRAIN" } }; }
    h.bodies.push(body); return { status: 202, body: { state: "starting", conversationId: "conversation_fixture_resumed", launchId: "resumed-launch" } };
  } });
  await h.controller.launchIfDue(input()); const run = h.run();
  expect(run.state).toBe("launching"); expect(run.admissionDeferred).toBe(true);
  expect(h.bodies).toHaveLength(0);
  await h.controller.reconcile(PROJECT); expect(h.bodies).toHaveLength(0);
  h.now(NOW + 7 * 3600000); refuse = false; releaseDrain(drainFile(), "maintenance-drain");
  await h.controller.reconcile(PROJECT);
  expect(h.bodies).toEqual([run.launchBody!]); expect(h.run().admissionDeferred).toBe(false);
});
test.each(["recorded", "pending"])("a maintenance receipt before binding settles under hold with dispatch %s", async dispatch => {
  const h = harness(); const run = claim();
  const { patchMaintenanceRun } = await import("./store");
  const createdAt = new Date(NOW).toISOString();
  patchMaintenanceRun(run.runId, { state: "launching", launchedAt: dispatch === "recorded" ? createdAt : null, launchBody: { clientAttemptId: run.runId } });
  const receipt = { state: "completed", createdAt, conversationId: "conversation_fixture_submitted", launchId: "submitted-launch" };
  h.now(NOW + 60_000);
  const original = h.registry.spawnReceiptForClientAttempt.bind(h.registry);
  h.registry.spawnReceiptForClientAttempt = id => id === run.clientAttemptId ? receipt as never : original(id);
  h.observe({ state: "ended", conversationId: receipt.conversationId, launchId: receipt.launchId, finalText: "Verdict: pass" });
  holdUpdate(); await h.controller.reconcile(PROJECT);
  expect(readMaintenanceProject(PROJECT)?.lastLaunchAt).toBe(createdAt);
  expect(maintenanceRuns(PROJECT)[0].state).toBe("succeeded"); expect(h.bodies).toHaveLength(0);
});

test("Casablanca launch admission and dispatch follow permanent UTC", async () => {
  const h = harness();
  const request = input();
  const window = { timeZone: "Africa/Casablanca", weekdays: [7], startHour: 2, endHour: 3 };
  request.settings.maintenance.window = window;
  const original = h.sources.settings;
  h.sources.settings = project => {
    const settings = original(project);
    return { ...settings, maintenance: { ...settings.maintenance!, window } };
  };
  h.now(Date.parse("2026-10-25T01:30:00Z"));
  expect(await h.controller.launchIfDue(request)).toContain("window");
  expect(readMaintenanceProject(PROJECT)).toBeNull();
  expect(h.bodies).toHaveLength(0);
  h.now(Date.parse("2026-10-25T02:30:00Z"));
  await h.controller.launchIfDue(request);
  expect(h.bodies).toHaveLength(1);
});

test("closed windows defer launches while a running turn still settles", async () => {
  const h = harness();
  const request = input();
  request.settings.maintenance.window = { timeZone: "Etc/UTC", weekdays: [1, 2, 3, 4, 5], startHour: 9, endHour: 17 };
  // Poll on a weekend after several missed intervals: no catch-up launch.
  h.now(Date.parse("2026-10-10T12:00:00Z"));
  expect(await h.controller.launchIfDue(request)).toContain("window");
  expect(readMaintenanceProject(PROJECT)).toBeNull();
  h.now(Date.parse("2026-10-12T09:00:00Z"));
  await h.controller.launchIfDue(request);
  await h.controller.launchIfDue(request);
  expect(h.bodies).toHaveLength(1);
  // A running turn still reconciles after the window closes.
  h.now(Date.parse("2026-10-12T17:00:00Z"));
  h.observe({ state: "ended", finalText: "Verdict: pass" });
  await h.controller.reconcile(PROJECT);
  expect(maintenanceRuns(PROJECT)[0].state).toBe("succeeded");
  await h.controller.launchIfDue(request);
  expect(h.bodies).toHaveLength(1);
});

for (const change of ["clock", "setting"]) test(`a window ${change} change during evidence preparation prevents dispatch`, async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const h = harness(true, { evidence: async () => { entered(); await pending; return []; } });
  const open = { timeZone: "Etc/UTC", weekdays: [3], startHour: 12, endHour: 13 };
  const original = h.sources.settings;
  let window = open;
  h.sources.settings = project => ({ ...original(project), maintenance: { ...input().settings.maintenance, window, updatedAt: new Date(NOW).toISOString(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  const request = input(); request.settings.maintenance.window = open;
  const launch = h.controller.launchIfDue(request);
  await ready;
  if (change === "clock") h.now(NOW + 60 * 60_000);
  else window = { ...open, weekdays: [4] };
  release();
  expect(await launch).toContain("window");
  expect(h.bodies).toHaveLength(0);
  window = { ...open, endHour: 14 };
  await h.controller.reconcile(PROJECT);
  expect(h.bodies).toHaveLength(1);
});

test("skip, coalescing and cooldown survive fresh controller processes", async () => {
  held = sandbox();
  const window = { timeZone: "Etc/UTC", weekdays: [1, 2, 3, 4, 5], startHour: 9, endHour: 17 };
  writeSeatTickSettings(PROJECT, { ...defaultSeatTickSettings(PROJECT), maintenance: { enabled: true, intervalHours: 3, window, updatedAt: "2026-10-09T09:00:00.000Z", setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  const restart = async (at: string) => {
    const program = `
      import { productionBoardMaintenanceController } from "./src/lib/boardMaintenance/run";
      import { defaultSeatTickSources } from "./src/lib/monitor/seatTickSources";
      import { readSeatTickSettings, effectiveSeatTickSettings } from "./src/lib/monitor/seatTickSettings";
      import { maintenanceRuns } from "./src/lib/boardMaintenance/store";
      import { input, PROJECT } from "./src/lib/boardMaintenance/testFixture";
      const now = Date.parse(${JSON.stringify(at)});
      const sources = { ...defaultSeatTickSources(), now: () => now, tasks: () => [], pipelines: () => [{ project: PROJECT, repoDir: "/fixtures/repository" }], latestDeployment: () => ({ state: "ok", value: null }) };
      let launches = 0;
      const controller = productionBoardMaintenanceController(sources, { evidence: async () => [], archive: () => {}, locale: () => "en", timeZone: () => "UTC", observe: async () => ({ state: "ended", finalText: "Verdict: pass" }), launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_fixture_window", launchId: "fixture-window-launch" } }; } });
      const request = input(); request.now = now; request.settings = effectiveSeatTickSettings(readSeatTickSettings(PROJECT), now, 300000);
      await controller.reconcile(PROJECT);
      await controller.launchIfDue(request); await controller.launchIfDue(request);
      await controller.reconcile(PROJECT);
      console.log(JSON.stringify({ launches, runs: maintenanceRuns(PROJECT).length }));
    `;
    const child = Bun.spawn([process.execPath, "-e", program], { cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: held.dir }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`maintenance child exited ${code}: ${stderr}`);
    return JSON.parse(stdout);
  };
  expect(await restart("2026-10-10T12:00:00Z")).toEqual({ launches: 0, runs: 0 });
  expect(await restart("2026-10-12T09:00:00Z")).toEqual({ launches: 1, runs: 1 });
  expect(await restart("2026-10-12T09:30:00Z")).toEqual({ launches: 0, runs: 1 });
  expect(await restart("2026-10-12T12:00:00Z")).toEqual({ launches: 1, runs: 2 });
});

test("a recovered undispatched claim stays held outside its current window", async () => {
  const h = harness(); claim();
  const settings = h.sources.settings;
  h.sources.settings = project => ({ ...settings(project), maintenance: { enabled: true, intervalHours: 3, updatedAt: new Date(NOW).toISOString(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, window: { timeZone: "Etc/UTC", weekdays: [1], startHour: 9, endHour: 17 } } });
  expect(await h.controller.reconcile(PROJECT)).toContain("window");
  expect(h.bodies).toHaveLength(0);
});

for (const mode of ["off", "malformed"]) test(`a ${mode} maintenance setting cannot dispatch a recovered claim`, async () => {
  const h = harness(); const run = claim();
  const { readSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const initial = h.sources.settings(PROJECT);
  writeSeatTickSettings(PROJECT, { ...initial, maintenance: { ...initial.maintenance!, enabled: mode !== "off", window: mode === "off" ? null : { timeZone: "Invalid/Zone", weekdays: [1], startHour: 9, endHour: 17 } } });
  h.sources.settings = readSeatTickSettings;
  expect(await h.controller.reconcile(PROJECT)).toContain("maintenance is off");
  expect(h.bodies).toHaveLength(0);
  expect(tasks()).toHaveLength(0);
  writeSeatTickSettings(PROJECT, initial);
  await h.controller.reconcile(PROJECT);
  expect(h.bodies).toHaveLength(1);
  expect(h.bodies[0].clientAttemptId).toBe(run.runId);
});

test("a submitted receipt reconciles outside the window before its binding checkpoint", async () => {
  const h = harness(); const run = claim();
  const { patchMaintenanceRun } = await import("./store");
  patchMaintenanceRun(run.runId, { state: "launching", launchedAt: new Date(NOW).toISOString() });
  const receipt = { state: "starting", conversationId: "conversation_fixture_window_receipt", launchId: "fixture-window-receipt" };
  h.registry.spawnReceiptForClientAttempt = id => id === run.clientAttemptId ? receipt as never : null;
  const original = h.sources.settings;
  h.sources.settings = project => ({ ...original(project), maintenance: { ...input().settings.maintenance, window: { timeZone: "Etc/UTC", weekdays: [1], startHour: 0, endHour: 1 }, updatedAt: new Date(NOW).toISOString(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  h.observe({ state: "ended", conversationId: receipt.conversationId, launchId: receipt.launchId, finalText: "Verdict: pass" });
  await h.controller.reconcile(PROJECT);
  expect(readMaintenanceRun(run.runId)!.state).toBe("succeeded");
  expect(h.bodies).toHaveLength(0);
});

test("maintenance fences new and recovered spawn admission and settles an admitted receipt after demotion", async () => {
  let owns = true, admit = false;
  const attempts: unknown[] = [], admitted: unknown[] = [];
  const current = () => owns;
  const h = harness(true, { launch: async (body, authorize) => {
    attempts.push(body.clientAttemptId);
    await Promise.resolve();
    owns = admit;
    try { authorize?.(); }
    catch (error) {
      if (attempts.length === 1) throw error;
      return { status: 500, body: { error: "authorization refused" } };
    }
    admitted.push(body.clientAttemptId);
    const receipt = { launchId: "fixture-launch", conversationId: "conversation_fixture_worker" };
    h.registry.spawnReceiptForClientAttempt = key => key === body.clientAttemptId ? receipt as never : null;
    owns = false;
    authorize?.();
    return { status: 202, body: receipt };
  } });
  await h.controller.launchIfDue({ ...input(), sweepIsCurrent: current });
  const id = h.run().runId;
  expect(admitted).toEqual([]);
  owns = true;
  await h.controller.reconcile(PROJECT, current);
  expect(admitted).toEqual([]);
  owns = admit = true;
  await h.controller.reconcile(PROJECT, current);
  expect(attempts).toEqual([id, id, id]);
  expect(admitted).toEqual([id]);
  expect(h.run()).toMatchObject({ state: "running", launchId: "fixture-launch" });
  h.observe({ state: "ended", finalText: "Verdict: pass" });
  await h.controller.reconcile(PROJECT, current);
  expect(readMaintenanceRun(id)?.state).toBe("succeeded");
  expect(admitted).toEqual([id]);
});

test("maintenance keeps a launch admitted while the traffic check was waiting", async () => {
  const { patchMaintenanceRun } = await import("./store");
  const h = harness();
  const current = Object.assign(() => true, { refresh: async () => {
    await Promise.resolve();
    patchMaintenanceRun(h.run().runId, { state: "running", launchId: "fixture-admitted" });
    return true;
  } });
  await h.controller.launchIfDue({ ...input(), sweepIsCurrent: current });
  expect(h.bodies).toHaveLength(0);
  expect(h.run()).toMatchObject({ state: "running", launchId: "fixture-admitted" });
});

test("a receipt admitted during a delayed reservation refusal still settles", async () => {
  const receipt = { launchId: "fixture-admitted", conversationId: "conversation_fixture_worker" };
  let refreshed = false;
  const h = harness(true, { launch: async (body, authorize) => {
    await authorize?.refresh?.();
    authorize?.();
    expect(h.registry.spawnReceiptForClientAttempt(String(body.clientAttemptId))).not.toBeNull();
    return { status: 202, body: receipt };
  } });
  const current = Object.assign(() => true, {
    forReservation: () => Object.assign(() => false, { refresh: async () => {
      const attempt = h.run().clientAttemptId;
      await Promise.resolve();
      h.registry.spawnReceiptForClientAttempt = key => key === attempt ? receipt as never : null;
      refreshed = true;
      return false;
    } }),
  });
  await h.controller.launchIfDue({ ...input(), sweepIsCurrent: current });
  expect(refreshed).toBe(true);
  expect(h.run()).toMatchObject({ state: "running", ...receipt });
});
