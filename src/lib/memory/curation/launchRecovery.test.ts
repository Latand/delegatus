import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { effectiveSeatTickSettings, readSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { emptySeatTickState } from "@/lib/monitor/types";
import { writeSeatTickState } from "@/lib/monitor/seatTickState";
import type { AgentLivenessRecord } from "@/lib/lifecycle/liveness";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { readSpawnAdmissionFence } from "@/lib/agent/spawnAdmission";
import { legatusProjectKey } from "@/lib/projects/serviceProject";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { roleMemoryCollection, roleScope } from "../roleStore";
import { selfFile } from "@/lib/links/self";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { curatorRecoveryGuard, settle } from "./admission";
import { curationAnswer } from "./answer";
import { applyCuration } from "./apply";
import { readCuration } from "./read";
import { scheduledCustodyFixture, CUSTODY_NOW, CUSTODY_PROJECT } from "./custody.fixture";
import { launchState } from "./launchState";
import { productionCurationController } from "./run";
import { claimPass, curationPanelRuns, machinePassAuthority, patchPass, readPassAuthority, type CuratorPass } from "./store";

const MINUTE = 60_000;
const iso = (delta = 0) => new Date(CUSTODY_NOW + delta).toISOString();
let dir: string, previous: string | undefined, f: ReturnType<typeof scheduledCustodyFixture>;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-launch-recovery-"));
  process.env.LLV_STATE_DIR = dir;
  seedRule(CUSTODY_PROJECT);
  f = scheduledCustodyFixture(dir);
  // The default task path is fixed at import, while pass keys repeat per test.
  f.sources.tasks = () => [];
});
afterEach(async () => {
  f.registry.close();
  await stopWorktreeSweepWorker();
  // Reading a terminal message also opens the process-wide registry. Drop
  // its connection before this case removes its isolated state directory.
  closeAgentRegistryForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});
function seedRule(project: string) {
  const scope = roleScope(project, "builder"), id = `r_${project.replace(/\W/g, "_")}`;
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put({ kind: "rule", id, scope, rule: "Inspect the requested scope before changing it.", why: "An earlier change used the wrong scope.", state: "active", hints: [],
      source: { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" }, createdAt: iso(), changedAt: iso() });
    tx.put({ kind: "scope", scope, revision: 1, history: [], active: [id] });
  });
}
const wakeAt = (delta: number) => { f.setNow(CUSTODY_NOW + delta); writeSeatTickState(CUSTODY_PROJECT, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: iso(delta) }); };
const body = (id: string) => ({ role: "curator", project: CUSTODY_PROJECT, cwd: dir, prompt: "Review the fixture scopes.", clientAttemptId: id });
/** The recorded shape of a stuck pass: prepared, with no launch time or ids. */
function stuck(patch: Partial<CuratorPass> = {}) {
  const pass = claimPass({ project: CUSTODY_PROJECT, repoDir: dir, now: CUSTODY_NOW })!;
  return patchPass(pass.id, { state: "launching", launchBody: body(pass.id), ...patch })!;
}
const answer = (delta: number) => curationAnswer(CUSTODY_PROJECT, effectiveSeatTickSettings(readSeatTickSettings(CUSTODY_PROJECT), CUSTODY_NOW + delta, 10 * MINUTE), CUSTODY_NOW + delta);
/** The production liveness reader's answer for the curator, and the seat's own. */
function curatorHost(conversationId: string, state: "alive" | "gone" | "unknown") {
  const seat = f.sources.liveness;
  f.sources.liveness = (async (query: { conversationId?: string }) => query?.conversationId === conversationId
    ? [{ conversationId, host: { state, pid: null, kind: "structured" }, lifecycle: state === "alive" ? "running" : "gone", reason: state === "alive" ? "host_alive_turn_active" : "host_gone_turn_open" } as AgentLivenessRecord]
    : seat()) as typeof seat;
}

test("a pass stuck for days with no launch trace is closed once and frees the timer", async () => {
  const pass = stuck();
  wakeAt(3 * 24 * 60 * MINUTE);
  expect(answer(3 * 24 * 60 * MINUTE).live).toMatchObject({ launch: { state: "unknown" }, reason: "launch result unknown" });
  const [one, two] = await Promise.all([f.controller.reconcile(CUSTODY_PROJECT), f.controller.reconcile(CUSTODY_PROJECT)]);
  expect([one, two].filter(Boolean)).toEqual(["curation: failed, launch-failed"]);
  expect(f.launches).toBe(0);
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "failed", failure: "launch-failed" });
  expect(machinePassAuthority()).toBeNull();
  expect(readSpawnAdmissionFence(pass.id)).not.toBeNull();
  expect(answer(3 * 24 * 60 * MINUTE).lastRun).toMatchObject({ state: "failed", reason: "the launch deadline passed and no agent was started" });
  // The timer runs on by itself: the next due pass has its own key.
  const next = claimPass({ project: CUSTODY_PROJECT, repoDir: dir, now: CUSTODY_NOW + 4 * 24 * 60 * MINUTE });
  expect(next?.id).not.toBe(pass.id);
});

test("an unanswered launch stays starting inside its deadline and settles after it", async () => {
  const controller = productionCurationController(f.sources, { ...f.ports, launchTimeoutMs: 1, launch: () => new Promise(() => {}) });
  const pass = stuck();
  expect(await controller.reconcile(CUSTODY_PROJECT)).toBe("curation: launch pending");
  expect(answer(14 * MINUTE).live).toMatchObject({ launch: { state: "starting", wait: "no-answer", deadlineAt: iso(15 * MINUTE) }, reason: "still starting: the launch request has not answered yet" });
  wakeAt(15 * MINUTE);
  expect(await controller.reconcile(CUSTODY_PROJECT)).toBe("curation: failed, launch-failed");
  expect(readPassAuthority(pass.id)?.state).toBe("failed");
});

test("a pass whose process lives is recorded as running and never launched again", async () => {
  const pass = stuck();
  await f.ports.launch(body(pass.id), () => {});
  const receipt = f.registry.spawnReceiptForClientAttempt(pass.id)!;
  f.registry.spawnHostStateForClientAttempt = () => "live";
  wakeAt(20 * MINUTE);
  const before = f.launches;
  expect(await f.controller.reconcile(CUSTODY_PROJECT)).toBeNull();
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "running", conversationId: receipt.conversationId, launchId: receipt.launchId });
  expect(f.launches).toBe(before);
  expect(machinePassAuthority()?.id).toBe(pass.id);
});

/** A delayed sweep must judge a finished turn by its own terminal record. */
async function completedReview() {
  const { pass } = await f.start();
  for (const scope of (await readCuration(pass)).reviewScopes) {
    let page = await readCuration(pass, scope);
    while ("rules" in page && !page.reviewComplete && page.cursor) page = await readCuration(pass, scope, page.cursor);
  }
  return pass;
}

test.each(["late poll", "poll crosses deadline", "exact deadline", "late recovery guard", "stale recovery guard"] as const)("an on-time curator completion is retained (%s)", async mode => {
  const pass = await completedReview();
  const complete = mode === "exact deadline" ? 60 * MINUTE : 59 * MINUTE;
  const guard = mode === "stale recovery guard" ? await curatorRecoveryGuard(pass.conversationId!, f.sources) : null;
  wakeAt(mode === "poll crosses deadline" ? 59 * MINUTE : 61 * MINUTE);
  const seat = f.sources.liveness;
  f.sources.liveness = (async (input: { conversationId?: string }) => {
    if (input.conversationId !== pass.conversationId) return seat();
    wakeAt(61 * MINUTE);
    return [{ conversationId: pass.conversationId, reason: "host_gone_turn_settled",
      lastRecordAt: iso(complete), host: { state: "gone" }, lifecycle: "gone" } as AgentLivenessRecord];
  }) as typeof seat;
  const controller = productionCurationController(f.sources, { ...f.ports, observe: undefined });
  if (guard) expect(guard).toThrow("timed-out");
  if (mode === "late recovery guard") await expect(curatorRecoveryGuard(pass.conversationId!, f.sources)).rejects.toThrow();
  else await controller.reconcile(CUSTODY_PROJECT);
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "succeeded", outcome: "reviewed", failure: null });
  expect(await controller.reconcile(CUSTODY_PROJECT)).toBeNull();
  expect(f.launches).toBe(1);
  expect(machinePassAuthority()).toBeNull();
});

test.each([
  { name: "missing", completedAt: null },
  { name: "malformed", completedAt: "unknown" },
  { name: "before launch", completedAt: iso(-MINUTE) },
  { name: "one millisecond late", completedAt: iso(60 * MINUTE + 1) },
  { name: "different conversation", completedAt: iso(59 * MINUTE) },
  { name: "different launch", completedAt: iso(59 * MINUTE) },
])("an overdue curator needs timely terminal evidence ($name)", async ({ name, completedAt }) => {
  const pass = await completedReview();
  wakeAt(62 * MINUTE);
  const controller = productionCurationController(f.sources, { ...f.ports,
    observe: async () => ({ state: "ended", completedAt,
      conversationId: name === "different conversation" ? "unrelated" : pass.conversationId!,
      launchId: name === "different launch" ? "unrelated" : pass.launchId!, finalText: "Done" }) });
  expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("timed-out");
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "partial", partialReason: "timed-out" });
  expect(f.launches).toBe(1);
});

test("timely terminal evidence preserves a turn error", async () => {
  const pass = await completedReview();
  wakeAt(61 * MINUTE);
  const controller = productionCurationController(f.sources, { ...f.ports, observe: async () => ({
    state: "ended", conversationId: pass.conversationId!, launchId: pass.launchId!,
    completedAt: iso(59 * MINUTE), turnError: "fixture failure",
  }) });
  expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("turn-error");
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "partial", failure: "turn-error" });
  expect(f.launches).toBe(1);
});

test("a terminal liveness row for another participant cannot supply a curator completion time", async () => {
  const pass = await completedReview();
  wakeAt(61 * MINUTE);
  const seat = f.sources.liveness;
  f.sources.liveness = (async (input: { conversationId?: string }) => input.conversationId !== pass.conversationId
    ? seat() : [{ conversationId: f.seatId, reason: "host_gone_turn_settled", lastRecordAt: iso(59 * MINUTE),
      host: { state: "gone" }, lifecycle: "gone" } as AgentLivenessRecord]) as typeof seat;
  const controller = productionCurationController(f.sources, { ...f.ports, observe: undefined });
  expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("timed-out");
  expect(readPassAuthority(pass.id)).toMatchObject({ state: "partial", partialReason: "timed-out" });
  expect(f.launches).toBe(1);
});

test("an accepted launch without a proven process is unknown, keeps the claim, and ends at the turn limit", async () => {
  const pass = stuck({ launchedAt: iso() });
  await f.ports.launch(body(pass.id), () => {});
  f.registry.spawnHostStateForClientAttempt = () => "unknown";
  const controller = productionCurationController(f.sources, { ...f.ports,
    observe: async () => ({ state: "failed", failure: { kind: "launch-failed", detail: "no host proved the launch" } }) });
  wakeAt(16 * MINUTE);
  expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("launch result unknown");
  expect(answer(16 * MINUTE).live).toMatchObject({ launch: { state: "unknown", wait: "unproven" } });
  expect(machinePassAuthority()?.id).toBe(pass.id);
  expect(f.launches).toBe(1);
  wakeAt(60 * MINUTE);
  expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("timed-out");
  expect(machinePassAuthority()).toBeNull();
});

test.each(["alive", "gone", "unknown"] as const)("a lost receipt with the conversation present is recovered: host %s", async host => {
  const pass = stuck({ launchedAt: iso() });
  const conversationId = "conversation_lost_receipt";
  f.sources.tasks = () => [{ id: "service-runs", project: CUSTODY_PROJECT, assignments: [{ clientAttemptId: pass.id, conversationId }] } as never];
  curatorHost(conversationId, host);
  wakeAt(5 * MINUTE);
  const detail = await f.controller.reconcile(CUSTODY_PROJECT);
  expect(f.launches).toBe(0);
  expect(readPassAuthority(pass.id)?.conversationId).toBe(conversationId);
  if (host === "gone") {
    expect(detail).toBe("curation: failed, host-died");
    expect(machinePassAuthority()).toBeNull();
  } else {
    expect(readPassAuthority(pass.id)?.state).toBe(host === "alive" ? "running" : "launching");
    expect(machinePassAuthority()?.id).toBe(pass.id);
  }
});

test("a restart between the reservation and the launch sends it once under the same key", async () => {
  const pass = stuck();
  const script = `
    import { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } from ${JSON.stringify(path.join(import.meta.dir, "custody.fixture.ts"))};
    import { machinePassAuthority } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const f = scheduledCustodyFixture(${JSON.stringify(dir)}, { seatId: ${JSON.stringify(f.seatId)}, now: CUSTODY_NOW + 60_000 });
    const first = await f.controller.reconcile(CUSTODY_PROJECT);
    await f.controller.reconcile(CUSTODY_PROJECT);
    console.log(JSON.stringify({ first, launches: f.launches, pass: machinePassAuthority() }));
    f.registry.close();`;
  const child = Bun.spawn([process.execPath, "--eval", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toMatchObject({ first: `curation: launched ${pass.id}`, launches: 1, pass: { id: pass.id, conversationId: expect.any(String) } });
}, 20_000);

test("unreadable launch records hold the claim and say so, then recover without a manual step", async () => {
  const pass = stuck({ launchedAt: iso() });
  const read = f.registry.spawnReceiptForClientAttempt;
  f.registry.spawnReceiptForClientAttempt = () => { throw Error("fixture registry unreadable"); };
  // The seat evidence reads the same registry; only the pass lookup fails here.
  patchPass(pass.id, { launchedAt: null });
  wakeAt(2 * 60 * MINUTE);
  expect(await f.controller.reconcile(CUSTODY_PROJECT)).toContain("launch result unknown");
  expect(answer(2 * 60 * MINUTE).live).toMatchObject({ launch: { state: "unknown", wait: "unreadable" } });
  expect(machinePassAuthority()?.id).toBe(pass.id);
  expect(f.launches).toBe(0);
  f.registry.spawnReceiptForClientAttempt = read;
  expect(await f.controller.reconcile(CUSTODY_PROJECT)).toBe("curation: failed, launch-failed");
  expect(machinePassAuthority()).toBeNull();
});

test("a receipt that appears after the first read wins over closing the launch", async () => {
  const pass = stuck();
  const read = f.registry.spawnReceiptForClientAttempt.bind(f.registry);
  let reads = 0;
  f.registry.spawnReceiptForClientAttempt = id => {
    // Reconcile and the close both saw nothing; the reservation then won the lock.
    if (++reads === 3) void f.ports.launch(body(pass.id), () => {});
    return read(id);
  };
  f.registry.spawnHostStateForClientAttempt = () => "unknown";
  wakeAt(2 * 60 * MINUTE);
  await f.controller.reconcile(CUSTODY_PROJECT);
  expect(readSpawnAdmissionFence(pass.id)).toBeNull();
  expect(readPassAuthority(pass.id)).toMatchObject({ conversationId: read(pass.id)!.conversationId, state: "failed", outcome: "unread", failure: "timed-out" });
});

test("a refused launch and a broken-off request keep their cause", async () => {
  const pass = stuck();
  const broken = productionCurationController(f.sources, { ...f.ports, launch: async () => { throw Error("fixture launch broke off"); } });
  await expect(broken.reconcile(CUSTODY_PROJECT)).rejects.toThrow("broke off");
  expect(answer(MINUTE).live).toMatchObject({ launch: { state: "starting", wait: "error" }, detail: "fixture launch broke off" });
  const refused = productionCurationController(f.sources, { ...f.ports, launch: async () => ({ status: 400, body: { error: "fixture refusal" } }) });
  expect(await refused.reconcile(CUSTODY_PROJECT)).toBe("curation: failed, launch-refused: fixture refusal");
  expect(answer(MINUTE).lastRun).toMatchObject({ id: pass.id, failure: "launch-refused", reason: "the launch was refused (fixture refusal)" });
});

test("the service project hosts no pass; the next project's pass finishes its rules and shows in its panel", async () => {
  const service = legatusProjectKey("fixture-install"), scope = roleScope(service, "legatus");
  fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
  fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture-install", label: "fixture", publicUrl: null }));
  const intent = { project: service, clientRequestId: "designate-fixture", conversationId: "conversation_service" };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Review the saved choices.", mode: "existing", now: iso() });
  completeOrchestratorSeatIntent({ ...intent, path: null, now: iso() });
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    const rule = tx.get(`r:r_${CUSTODY_PROJECT.replace(/\W/g, "_")}`);
    if (rule?.kind !== "rule") throw Error("rule missing");
    tx.put({ ...rule, id: "r_service", scope, operatorCorrection: true });
    tx.put({ kind: "scope", scope, revision: 1, history: [], active: ["r_service"] });
  });
  f.sources.activeSeats = () => [service, CUSTODY_PROJECT];
  writeSeatTickState(service, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: iso(1) });
  f.setNow(CUSTODY_NOW + 1);
  const tick = (project: string) => f.controller.launchIfDue({ project, now: CUSTODY_NOW + 1, settings: effectiveSeatTickSettings(f.sources.settings(project), CUSTODY_NOW + 1, 10 * MINUTE) } as never);
  expect(await tick(CUSTODY_PROJECT)).toContain("launched");
  const pass = machinePassAuthority()!;
  expect(pass.project).toBe(CUSTODY_PROJECT);
  expect(f.launches).toBe(1);
  // Its waiting correction comes first in the host's own list.
  expect((await readCuration(pass)).reviewScopes).toEqual([scope, roleScope(CUSTODY_PROJECT, "builder")]);
  expect(await readCuration(pass, scope)).toMatchObject({ reviewComplete: true, rules: [{ id: "r_service", operatorCorrection: true }] });
  applyCuration(pass, { scopes: [{ scope, revision: 1, order: ["r_service"] }] }, iso(2));
  await readCuration(pass, roleScope(CUSTODY_PROJECT, "builder"));
  expect(settle(pass, { sources: f.sources, archive: () => {} }, null)).toContain("settled");
  expect(curationPanelRuns(service).last).toMatchObject({ id: pass.id, state: "succeeded", outcome: "reviewed", counts: { calls: 1 } });
  expect(curationPanelRuns(CUSTODY_PROJECT).last?.id).toBe(pass.id);
  // Only the service seat is left: nothing may be launched for it.
  f.sources.activeSeats = () => [service];
  expect(await tick(service)).toBe("curation: paused, no eligible project: the service project hosts no curator");
  expect(f.launches).toBe(1);
});

test("a held launch names what it waits for", () => {
  const pass = stuck({ launchWait: "deployment" });
  expect(launchState(pass, CUSTODY_NOW + 30 * MINUTE)).toEqual({ state: "starting", wait: "deployment", deadlineAt: iso(60 * MINUTE) });
  expect(launchState({ ...pass, state: "running" }, CUSTODY_NOW)).toBeNull();
});
