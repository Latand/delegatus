import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FileRuntimeEventStore } from "@/lib/runtime/eventStore";
import { createEngineHostLedgerProjection } from "@/lib/runtime/engineHostEvents";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { compactDeployment } from "@/lib/mcp/compactAnswers";
import { viewerDeploymentSummary } from "@/lib/runtime/contracts";
import { structuredRestartFixture } from "@/lib/runtime/startupRecipient.fixture";
import { initializeRecipientInterruptionIndex, interruptionObligationStore, recipientInterruptionEvidence,
  STAGE_CUT_RESOLUTION } from "@/lib/runtime/interruptionObligations";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import { ApplyController } from "./apply";
import { checkoutDeploymentByIdempotencyKey, checkoutDeployments, saveCheckoutDeployment } from "./deployments";
import * as deploymentActions from "./deployments";
import type { LauncherRecord } from "./launcher";
import { CheckoutWorkObserver, deploymentHandoff, type WorkEvidence } from "./protectedWork";
import { PROTECTED_WORK_BUDGET_MS, type CutIdentity, type WorkInventory } from "./protectedWorkInventory";
import { compactFile, handoffDirectory, pendingDirectory, pendingFile, saveObservation } from "./protectedWorkStore";
import { checkoutWorkEvidence, hostTurnCompleted, nativeWorkProgress, protectedDelivery } from "./protectedWorkEvidence";

const start = Date.parse("2026-12-01T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const roots: string[] = [];
const observers: CheckoutWorkObserver[] = [];
// The real journal uses wall time when pruning settled interruption records.
beforeEach(() => setSystemTime(new Date(start)));
afterEach(() => {
  setSystemTime();
  for (const observer of observers.splice(0)) observer.stop();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function host(n: number): CutIdentity {
  return { conversationId: `conversation_worker_${n}`, hostKey: `codex:host-${n}`, turnRef: `turn-${n}`,
    claimEpoch: 5, stage: null, owner: "structured startup", watching: false };
}

function fixture(hosts: CutIdentity[], clock = { now: start }) {
  const root = mkdtempSync(join(tmpdir(), "deploy-work-"));
  roots.push(root);
  const dir = join(root, "self-update"), cuts = join(root, "interruption-obligations");
  mkdirSync(dir);
  const deliveries = new Set<string>();
  const stages: Pipeline[] = [];
  const registry = { current: null as ReturnType<typeof structuredRestartFixture>["registry"] | null };
  // Startup decides the cuts first and finishes adoption later.
  const startup = { recognized: true, complete: true };
  const evidence = checkoutWorkEvidence({
    hostEntry: key => registry.current?.hostEntry(key) ?? null,
    hosts: () => structuredClone(hosts), pipelines: () => stages,
    pipeline: id => stages.find(row => row.id === id) ?? null,
    cuts: conversation => recipientInterruptionEvidence(cuts, [conversation]).records,
    delivered: (conversation, key) => deliveries.has(JSON.stringify([conversation, key])),
    recognitionComplete: () => startup.complete, recognized: () => startup.recognized, cutsFinal: () => startup.complete,
  });
  const reader = (source = evidence) => {
    const observer = new CheckoutWorkObserver(dir, source, () => clock.now);
    observers.push(observer);
    return observer;
  };
  const writer = reader();
  const status = (id: string) => checkoutDeployments(dir, clock.now).find(row => row.deploymentId === id)!;
  const inventory = (id: string): WorkInventory => JSON.parse(readFileSync(join(root, status(id).protectedWork!.inventory), "utf8"));
  const dispatch = (id: string, observer = writer, afterCapture?: () => void) => {
    const apply = new ApplyController(dir, (deployment, mode) => {
      const verdict = observer.capture(deployment, mode);
      if (mode === "switch") afterCapture?.();
      return verdict;
    }, () => clock.now);
    const revision = "a".repeat(40);
    saveCheckoutDeployment(dir, { deploymentId: id, idempotencyKey: id, requestedRevision: revision, revision, revisionNumber: 1,
      phase: "admitted", terminal: false, error: null, health: [], candidate: null, previous: null, owner: { pid: 1, startIdentity: "start" },
      createdAt: iso(clock.now), updatedAt: iso(clock.now), mcpRuntime: { candidate: null, previous: null, health: [], publications: [] } });
    const launcher = { launcher: { pid: 5, startIdentity: "7", relaunch: 1, state: "healthy" }, releasePointer: join(dir, "pointer.json"),
      requestFile: join(dir, "request-install.json"), web: { state: "healthy", revision: "aaaaaaa" },
      runtimeHost: { state: "healthy", revision: "aaaaaaa" } } as LauncherRecord;
    apply.begin(launcher, revision, "seat", id);
    observer.prepare(id);
    apply.send(launcher);
    return { apply, launcher };
  };
  const deploy = (id: string, rollback = false) => {
    const { apply, launcher } = dispatch(id);
    const handoff = deploymentHandoff(dir)!;
    handoff.close(true);
    const successor = new ApplyController(dir);
    const error = rollback ? { kind: "fell-back" as const, revision: "aaaaaaa", detail: "The candidate failed to start" } : null;
    expect(successor.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId, error } }, true, clock.now))
      .toBe(rollback ? "failed" : "done");
    return handoff;
  };
  const record = (n: number, patch: { engine?: "codex" | "claude"; hostKey?: string; claimEpoch?: number; answeredBy?: string; stage?: CutIdentity["stage"]; boundary?: string } = {}) => {
    const item = host(n);
    return interruptionObligationStore(cuts).record({
      engine: "codex", conversationId: `conversation_worker_${n}`, path: join(root, `host-${n}.jsonl`),
      hostKey: item.hostKey!, claimEpoch: item.claimEpoch, turnRef: item.turnRef, owner: null, seat: null,
      checkpoint: { lastEventAt: clock.now, lastEventKind: "item" }, boundary: `cut-${clock.now}`,
      reason: "viewer-restart", recordedAt: iso(clock.now), ...patch,
    }).obligation;
  };
  return { registry, startup, hosts, clock, root, dir, cuts, dispatch, record, evidence, writer, reader, status, inventory, deploy, stages,
    deliver: (conversation: string, key: string) => deliveries.add(JSON.stringify([conversation, key])) };
}

test("a native switch with no interrupted turns carries an empty inventory through serving settlement", async () => {
  const f = fixture([]);
  f.deploy("checkout-empty");
  const reader = f.reader();
  reader.start();
  await reader.sample();
  const receipt = f.status("checkout-empty");
  expect(receipt).toMatchObject({ phase: "succeeded", terminal: true,
    protectedWork: { state: "recovered", owed: 0, recovered: 0, givenUp: 0, items: [] } });
  expect(f.inventory(receipt.deploymentId).rows).toEqual([]);
  expect(compactDeployment(receipt).protectedWork).toEqual(viewerDeploymentSummary(receipt).protectedWork);
});

function stageHost(n: number, pipelineId: string, stageId: string, attempt: number | null): CutIdentity {
  return { ...host(n), stage: { pipelineId, stageId, attempt }, owner: "pipeline controller", watching: true };
}

test.each(["paused", "needs_decision", "lost", "cut", "late", "late cut", "new decision"] as const)(
  "a successor checks parked stage custody before settling the report (%s)", async scenario => {
    const item = stageHost(1, "lane", "build", 1);
    const f = fixture([item]);
    const { registry, sessionId } = structuredRestartFixture(f.root, "codex");
    try {
      f.registry.current = registry;
      item.hostKey = `codex:${sessionId}`;
      item.process = captureProcessIdentity(process.pid);
      const before = registry.hostEntry(item.hostKey)!;
      registry.upsert({ ...before, status: "idle", claimEpoch: 6, structuredHost: { ...before.structuredHost!,
        endpoint: `codex-unix:${join(f.root, "rpc.sock")}`, writerClaimEpoch: 6, process: scenario === "lost"
          ? { ...item.process, startIdentity: "different" } : item.process } });
      const lane = { id: "lane", state: scenario === "new decision" ? "running" : scenario === "paused" ? "paused" : "needs_decision",
        runs: [{ stageId: "build", attempts: [{ n: 1, state: scenario === "new decision" ? "running" : "needs_decision",
          conversationId: item.conversationId }] }] } as Pipeline;
      f.stages.push(lane);
      const id = "checkout-parked";
      const handoff = f.deploy(id);
      lane.state = "needs_decision";
      lane.runs[0].attempts[0].state = "needs_decision";
      const late = scenario === "late" || scenario === "late cut";
      if (late) f.startup.recognized = f.startup.complete = false;
      if (scenario === "cut") {
        f.record(1, { stage: item.stage, hostKey: item.hostKey });
      }
      await initializeRecipientInterruptionIndex(f.cuts);
      if (scenario !== "new decision" && scenario !== "cut") {
        expect(f.evidence.read(f.inventory(id).rows[0], start, Infinity, false).state).toBeUndefined();
      }
      const observer = f.reader({ ...f.evidence, read: (row, at, next) => f.evidence.read(row, at, next, true) });
      observer.start();
      await observer.sample();
      if (late) {
        const cut = scenario === "late cut" ? f.record(1, { stage: item.stage, hostKey: item.hostKey }) : null;
        if (cut) handoff.onCut(cut);
        f.clock.now += PROTECTED_WORK_BUDGET_MS;
        expect(f.status(id).protectedWork).toMatchObject({ owed: 1, givenUp: 0 });
        if (cut) expect(f.inventory(id).rows[0].obligationId).toBe(cut.id);
        f.startup.recognized = f.startup.complete = true;
        f.clock.now++;
        await observer.sample();
      }
      const survived = scenario === "paused" || scenario === "needs_decision" || scenario === "late";
      expect(f.inventory(id).rows[0].state).toBe(survived ? "not_interrupted" : "given_up");
      expect(f.status(id).protectedWork).toMatchObject(survived
        ? { state: "recovered", givenUp: 0, owed: 0, recovered: 0, items: [] }
        : { state: "needs_decision", givenUp: 1 });
    } finally { registry.close(); }
  },
);

const engines: ("codex" | "claude")[] = ["codex", "claude"];

/** A parked lane whose idle host the deployment replaces the way each engine
    does: Codex keeps its process, while the Claude process ends with its Viewer. */
async function idleStage(engine: typeof engines[number], lane: Pipeline["state"], attempt: Partial<PipelineStageAttempt>,
  after?: (f: ReturnType<typeof fixture>, item: CutIdentity, registry: ReturnType<typeof structuredRestartFixture>["registry"]) => void,
  census: Partial<CutIdentity> = {}) {
  const item = { ...stageHost(1, "lane", "build", 1), turnRef: null };
  const f = fixture([item]);
  const { registry, sessionId } = structuredRestartFixture(f.root, engine);
  try {
    f.registry.current = registry;
    item.hostKey = `${engine}:${sessionId}`;
    Object.assign(item, { process: captureProcessIdentity(process.pid) }, census);
    const before = registry.hostEntry(item.hostKey)!;
    if (engine === "codex") registry.upsert({ ...before, status: "idle", claimEpoch: 5, structuredHost: { ...before.structuredHost!,
      endpoint: `codex-unix:${join(f.root, "rpc.sock")}`, writerClaimEpoch: 5, process: item.process ?? null } });
    f.stages.push({ id: "lane", state: lane, cursor: { stageId: "build" }, runs: [{ stageId: "build", attempts: [
      { n: 1, conversationId: item.conversationId, ...attempt }] }] } as unknown as Pipeline);
    const id = "checkout-idle";
    f.deploy(id);
    f.clock.now += 1000;
    after?.(f, item, registry);
    await initializeRecipientInterruptionIndex(f.cuts);
    const observer = f.reader({ ...f.evidence, read: (row, at, next) => f.evidence.read(row, at, next, true) });
    observer.start();
    await observer.sample();
    f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
    return { rows: f.inventory(id).rows, report: f.status(id).protectedWork! };
  } finally { registry.close(); }
}

const waiting = { state: "needs_decision" } as const;
const filed = { state: "running", report: { at: iso(start - 60_000) } } as Partial<PipelineStageAttempt>;

test.each(engines.flatMap(engine => [[engine, "paused", filed], [engine, "needs_decision", waiting]] as const))(
  "an idle %s host on a %s lane lost nothing", async (engine, lane, attempt) => {
    const { rows, report } = await idleStage(engine, lane, attempt);
    expect(rows).toMatchObject([{ state: "not_interrupted" }]);
    expect(report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0, items: [] });
  });

test.each(engines)("a parked %s stage with a recorded cut or a retry after the deployment stays a loss", async engine => {
  const cut = await idleStage(engine, "needs_decision", waiting, (f, item) =>
    f.record(1, { engine, stage: item.stage, hostKey: item.hostKey! }));
  expect(cut.report).toMatchObject({ state: "needs_decision", givenUp: 1, items: [{ stage: { stageId: "build", attempt: 1 } }] });
  const retried = await idleStage(engine, "needs_decision", waiting, f => {
    f.stages[0].state = "running";
    f.stages[0].runs[0].attempts.push({ n: 2, state: "running", conversationId: "conversation_retry" } as PipelineStageAttempt);
  });
  expect(retried.report).toMatchObject({ state: "needs_decision", givenUp: 1 });
});

test.each(["replaced", "retired"])("an idle parked Codex host that the deployment lost stays a loss (%s)", async loss => {
  const { report } = await idleStage("codex", "needs_decision", waiting, (_f, item, registry) => {
    const entry = registry.hostEntry(item.hostKey!)!;
    registry.upsert({ ...entry, status: loss === "retired" ? "dead" : "idle", structuredHost: { ...entry.structuredHost!,
      process: loss === "retired" ? null : { ...item.process!, startIdentity: "different" } } });
  });
  expect(report).toMatchObject({ state: "needs_decision", givenUp: 1 });
});

test.each(engines.flatMap(engine => (["needs_decision", "running"] as const).map(lane => [engine, lane] as const)))(
  "a %s attempt that failed before the cut adds no loss on a %s lane", async (engine, lane) => {
    const failed = { state: "failed", completedAt: iso(start - 1) } as const;
    expect((await idleStage(engine, lane, failed)).report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0 });
    // A host that was gone before the census can still leave an unfinished turn for startup to record.
    for (const gone of [null, { ...captureProcessIdentity(process.pid), startIdentity: "different" }]) {
      const recorded = await idleStage(engine, lane, failed, (f, item) =>
        f.record(1, { engine, stage: item.stage, hostKey: item.hostKey! }), { process: gone, turnRef: "turn-1" });
      expect(recorded.report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0 });
    }
    const later = await idleStage(engine, lane, { state: "running" }, f =>
      Object.assign(f.stages[0].runs[0].attempts[0], { state: "failed", completedAt: iso(start) }));
    expect(later.report).toMatchObject({ state: "needs_decision", givenUp: 1,
      items: [{ reason: "The interrupted attempt was failed without a report" }] });
  });

const failedEarlier = { state: "failed", completedAt: iso(start - 60_000) } as const;
const liveTurn = { turnRef: "turn-1", watching: false };
const failedLoss = { state: "needs_decision", owed: 0, givenUp: 1, items: [{ stage: { stageId: "build", attempt: 1 },
  reason: "The interrupted attempt was failed without a report" }] };

test.each(engines.flatMap(engine => [[engine, "at the census", liveTurn], [engine, "after the census", {}]] as const))(
  "a %s turn cut on an attempt that had failed earlier stays a loss (started %s)", async (engine, _started, census) => {
    let handedOff: ReturnType<ReturnType<typeof fixture>["evidence"]["read"]> | undefined;
    const { report } = await idleStage(engine, "needs_decision", failedEarlier, (f, item) => {
      const cut = f.record(1, { engine, stage: item.stage, hostKey: item.hostKey! });
      const row = f.inventory("checkout-idle").rows[0];
      // The handoff can bind the record to the row before the sampler reads it.
      handedOff = f.evidence.read({ ...row, obligationId: cut.id, watching: false }, start, Infinity, true);
    }, census);
    expect(report).toMatchObject(failedLoss);
    expect(handedOff).toMatchObject({ state: "given_up" });
  });

test.each([["at the census", liveTurn], ["after the census", {}]] as const)(
  "a Codex host lost with an open turn of an earlier failed attempt stays a loss (started %s)", async (_started, census) => {
    const { report } = await idleStage("codex", "needs_decision", failedEarlier, (_f, item, registry) => {
      const entry = registry.hostEntry(item.hostKey!)!;
      registry.upsert({ ...entry, status: "dead", structuredHost: { ...entry.structuredHost!, activeTurnRef: "turn-1", process: null } });
    }, census);
    expect(report).toMatchObject(failedLoss);
  });

test("an idle Codex host of an earlier failed attempt adds no loss when the deployment loses it", async () => {
  const { report } = await idleStage("codex", "needs_decision", failedEarlier, (_f, item, registry) => {
    const entry = registry.hostEntry(item.hostKey!)!;
    registry.upsert({ ...entry, status: "dead", structuredHost: { ...entry.structuredHost!, process: null } });
  });
  expect(report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0 });
});

test.each(["adopted", "not adopted yet"])("a live Codex turn of an earlier failed attempt is decided by its adoption (%s)", async host => {
  const adopted = host === "adopted";
  const { report } = await idleStage("codex", "needs_decision", failedEarlier, (f, item, registry) => {
    f.startup.complete = false;
    const entry = registry.hostEntry(item.hostKey!)!;
    if (adopted) registry.upsert({ ...entry, status: "live", claimEpoch: 6,
      structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 6, activeTurnRef: "turn-1" } });
  }, liveTurn);
  expect(report).toMatchObject(adopted ? { state: "recovered", owed: 0, givenUp: 0 }
    : { state: "needs_decision", owed: 1, givenUp: 0, items: [{ stage: { stageId: "build", attempt: 1 } }] });
});

test.each(engines)("a %s turn of an earlier failed attempt that completed before the release adds no loss", async engine => {
  const { report } = await idleStage(engine, "needs_decision", failedEarlier, (f, item) =>
    writeFileSync(join(handoffDirectory(f.dir, "checkout-idle"), "turn.completed"),
      JSON.stringify({ hostKey: item.hostKey, epoch: item.claimEpoch, turnRef: item.turnRef })), liveTurn);
  expect(report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0 });
});

test.each(engines.flatMap(engine => [[engine, "paused", "filed", filed], [engine, "needs_decision", "waiting", waiting],
  [engine, "needs_decision", "failed", failedEarlier]] as const))(
  "an idle %s host on a %s lane (%s attempt) settles while startup is still adopting at the deadline", async (engine, lane, _label, attempt) => {
    const settled = await idleStage(engine, lane, attempt, f => { f.startup.complete = false; });
    expect(settled.rows).toMatchObject([{ state: "not_interrupted" }]);
    expect(settled.report).toMatchObject({ state: "recovered", owed: 0, givenUp: 0, items: [] });
    const undecided = await idleStage(engine, lane, attempt, f => { f.startup.recognized = f.startup.complete = false; });
    expect(undecided.report).toMatchObject({ state: "needs_decision", owed: 1, items: [{ stage: { stageId: "build", attempt: 1 } }] });
    const cut = await idleStage(engine, lane, attempt, (f, item) => {
      f.startup.complete = false;
      f.record(1, { engine, stage: item.stage, hostKey: item.hostKey! });
    });
    expect(cut.report).toMatchObject({ state: "needs_decision", items: [{ stage: { stageId: "build", attempt: 1 } }] });
  });

test.each([["paused", filed], ["needs_decision", waiting]] as const)(
  "a lost idle Codex host on a %s lane stays visible while startup is still adopting", async (lane, attempt) => {
    const { report } = await idleStage("codex", lane, attempt, (f, item, registry) => {
      f.startup.complete = false;
      const entry = registry.hostEntry(item.hostKey!)!;
      registry.upsert({ ...entry, status: "dead", structuredHost: { ...entry.structuredHost!, process: null } });
    });
    expect(report).toMatchObject({ state: "needs_decision", owed: 1, items: [{ stage: { stageId: "build", attempt: 1 } }] });
  });

test.each(engines)("a parked %s attempt that a retry releases after the deployment stays a loss", async engine => {
  // retry-stage keeps an earlier completion time when it fails the parked attempt.
  const { report } = await idleStage(engine, "needs_decision", { ...waiting, completedAt: iso(start - 1) }, f =>
    Object.assign(f.stages[0].runs[0].attempts[0], { state: "failed" }));
  expect(report).toMatchObject({ state: "needs_decision", givenUp: 1 });
});

test.each((["turn", "wakeup"] as const).flatMap(evidence =>
  (["holds", "stops", "parks", "delivers", "reports", "goes unobserved", "cut", "fails",
    "fails at deadline", "stops after sample", "controller"] as const).map(outcome => [evidence, outcome] as const)))(
  "a restored stage with a fresh %s stays owed until its outcome is known (%s)", async (evidence, outcome) => {
    const item = stageHost(1, "lane", "visual", 1);
    const f = fixture([item]);
    const { registry, sessionId } = structuredRestartFixture(f.root, "claude");
    try {
      f.registry.current = registry;
      item.hostKey = `claude:${sessionId}`;
      f.stages.push({ id: "lane", state: "running", cursor: { stageId: "visual" },
        runs: [{ stageId: "visual", attempts: [{ n: 1, state: "running", conversationId: item.conversationId }] }] } as Pipeline);
      const id = "checkout-wait";
      const handoff = f.deploy(id);
      if (outcome === "controller") handoff.onCut(f.record(1, {
        engine: "claude", hostKey: item.hostKey, stage: item.stage, answeredBy: STAGE_CUT_RESOLUTION,
      }));
      const lane = f.stages[0], attempt = lane.runs[0].attempts[0];
      attempt.restoreContinuation = { cutAt: iso(start), conversationId: item.conversationId!,
        transcriptPath: "visual", count: 1, promptBoundary: 1, requestedAt: iso(start), deadline: iso(start + 180000),
        clientMessageId: "restore-visual" };
      const before = registry.hostEntry(item.hostKey)!;
      const turn = (started: number | null) => registry.upsert({ ...before, status: "live", claimEpoch: 6,
        structuredHost: { ...before.structuredHost!, writerClaimEpoch: 6, process: captureProcessIdentity(process.pid),
          activeTurnRef: started === null ? null : "waiting", agentStateTurnStartedAt: started } });
      f.clock.now += 10_000;
      turn(evidence === "turn" ? start + 1 : null);
      if (evidence === "wakeup") attempt.backgroundWait = {
        openedAt: iso(f.clock.now), since: iso(f.clock.now), until: iso(f.clock.now + PROTECTED_WORK_BUDGET_MS),
        silentSince: start + 1, tasks: [{ id: "scheduled", kind: "wakeup" }],
      };
      await initializeRecipientInterruptionIndex(f.cuts);
      const observer = f.reader();
      observer.start();
      await observer.sample();
      expect(f.status(id).protectedWork).toMatchObject({ state: "observing", owed: 1, recovered: 0 });
      if (outcome !== "goes unobserved") f.clock.now = start + PROTECTED_WORK_BUDGET_MS - 1000;
      if (outcome === "stops" || outcome === "parks") {
        turn(null);
        delete attempt.backgroundWait;
      }
      if (outcome === "parks") {
        lane.state = attempt.state = "needs_decision";
        attempt.error = "restart continuation 1 of 3 stopped";
      }
      if (outcome === "delivers") f.deliver(item.conversationId!, "restore-visual");
      if (outcome === "reports") attempt.report = { at: iso(f.clock.now) } as PipelineStageAttempt["report"];
      await observer.sample();
      if (outcome === "cut" || outcome === "fails" || outcome === "fails at deadline") {
        const cut = f.record(1, { engine: "claude", hostKey: item.hostKey, stage: item.stage });
        if (outcome !== "fails at deadline") handoff.onCut(cut);
        if (outcome !== "cut") {
          interruptionObligationStore(f.cuts).update(cut.id, { state: "failed", resolvedAt: iso(f.clock.now) });
          if (outcome === "fails at deadline") f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
          await observer.sample();
          expect(f.status(id).protectedWork).toMatchObject({ givenUp: 1, items: [{ reason: "The interruption continuation failed" }] });
          return;
        }
      }
      if (outcome === "stops after sample") {
        turn(null);
        delete attempt.backgroundWait;
      }
      const settled = outcome === "delivers" || outcome === "reports";
      expect(f.status(id).protectedWork!.recovered).toBe(settled ? 1 : 0);
      f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
      if (outcome !== "cut") await observer.sample();
      expect(f.status(id).protectedWork).toMatchObject(settled || outcome === "holds" || outcome === "controller"
        ? { state: "recovered", recovered: 1, owed: 0, givenUp: 0 }
        : { state: "needs_decision", recovered: 0, owed: outcome === "parks" ? 0 : 1, givenUp: outcome === "parks" ? 1 : 0,
          items: [{ conversationId: item.conversationId, stage: item.stage }] });
    } finally { registry.close(); }
  },
);

test("the inventory drops completed and closed lanes, including archived stage hosts", () => {
  const hosts = [stageHost(1, "done", "build", 1), stageHost(2, "closed", "fix", 2)];
  const archived = { id: "done", state: "completed", runs: [{ stageId: "build", attempts: [
    { n: 1, state: "failed", conversationId: hosts[0].conversationId }, { n: 3, state: "passed", verdict: { status: "pass" } },
  ] }] } as unknown as Pipeline;
  const closed = { id: "closed", state: "closed", runs: [{ stageId: "fix", attempts: [
    { n: 2, state: "running", conversationId: hosts[1].conversationId },
  ] }] } as Pipeline;
  const evidence = checkoutWorkEvidence({
    hosts: () => hosts, pipelines: () => [closed], pipeline: id => id === archived.id ? archived : null,
    cuts: () => [], delivered: () => false, recognitionComplete: () => true,
  });
  expect(evidence.capture()).toEqual({ identities: [] });
});

test("a running lane protects its live host once and skips superseded and settled review hosts", () => {
  const old = stageHost(1, "lane", "build", 1);
  const review = stageHost(2, "lane", "review", 2);
  const live = stageHost(3, "lane", "build", 3);
  const f = fixture([old, review, live]);
  f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build", state: "running" }, runs: [
    { stageId: "review", attempts: [{ n: 2, conversationId: review.conversationId, state: "failed", verdict: { status: "fail" } }] },
    { stageId: "build", attempts: [
      { n: 1, conversationId: old.conversationId, state: "failed" },
      { n: 3, conversationId: live.conversationId, state: "running", verdict: null },
      { n: 4, historical: true, state: "passed", verdict: { status: "pass" } },
    ] },
  ] } as Pipeline);
  f.deploy("checkout-active");
  expect(f.inventory("checkout-active").rows).toMatchObject([{ ...live, watching: false, state: "owed" }]);
});

test("a missing round uses conversation evidence and an unknown lane stays protected", () => {
  const review = stageHost(1, "lane", "review", null);
  const unknown = stageHost(2, "unknown", "build", 1);
  const f = fixture([review, unknown]);
  f.stages.push({ id: "lane", state: "running", cursor: { stageId: "review", state: "running" }, runs: [
    { stageId: "review", attempts: [{ n: 1, conversationId: review.conversationId, state: "reviewing", verdict: { status: "fail" } }] },
  ] } as Pipeline);
  expect(f.evidence.capture()).toEqual({ identities: [unknown] });
});

test("an unreadable archive retains the host and still inventories unregistered live stages", () => {
  const unknown = stageHost(1, "unknown", "build", 1);
  const lane = { id: "active", state: "running", cursor: { stageId: "build", state: "running" }, runs: [
    { stageId: "build", attempts: [{ n: 1, conversationId: host(2).conversationId, state: "running" }] },
  ] } as Pipeline;
  const evidence = checkoutWorkEvidence({
    hosts: () => [unknown], pipelines: () => [lane], pipeline: () => { throw Error("unreadable"); },
    cuts: () => [], delivered: () => false, recognitionComplete: () => true,
  });
  expect(evidence.capture()).toMatchObject({
    identities: [unknown, { hostKey: null, stage: { pipelineId: "active", stageId: "build", attempt: 1 } }],
    inventoryError: "Stage cut inventory is unreadable",
  });
});

test("the cut reads a live registry generation and retains a separate stage with no registered host", () => {
  const f = fixture([]);
  const { registry, sessionId, conversation } = structuredRestartFixture(f.root, "claude");
  try {
    const key = `claude:${sessionId}`;
    const before = registry.hostEntry(key)!;
    registry.upsert({ ...before, status: "live", structuredHost: { ...before.structuredHost!, activeTurnRef: "active-turn" } });
    f.hosts.push(...registry.deploymentHostTurns());
    f.stages.push({ id: "missing-host", state: "running", cursor: { stageId: "build", state: "running" }, runs: [
      { stageId: "build", attempts: [{ n: 1, state: "running", conversationId: "conversation_lost" }] },
    ] } as Pipeline);
    f.deploy("checkout-identities");
    const rows = f.inventory("checkout-identities").rows;
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ conversationId: conversation.id, hostKey: key,
      claimEpoch: before.claimEpoch, turnRef: "active-turn", watching: false }));
    expect(rows).toContainEqual(expect.objectContaining({ conversationId: "conversation_lost", hostKey: null,
      stage: { pipelineId: "missing-host", stageId: "build", attempt: 1 }, owner: "pipeline controller" }));
    expect(registry.hostEntry(key)?.structuredHost?.activeTurnRef).toBe("active-turn");
  } finally { registry.close(); }
});

test("several agents recover through their own delivered obligations and same-key receipts", async () => {
  const f = fixture([host(1), host(2), host(3)]);
  const id = "checkout-recovered";
  f.deploy(id);
  f.clock.now += 100;
  const first = f.record(1), second = f.record(2), third = f.record(3);
  const store = interruptionObligationStore(f.cuts);
  store.update(first.id, { state: "delivered", resolvedAt: iso(f.clock.now), resolution: "delivered" });
  store.update(second.id, { state: "submitted", operationId: "continuation-two" });
  store.update(third.id, { state: "discharged", resolution: "a newer message already resumed the conversation", resolvedAt: iso(f.clock.now) });
  await initializeRecipientInterruptionIndex(f.cuts);
  f.deliver(first.conversationId, second.id);
  const observer = f.reader();
  observer.start();
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "observing", recovered: 2, owed: 1 });
  f.deliver(second.conversationId, second.id);
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "recovered", recovered: 3, owed: 0, settledAt: iso(f.clock.now) });
  expect(f.inventory(id).rows.map(row => row.obligationId)).toEqual([first.id, second.id, third.id]);
});

test("seven pending hosts share one deadline, with every identity in the receipt", async () => {
  const f = fixture(Array.from({ length: 8 }, (_, n) => host(n)));
  const id = "checkout-census";
  f.deploy(id);
  const finishedAt = f.status(id).updatedAt;
  f.clock.now += 1;
  for (let n = 0; n < 8; n++) {
    const cut = f.record(n);
    if (!n) f.deliver(cut.conversationId, cut.id);
  }
  await initializeRecipientInterruptionIndex(f.cuts);
  let reads = 0;
  const observer = f.reader({ ...f.evidence, read(...args) { reads++; return f.evidence.read(...args); } });
  observer.start();
  await observer.sample();
  f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
  const deadlineRead = f.status(id);
  expect(deadlineRead.protectedWork?.state).toBe("needs_decision");
  await observer.sample();
  expect(f.status(id)).toMatchObject({ phase: "succeeded", updatedAt: finishedAt, terminal: true,
    protectedWork: { recovered: 1, owed: 7, givenUp: 0, settledAt: iso(f.clock.now) } });
  expect(f.status(id).protectedWork).toEqual(deadlineRead.protectedWork);
  expect(reads).toBe(8);
  expect(f.status(id).protectedWork?.items).toHaveLength(8);
  expect(compactDeployment(f.status(id)).protectedWork?.items).toEqual(viewerDeploymentSummary(f.status(id)).protectedWork?.items);
  expect(f.inventory(id).rows.map(row => row.conversationId)).toEqual(f.hosts.map(row => row.conversationId));
  expect(f.inventory(id).rows.slice(1).every(row => row.state === "owed" && row.reason === "Continuation still owed")).toBe(true);
});

test("an agent and a pending replacement remain named with reasons and recovery owners at the deadline", async () => {
  const f = fixture([host(1), host(2)]);
  const stage = { pipelineId: "lane", stageId: "build", attempt: 1 };
  const attempt = { n: 1, state: "running", conversationId: host(2).conversationId } as PipelineStageAttempt;
  const replacement = { n: 2, state: "pending", restartRecovery: { bootId: "boot", requestedAt: iso(start + 1), lastRecordAt: null, replacedAttempt: 1 } } as PipelineStageAttempt;
  const run = { stageId: "build", attempts: [attempt] };
  f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build", state: "running" }, runs: [run] } as Pipeline);
  f.deploy("checkout-owed");
  f.clock.now++;
  f.record(1);
  f.record(2, { stage, answeredBy: "its pipeline stage is already settled" });
  attempt.state = "failed";
  attempt.verdict = { status: "fail" };
  attempt.completedAt = iso(f.clock.now);
  await initializeRecipientInterruptionIndex(f.cuts);
  attempt.restartRecovery = { bootId: "boot", requestedAt: iso(f.clock.now), lastRecordAt: null, replacementAttempt: 2 };
  run.attempts.push(replacement);
  const observer = f.reader();
  observer.start();
  await observer.sample();
  f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
  await observer.sample();
  expect(f.status("checkout-owed").protectedWork).toMatchObject({ state: "needs_decision", owed: 2, items: [
    { conversationId: host(1).conversationId, owner: "structured startup", reason: "Continuation still owed" },
    { conversationId: host(2).conversationId, stage, owner: "pipeline controller", reason: "Replacement attempt 2 has no confirmed delivery" },
  ] });
  replacement.conversationId = "conversation_successor";
  replacement.launchId = "successor";
  f.deliver(replacement.conversationId, "spawn_successor");
  await observer.sample();
  expect(f.status("checkout-owed").protectedWork?.owed).toBe(2);
  f.clock.now++;
  await observer.sample();
  expect(f.status("checkout-owed").protectedWork).toMatchObject({ owed: 1, recovered: 1, settledAt: iso(start + PROTECTED_WORK_BUDGET_MS) });
});

test("a later switch cannot claim the earlier cut or donate its replacement to the first inventory", async () => {
  const f = fixture([host(1)]);
  const first = "checkout-first", next = "checkout-next";
  f.deploy(first);
  f.clock.now++;
  const firstCut = f.record(1);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.clock.now++;
  f.hosts[0] = { ...host(1), claimEpoch: 6 };
  f.deploy(next);
  f.clock.now++;
  const later = f.record(1, { claimEpoch: 6 });
  f.deliver(later.conversationId, later.id);
  const cold = f.reader();
  cold.start();
  await cold.sample();
  expect(f.status(first).protectedWork).toMatchObject({ state: "observing", owed: 1 });
  expect(f.inventory(first).rows[0].obligationId).toBe(firstCut.id);
  expect(f.status(next).protectedWork).toMatchObject({ state: "recovered", recovered: 1 });
  f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
  await cold.sample();
  expect(f.status(first).protectedWork?.state).toBe("needs_decision");
});

test("a switch admitted during an observation fences the stale result even with the same host and turn", async () => {
  const f = fixture([host(1)]);
  const first = "checkout-incumbent", next = "checkout-successor";
  f.deploy(first);
  f.clock.now++;
  await initializeRecipientInterruptionIndex(f.cuts);
  let admitNext = true;
  const reader = f.reader({ ...f.evidence, read(...args) {
    if (admitNext) {
      admitNext = false;
      f.deploy(next);
      f.clock.now++;
      const later = f.record(1);
      f.deliver(later.conversationId, later.id);
    }
    return f.evidence.read(...args);
  } });
  reader.start();
  await reader.sample();
  expect(f.inventory(first).rows[0]).toMatchObject({ state: "owed", obligationId: null });
  await reader.sample();
  expect(f.status(next).protectedWork?.state).toBe("recovered");
  expect(f.inventory(first).rows[0]).toMatchObject({ state: "owed", obligationId: null });
});

test("a confirmed replacement and a permanently refused continuation retain distinct outcomes", async () => {
  const f = fixture([host(1), host(2)]);
  const stage = { pipelineId: "lane", stageId: "build", attempt: 1 };
  const attempt = { n: 1, state: "running", conversationId: host(2).conversationId } as PipelineStageAttempt;
  const run = { stageId: "build", attempts: [attempt] };
  f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build", state: "running" }, runs: [run] } as Pipeline);
  f.deploy("checkout-mixed");
  f.clock.now++;
  const refused = f.record(1);
  interruptionObligationStore(f.cuts).update(refused.id, { state: "failed", resolution: "Provider at worker.example.invalid refused the private project notes", resolvedAt: iso(f.clock.now) });
  f.record(2, { stage, answeredBy: STAGE_CUT_RESOLUTION });
  await initializeRecipientInterruptionIndex(f.cuts);
  const link = { bootId: "boot", requestedAt: iso(f.clock.now), lastRecordAt: null };
  attempt.restartRecovery = { ...link, replacementAttempt: 2 };
  run.attempts.push({ n: 2, conversationId: "conversation_replacement", launchId: "replacement",
    restartRecovery: { ...link, replacedAttempt: 1 } } as PipelineStageAttempt);
  f.deliver("conversation_replacement", "spawn_replacement");
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status("checkout-mixed")).toMatchObject({ phase: "succeeded", protectedWork: { state: "needs_decision", recovered: 1,
    owed: 0, givenUp: 1, items: [
      { conversationId: host(1).conversationId, state: "given_up", owner: "structured startup", reason: "The interruption continuation failed" },
      { stage, state: "recovered", owner: "pipeline controller", reason: "Replacement attempt 2 received its turn" },
    ] } });
});

test("a replacement observer in a new process resumes the saved census and exhausts only the remaining time", async () => {
  const f = fixture([host(1), host(2)]);
  const id = "checkout-reboot";
  f.deploy(id);
  f.clock.now += PROTECTED_WORK_BUDGET_MS / 2;
  const recovered = f.record(1), lost = f.record(2);
  f.deliver(recovered.conversationId, recovered.id);
  interruptionObligationStore(f.cuts).update(lost.id, { state: "submitted", operationId: "queued" });
  await initializeRecipientInterruptionIndex(f.cuts);
  const observer = f.reader();
  observer.start();
  await observer.sample();
  observer.stop();
  // Recover the durable detail write even if the previous Viewer exited before
  // publishing its compact verdict.
  writeFileSync(join(f.dir, "protected-work.json"), "{corrupt");
  writeFileSync(compactFile(f.dir, id), "{corrupt");
  writeFileSync(pendingFile(f.dir, id), "{corrupt");
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { CheckoutWorkObserver } = await import("./src/lib/selfUpdate/protectedWork");
    const dir = process.argv[1], now = Number(process.argv[2]);
    const observer = new CheckoutWorkObserver(dir, {
      capture() { throw Error("unexpected second capture"); },
      read() { throw Error("unexpected late sample"); }
    }, () => now);
    observer.start(); await observer.sample(); observer.stop();
  `, f.dir, String(start + PROTECTED_WORK_BUDGET_MS)], { cwd: join(import.meta.dir, "../../.."),
    env: { ...process.env, HOME: f.root, XDG_CONFIG_HOME: f.root, LLV_STATE_DIR: dirname(f.dir), TMPDIR: f.root }, timeout: 10_000 });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(readdirSync(pendingDirectory(f.dir))).toEqual([]);
  expect(f.inventory(id)).toMatchObject({ settledAt: iso(start + PROTECTED_WORK_BUDGET_MS), rows: [
    { obligationId: recovered.id, state: "recovered" }, { obligationId: lost.id, state: "owed" },
  ] });
  expect(f.status(id).protectedWork).toMatchObject({ state: "needs_decision", recovered: 1, owed: 1 });
});

test("a failed census is a decision, and a late observation cannot certify recovery", async () => {
  const f = fixture([host(1)]);
  const unreadable = f.reader({ ...f.evidence, capture() { throw Error("unavailable"); } });
  unreadable.prepare("checkout-unreadable");
  expect(unreadable.capture("checkout-unreadable")).toMatchObject({ state: "observing", inventoryError: expect.any(String) });
  f.deploy("checkout-late");
  const late: WorkEvidence = { ...f.evidence, read() {
    f.clock.now += PROTECTED_WORK_BUDGET_MS;
    return { state: "recovered", reason: "delivered" };
  } };
  const reader = f.reader(late);
  reader.start();
  await reader.sample();
  expect(f.status("checkout-late")).toMatchObject({ phase: "succeeded", protectedWork: { state: "needs_decision", owed: 1 } });
});

test("a rollback keeps its original serving verdict and still settles its interrupted turn", async () => {
  const f = fixture([host(1)]);
  f.deploy("checkout-rollback", true);
  f.clock.now++;
  const cut = f.record(1);
  f.deliver(cut.conversationId, cut.id);
  await initializeRecipientInterruptionIndex(f.cuts);
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status("checkout-rollback")).toMatchObject({ phase: "rolled-back", terminal: true,
    error: "The candidate failed to start", protectedWork: { state: "recovered", recovered: 1 } });
});

test("a host admitted after dispatch joins the handoff even when the prepared census was empty", async () => {
  const f = fixture([]);
  const id = "checkout-late-launch";
  const { apply, launcher } = f.dispatch(id);
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "observing", owed: 0 });
  const handoff = deploymentHandoff(f.dir)!;
  const cut = f.record(3);
  handoff.onCut(cut);
  handoff.close(true);
  await initializeRecipientInterruptionIndex(f.cuts);
  apply.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId } }, true, start);
  await reader.sample();
  expect(f.status(id)).toMatchObject({ phase: "succeeded", protectedWork: { state: "observing", owed: 1 } });
  expect(f.inventory(id).rows).toMatchObject([{ conversationId: cut.conversationId, obligationId: cut.id }]);
  f.deliver(cut.conversationId, cut.id);
  await reader.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "recovered", recovered: 1 });
});

test("a deadline read during a yielded sample commits the same inventory the seat can acknowledge", async () => {
  const f = fixture(Array.from({ length: 9 }, (_, n) => host(n)));
  const id = "checkout-yield";
  f.deploy(id);
  let reads = 0;
  const observer = f.reader({ ...f.evidence, read() { reads++; return { state: "recovered", reason: "Delivered" }; } });
  observer.start();
  const sampling = observer.sample();
  expect(reads).toBe(8);
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const atDeadline = f.status(id).protectedWork;
  expect(atDeadline).toMatchObject({ state: "needs_decision", owed: 9 });
  await sampling;
  expect(f.status(id).protectedWork).toEqual(atDeadline);
  expect(f.inventory(id).rows.filter(row => row.state === "owed")).toHaveLength(9);
  expect(existsSync(pendingFile(f.dir, id))).toBe(false);
});

test("an explicitly untaken switch closes the cut before the original turns finish", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-untaken";
  const { apply, launcher } = f.dispatch(id);
  writeFileSync(launcher.requestFile + ".result.json", JSON.stringify({ requestId: apply.current!.requestId, state: "rejected" }));
  expect(apply.observe(launcher, true, start)).toBe("failed");
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status(id).protectedWork).toMatchObject({ noRestart: true, state: "recovered", owed: 0, items: [] });
  expect(f.inventory(id).rows).toEqual([]);
});

test("cold observation selects outstanding markers independently of the serving ledger and old verdict index", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-pending";
  f.deploy(id);
  writeFileSync(join(f.dir, "deployments.json"), "{unavailable");
  writeFileSync(join(f.dir, "protected-work.json"), "{unavailable");
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(JSON.parse(readFileSync(compactFile(f.dir, id), "utf8"))).toMatchObject({ state: "needs_decision", owed: 1 });
  expect(readdirSync(pendingDirectory(f.dir))).toEqual([]);
});

test.each(["completed", "other turn", "unreadable"])("Claude terminal evidence at release stays bound to the captured turn (%s)", async outcome => {
  const agent = { ...host(1), hostKey: "claude:worker" };
  const f = fixture([agent]);
  const id = "checkout-terminal";
  f.dispatch(id);
  const handoff = deploymentHandoff(f.dir)!;
  if (outcome !== "unreadable") handoff.onCompletedTurn(agent.hostKey, agent.claimEpoch!, outcome === "completed" ? agent.turnRef! : "different");
  handoff.close(true);
  await initializeRecipientInterruptionIndex(f.cuts);
  const reader = f.reader();
  reader.start();
  await reader.sample();
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  expect(f.status(id).protectedWork).toMatchObject(outcome === "completed"
    ? { state: "recovered", owed: 0, items: [] } : { state: "needs_decision", owed: 1 });
});

test("failed request publication preserves a no-restart receipt for the active turn", () => {
  const f = fixture([host(1)]);
  const id = "checkout-unpublished";
  const request = join(f.dir, "request-install.json");
  expect(() => f.dispatch(id, f.writer, () => writeFileSync(request, '{"requestId":"other"}'))).toThrow();
  expect(f.status(id)).toMatchObject({ phase: "failed", terminal: true,
    protectedWork: { state: "recovered", noRestart: true, owed: 0 } });
  expect(JSON.parse(readFileSync(request, "utf8"))).toEqual({ requestId: "other" });
});

test("slow unavailable evidence cannot spend the serving deadline", () => {
  const f = fixture([]);
  const id = "checkout-slow-census";
  const slow = f.reader({ ...f.evidence, capture() {
    f.clock.now += 11 * 60_000;
    throw new Error("unavailable");
  } });
  const { apply, launcher } = f.dispatch(id, slow);
  expect(Date.parse(apply.current!.switchedAt!)).toBe(f.clock.now);
  expect(apply.current!.switchDeadlineAt).toBe(f.clock.now + 10 * 60_000);
  expect(apply.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId } }, true, f.clock.now + 1)).toBe("done");
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  expect(f.status(id)).toMatchObject({ phase: "succeeded", protectedWork: { state: "needs_decision", inventoryError: expect.any(String) } });
});

/** A Viewer successor's reads: startup there decides the predecessor's rows. */
const successorReads = (evidence: WorkEvidence): WorkEvidence => ({ ...evidence, read: (row, cutAt, next) => evidence.read(row, cutAt, next, true) });

test.each(["withdrawn", "recognition pending"] as const)("a release cut startup withdrew as an ended turn is not interrupted (%s)", async outcome => {
  const f = fixture([host(1)]);
  const id = "checkout-withdrawn";
  const { apply, launcher } = f.dispatch(id);
  const handoff = deploymentHandoff(f.dir)!;
  const proposal = f.record(1);
  handoff.onCut(proposal);
  handoff.close(true);
  // Startup read the predecessor's turn as already ended before the cut and withdrew the proposal.
  expect(interruptionObligationStore(f.cuts).withdraw(proposal.id)).toBe(true);
  await initializeRecipientInterruptionIndex(f.cuts);
  apply.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId } }, true, start);
  const evidence = outcome === "withdrawn" ? f.evidence : checkoutWorkEvidence({
    hosts: () => [], pipelines: () => [], pipeline: () => null, delivered: () => false, recognitionComplete: () => false,
    cuts: conversation => recipientInterruptionEvidence(f.cuts, [conversation]).records,
  });
  const reader = f.reader(successorReads(evidence));
  reader.start();
  await reader.sample();
  expect(f.inventory(id).rows).toMatchObject([outcome === "withdrawn"
    ? { obligationId: proposal.id, state: "not_interrupted", reason: "Startup found the captured turn ended before the cut" }
    : { obligationId: proposal.id, state: "owed", reason: "The bound interruption record is unavailable" }]);
  expect(f.status(id).protectedWork).toMatchObject(outcome === "withdrawn"
    ? { state: "recovered", recovered: 0, owed: 0, givenUp: 0, items: [] } : { state: "observing", owed: 1 });
});

test("a Codex turn the host ledger closed as completed before release is not interrupted", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-codex-completed";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  // The Codex host's own ledger, as its host writes it: the captured turn ended completed.
  const ledgers = join(f.root, "structured-host-events");
  mkdirSync(ledgers);
  writeFileSync(join(ledgers, "host-1.jsonl"), [{ kind: "turn-started", turnId: host(1).turnRef, seq: 1 },
    { kind: "turn-ended", turnId: host(1).turnRef, status: "completed", seq: 2 }].map(event => JSON.stringify(event) + "\n").join(""));
  expect(hostTurnCompleted({ hostKey: host(1).hostKey, turnRef: "turn-other" }, ledgers)).toBe(false);
  expect(hostTurnCompleted({ hostKey: "copilot:host-1", turnRef: host(1).turnRef }, ledgers)).toBe(false);
  const ledger: string[] = [];
  const evidence = checkoutWorkEvidence({
    hosts: () => [], pipelines: () => [], pipeline: () => null, delivered: () => false, recognitionComplete: () => true,
    cuts: conversation => recipientInterruptionEvidence(f.cuts, [conversation]).records,
    completed: row => { ledger.push(`${row.hostKey}:${row.turnRef}`); return hostTurnCompleted(row, ledgers); },
  });
  const reader = f.reader(successorReads(evidence));
  reader.start();
  await reader.sample();
  expect(ledger).toEqual([`${host(1).hostKey}:${host(1).turnRef}`]);
  expect(f.inventory(id).rows).toMatchObject([{ state: "not_interrupted", reason: "The captured turn completed before release" }]);
  expect(f.status(id).protectedWork).toMatchObject({ state: "recovered", owed: 0 });
});

test.each(["fresh attempt", "verdict", "withdrawn record and restart replacement", "late"] as const)
("a stage that recovered on its own settles recovered from live pipeline state (%s)", async shape => {
  const f = fixture([]);
  const stage = { pipelineId: "lane", stageId: "build", attempt: 1 };
  const conversationId = "conversation_stage_1";
  const attempt = { n: 1, state: "running", conversationId, launchId: "first",
    effectiveRole: { engine: "codex" }, sessionId: "stage-1" } as PipelineStageAttempt;
  const run = { stageId: "build", attempts: [attempt] };
  const lane = { id: "lane", state: "running", cursor: { stageId: "build", state: "running" }, runs: [run] } as Pipeline;
  f.stages.push(lane);
  const id = `checkout-stage-${shape.split(" ")[0]}`;
  const { apply, launcher } = f.dispatch(id);
  const handoff = deploymentHandoff(f.dir)!;
  const cut = interruptionObligationStore(f.cuts).record({
    engine: "codex", conversationId, path: join(f.root, "stage-1.jsonl"), hostKey: "codex:stage-1", claimEpoch: 3,
    turnRef: "stage-turn", owner: null, seat: null, checkpoint: { lastEventAt: f.clock.now, lastEventKind: "item" },
    boundary: "release", reason: "viewer-restart", recordedAt: iso(f.clock.now), stage, answeredBy: STAGE_CUT_RESOLUTION,
  }).obligation;
  handoff.onCut(cut);
  handoff.close(true);
  if (shape === "withdrawn record and restart replacement") expect(interruptionObligationStore(f.cuts).withdraw(cut.id)).toBe(true);
  await initializeRecipientInterruptionIndex(f.cuts);
  apply.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId } }, true, start);
  const reader = f.reader(successorReads(f.evidence));
  reader.start();
  await reader.sample();
  expect(f.inventory(id).rows).toMatchObject([{ obligationId: cut.id, stage, state: "owed",
    reason: shape === "withdrawn record and restart replacement" ? "The bound interruption record is unavailable" : "Awaiting the stage controller's replacement" }]);
  f.clock.now = shape === "late" ? start + PROTECTED_WORK_BUDGET_MS : start + 60_000;
  if (shape === "verdict") {
    // The attempt finished and the lane moved on to its next stage.
    Object.assign(attempt, { state: "passed", verdict: { status: "pass" }, completedAt: iso(f.clock.now) });
    lane.cursor = { stageId: "merge", state: "running" } as Pipeline["cursor"];
  } else {
    const replacement = { n: 2, state: "running", conversationId: "conversation_stage_2", launchId: "second" } as PipelineStageAttempt;
    if (shape === "withdrawn record and restart replacement") {
      const link = { bootId: "boot", requestedAt: iso(f.clock.now), lastRecordAt: null };
      Object.assign(attempt, { state: "failed", completedAt: iso(f.clock.now), restartRecovery: { ...link, replacementAttempt: 2 } });
      replacement.restartRecovery = { ...link, replacedAttempt: 1 };
    } else Object.assign(attempt, { state: "failed", completedAt: iso(f.clock.now) });
    run.attempts.push(replacement);
    await reader.sample();
    if (shape !== "late") expect(f.inventory(id).rows[0]).toMatchObject({ state: "owed" });
    f.deliver("conversation_stage_2", "spawn_second");
  }
  await reader.sample();
  expect(f.status(id).protectedWork).toMatchObject(shape === "late" ? { state: "needs_decision", owed: 1 } : { state: "recovered", recovered: 1, owed: 0 });
  if (shape !== "late") {
    expect(f.inventory(id).rows[0]!.reason).toBe(shape === "verdict" ? "The interrupted attempt settled its verdict"
      : shape === "fresh attempt" ? "Fresh attempt 2 received its turn" : "Replacement attempt 2 received its turn");
  }
});

test("the deployment answer names all six outstanding owners and reasons", async () => {
  const f = fixture(Array.from({ length: 6 }, (_, index) => ({ ...host(index), turnRef: index < 4 ? null : host(index).turnRef })));
  const id = "checkout-six";
  f.deploy(id);
  f.record(4);
  f.record(5);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.writer.start();
  await f.writer.sample();
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const verdict = f.status(id).protectedWork!;
  expect(verdict.owed).toBe(6);
  expect(verdict.items).toMatchObject(f.hosts.map((row, i) => ({ conversationId: row.conversationId,
    owner: row.owner, state: "owed", reason: i < 4 ? "No recovery evidence for the captured turn" : "Continuation still owed" })));
  writeFileSync(compactFile(f.dir, id), JSON.stringify({ ...verdict, items: verdict.items.slice(0, 4) }));
  expect(compactDeployment(f.status(id)).protectedWork).toEqual(verdict);
});

test("twelve unbound sessions of superseded attempts leave sixteen protected identities", () => {
  const f = fixture(Array.from({ length: 28 }, (_, index) => index < 12
    ? { ...host(index), conversationId: null, turnRef: null } : host(index)));
  for (let index = 0; index < 12; index++) {
    f.stages.push({ id: `lane-${index}`, state: index % 2 ? "running" : "completed", runs: [{ stageId: "build", attempts: [
      { n: 1, sessionId: `host-${index}`, effectiveRole: { engine: "codex" }, state: "failed" },
      { n: 2, sessionId: `replacement-${index}`, effectiveRole: { engine: "codex" }, state: "running" },
    ] }] } as unknown as Pipeline);
  }
  expect(f.evidence.capture().identities.map(row => row.hostKey).sort()).toEqual(f.hosts.slice(12).map(row => row.hostKey).sort());
});

test("a late report repairs a settled receipt across an observer restart without changing serving or the deadline", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-late-report";
  const attempt = { n: 1, state: "running", conversationId: host(1).conversationId } as PipelineStageAttempt;
  f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build", state: "running" },
    runs: [{ stageId: "build", attempts: [attempt] }] } as Pipeline);
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const original = f.status(id);
  expect(original.protectedWork).toMatchObject({ state: "needs_decision", owed: 1 });
  f.clock.now += 6 * 60_000;
  attempt.report = { at: iso(f.clock.now) } as PipelineStageAttempt["report"];
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status(id)).toMatchObject({ phase: original.phase, updatedAt: original.updatedAt,
    protectedWork: { state: "recovered", owed: 0, recovered: 1, settledAt: original.protectedWork!.deadlineAt } });
  expect(f.inventory(id).rows[0].reason).toBe("The interrupted attempt reported its outcome");
});

test("after restart a new turn and agent records count while resume metadata and silent turns stay owed", async () => {
  const f = fixture(Array.from({ length: 6 }, (_, index) => ({ ...host(index), hostKey: `claude:host-${index}`,
    turnRef: index < 4 ? null : host(index).turnRef })));
  const id = "checkout-progress";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  const ledgers = join(f.root, "structured-host-events");
  mkdirSync(ledgers);
  const at = start + 80_000;
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value) + "\n");
  const path = (n: number) => join(f.root, `host-${n}.jsonl`);
  const answer = { type: "assistant", message: { content: [{ type: "tool_use", name: "read" }] }, timestamp: iso(at) };
  write(path(0), answer);
  write(path(1), { ...answer, message: { content: "Done" } });
  const ledger = new FileRuntimeEventStore(ledgers);
  const project = createEngineHostLedgerProjection();
  ledger.append("host-2", project({ kind: "turn-started", turnId: "fresh", seq: 1, accountingAt: iso(at) }));
  write(path(3), { type: "system", subtype: "turn_duration", timestamp: iso(at) });
  write(path(4), { ...answer, timestamp: iso(start + 1) });
  write(join(ledgers, "host-5.jsonl"), { kind: "turn-started", turnId: "turn-5", seq: 1, accountingAt: iso(at) });
  const observer = f.reader({ ...f.evidence, progress: (row, from, until) =>
    nativeWorkProgress(row, from, until, path(Number(row.hostKey!.split("-").at(-1))), ledgers) });
  const handoff = join(f.dir, "protected-work", "handoffs", `deployment-${id}`);
  write(join(handoff, "successor"), { generation: "next", startedAt: start + 60_000 });
  f.clock.now = at;
  observer.start();
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ recovered: 2, owed: 4 });
  const echo = (seq: number, operationId: string) => ledger.append("host-2", project({
    kind: "item", turnId: "fresh", seq, phase: "completed", accountingAt: iso(at), item: { type: "user" },
    deliveryEcho: { operationId, at: iso(at), attachedAt: iso(at) },
  }));
  echo(2, "another");
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ recovered: 2, owed: 4 });
  echo(3, "fresh");
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ recovered: 3, owed: 3 });
  expect(f.inventory(id).rows.slice(0, 3).map(row => row.reason)).toEqual([
    "The agent wrote new work after restart", "The agent wrote new work after restart", "A new turn started after restart",
  ]);
  f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
  expect(f.status(id).protectedWork?.state).toBe("needs_decision");
  f.clock.now += 6 * 60_000;
  write(path(3), { ...answer, timestamp: iso(f.clock.now) });
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ recovered: 4, owed: 2, settledAt: iso(start + PROTECTED_WORK_BUDGET_MS) });
});

test.each(["early", "late"] as const)("a failed Claude continuation stays named until independent recovery (%s)", async timing => {
  const agent = { ...host(1), hostKey: "claude:worker" };
  const f = fixture([agent]);
  const id = "checkout-no-echo";
  f.deploy(id);
  const path = join(f.root, "transcript.jsonl");
  const store = interruptionObligationStore(f.cuts);
  const cut = store.record({
    engine: "claude", conversationId: "conversation_worker_1", path, hostKey: agent.hostKey,
    claimEpoch: agent.claimEpoch, turnRef: agent.turnRef, owner: null, seat: null,
    checkpoint: { lastEventAt: start, lastEventKind: "item" }, boundary: "release",
    reason: "viewer-restart", recordedAt: iso(start),
  }).obligation;
  store.update(cut.id, { state: "submitted", operationId: "retry" });
  await initializeRecipientInterruptionIndex(f.cuts);
  writeFileSync(join(f.dir, "protected-work", "handoffs", `deployment-${id}`, "successor"),
    JSON.stringify({ generation: "next", startedAt: start }));
  f.clock.now++;
  new FileRuntimeEventStore(f.root).append("worker", createEngineHostLedgerProjection()({
    kind: "turn-started", turnId: "retry", seq: 1, accountingAt: iso(f.clock.now),
  }));
  const observer = f.reader({ ...f.evidence, progress: (row, from, until) => nativeWorkProgress(row, from, until, path, f.root) });
  observer.start();
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ owed: 1, recovered: 0 });
  if (timing === "late") {
    f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
    await observer.sample();
    expect(f.status(id).protectedWork?.owed).toBe(1);
    f.clock.now += PROTECTED_WORK_BUDGET_MS;
  } else f.clock.now += 10_000;
  store.update(cut.id, { state: "failed", resolvedAt: iso(f.clock.now), resolution: "timeout" });
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "needs_decision", recovered: 0, givenUp: 1,
    items: [{ conversationId: agent.conversationId, owner: agent.owner, reason: "The interruption continuation failed" }] });
  observer.stop();
  const settled = f.status(id).protectedWork!;
  f.clock.now = start + 17 * 60_000;
  const reader = f.reader({ ...f.evidence, progress: (row, from, until) => nativeWorkProgress(row, from, until, path, f.root) });
  reader.start();
  await reader.sample();
  expect(f.status(id).protectedWork).toEqual(settled);
  writeFileSync(path, JSON.stringify({ type: "assistant", sessionId: "worker", timestamp: iso(f.clock.now),
    message: { content: "Finished" } }) + "\n");
  await reader.sample();
  expect(f.status(id)).toMatchObject({ phase: "succeeded", protectedWork: { recovered: 1, givenUp: 0,
    settledAt: settled.settledAt, deadlineAt: settled.deadlineAt, items: [{ reason: "The agent wrote new work after restart" }] } });
});

test("delivery proof follows a dated destination receipt for the exact generation, key and launch", () => {
  const f = fixture([]);
  const { registry, sessionId, conversation } = structuredRestartFixture(f.root, "codex");
  try {
    const key = "spawn_worker";
    const bounds = { from: start, until: start + 10, session: sessionId, launchId: "worker" };
    const receipt = registry.holdDelivery(conversation.id, "continue", key, "text", [], null, { operationId: "spawn_message_worker" });
    registry.beginDeliveryAttempt(receipt.id, sessionId);
    expect(protectedDelivery(registry, conversation.id, key, bounds)).toBe(false);
    registry.recordDeliveryOutcome(receipt.id, "delivered");
    expect(protectedDelivery(registry, conversation.id, key, bounds)).toBe(true);
    for (const change of [{ from: start + 1 }, { until: start }, { session: "prior" }, { launchId: "different" }]) {
      expect(protectedDelivery(registry, conversation.id, key, { ...bounds, ...change })).toBe(false);
    }
    expect(protectedDelivery(registry, conversation.id, "another-key", bounds)).toBe(false);
  } finally { registry.close(); }
});

test("orphaned attempts require matching session and engine, with no current use or unknown archive", () => {
  const hosts = Array.from({ length: 4 }, (_, n) => ({ ...host(n), conversationId: null, turnRef: null }));
  const lane = (id: string, engine: string, sessionId: string, state: string) => ({
    id, state, runs: [{ stageId: "build", attempts: [{ n: 1, sessionId, effectiveRole: { engine }, state: "running" }] }],
  }) as unknown as Pipeline;
  const evidence = (unavailable: boolean) => checkoutWorkEvidence({
    hosts: () => hosts, pipelines: () => [lane("current", "codex", "host-2", "running")], pipeline: () => null,
    cuts: () => [], delivered: () => false, recognitionComplete: () => true,
    archived: sessions => {
      if (unavailable) throw Error("unavailable");
      expect(sessions).toContain("host-0");
      return [lane("closed", "codex", "host-0", "closed"), lane("other", "claude", "host-1", "completed"),
        lane("reused", "codex", "host-2", "completed")];
    },
  });
  expect(evidence(false).capture()).toEqual({ identities: hosts.slice(1) });
  expect(evidence(true).capture()).toEqual({ identities: hosts, inventoryError: "Stage cut inventory is unreadable" });
});

test("a later switch fences a late native read before it can rewrite the earlier receipt", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-fence";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  writeFileSync(join(f.dir, "protected-work", "handoffs", `deployment-${id}`, "successor"),
    JSON.stringify({ generation: "next", startedAt: start }));
  f.clock.now += PROTECTED_WORK_BUDGET_MS + 1;
  expect(f.status(id).protectedWork?.owed).toBe(1);
  let reads = 0;
  const reader = f.reader({ ...f.evidence, progress: async () => {
    reads++;
    f.deploy("checkout-fence-next");
    return { state: "recovered", reason: "A new turn started after restart" };
  } });
  reader.start();
  await reader.sample();
  expect(reads).toBe(1);
  expect(f.status(id).protectedWork?.owed).toBe(1);
});

test("Codex resume replay, tool output, stale records and a torn tail cannot prove recovery", async () => {
  const f = fixture([]);
  const file = join(f.root, "work.jsonl");
  const row = { ...host(1), obligationId: null, state: "owed" as const, reason: "pending" };
  const progress = () => nativeWorkProgress(row, start, start + 10, file, f.root);
  const event = (type: string, ms = start) => JSON.stringify({ type: "response_item", timestamp: iso(ms), payload: { type } });
  writeFileSync(file, [event("thread_settings_applied"), event("function_call_output"),
    event("reasoning", start - 1), event("function_call", start + 10)].join("\n") + "\n");
  expect(await progress()).toBeUndefined();
  writeFileSync(file, event("reasoning") + "\n{");
  expect(await progress()).toBeUndefined();
  writeFileSync(file, event("function_call") + "\n");
  expect(await progress()).toMatchObject({ state: "recovered" });
});

test.each(["host", "stage", "unrelated", "silent"] as const)
("a cold successor checks a late reply against the captured registry generation (%s)", shape => {
  const f = fixture([]);
  const { registry, sessionId, artifactPath, conversation } = structuredRestartFixture(f.root, "claude");
  registry.close();
  if (shape === "host") f.hosts.push({ ...host(1), conversationId: conversation.id, hostKey: `claude:${sessionId}`, turnRef: null });
  else {
    const attempt = { n: 1, state: "running", effectiveRole: { engine: "claude" }, conversationId: conversation.id,
      sessionId: shape === "unrelated" ? "another" : sessionId, agentPath: artifactPath } as PipelineStageAttempt;
    f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build", state: "running" },
      runs: [{ stageId: "build", attempts: [attempt] }] } as Pipeline);
  }
  const id = "checkout-cold-reply";
  f.deploy(id);
  const run = (now: number) => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      const { CheckoutWorkObserver, deploymentHandoff } = await import("./src/lib/selfUpdate/protectedWork");
      const { checkoutWorkEvidence } = await import("./src/lib/selfUpdate/protectedWorkEvidence");
      const { AgentRegistry, setAgentRegistryForTests } = await import("./src/lib/agent/registry");
      const dir = process.argv[1], now = Number(process.argv[2]);
      const registry = new AgentRegistry(process.env.LLV_STATE_DIR + "/agent-registry.json");
      setAgentRegistryForTests(registry);
      Date.now = () => now;
      deploymentHandoff(dir, "successor")?.close(true);
      const observer = new CheckoutWorkObserver(dir, {
        capture: () => ({ identities: [] }), read: () => ({}), progress: checkoutWorkEvidence().progress,
      }, () => now);
      observer.start(); await observer.sample(); observer.stop();
      registry.close();
    `, f.dir, String(now)], { cwd: join(import.meta.dir, "../../.."),
      env: { ...process.env, HOME: f.root, XDG_CONFIG_HOME: f.root, LLV_STATE_DIR: f.root, TMPDIR: f.root }, timeout: 10_000 });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
  };
  run(start + 100);
  f.clock.now = start + PROTECTED_WORK_BUDGET_MS;
  expect(f.status(id).protectedWork?.owed).toBe(1);
  if (shape !== "silent") writeFileSync(artifactPath, JSON.stringify({ type: "assistant", sessionId, timestamp: iso(f.clock.now + 1),
    message: { content: "Finished" } }) + "\n");
  run(start + 17 * 60_000);
  expect(f.status(id).protectedWork).toMatchObject(shape === "silent" || shape === "unrelated"
    ? { state: "needs_decision", owed: 1 } : { state: "recovered", recovered: 1, owed: 0 });
});

test.each(["paused exit", "runtime switch", "provider", "agent"] as const)
("parked stage evidence distinguishes a controller decision from an agent verdict (%s)", async shape => {
  const f = fixture([]);
  const attempt = { n: 1, state: "running", conversationId: host(1).conversationId } as PipelineStageAttempt;
  const lane = { id: "lane", state: "running", cursor: { stageId: "build", state: "running" },
    runs: [{ stageId: "build", attempts: [attempt] }] } as Pipeline;
  f.stages.push(lane);
  const id = "checkout-park";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.clock.now += 1000;
  lane.state = "needs_decision";
  Object.assign(attempt, { state: "needs_decision", completedAt: iso(f.clock.now), error: "interrupted",
    verdict: shape === "provider" ? null : { status: "needs_decision", findings: [] } });
  if (shape === "paused exit") attempt.pausedHostExit = "host exited";
  if (shape === "runtime switch") Object.assign(attempt, { runtimeSwitches: [{ phase: "failed", outcome: attempt.error }] });
  f.writer.start();
  await f.writer.sample();
  f.writer.stop();
  const original = f.status(id);
  if (shape === "agent") {
    expect(original.protectedWork).toMatchObject({ state: "recovered", recovered: 1 });
    return;
  }
  expect(original.protectedWork).toMatchObject({ state: "needs_decision", owed: 0, givenUp: 1, recovered: 0,
    items: [{ conversationId: attempt.conversationId, owner: "pipeline controller", reason: "The stage controller requires an operator decision" }] });
  f.clock.now = start + 17 * 60_000;
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status(id).protectedWork).toEqual(original.protectedWork);
  attempt.report = { at: iso(f.clock.now), verdict: { status: "pass" } } as PipelineStageAttempt["report"];
  await reader.sample();
  expect(f.status(id)).toMatchObject({ phase: "succeeded", updatedAt: original.updatedAt,
    protectedWork: { state: "recovered", recovered: 1, owed: 0, givenUp: 0, deadlineAt: original.protectedWork!.deadlineAt,
      settledAt: iso(start + 1000), items: [{ reason: "The interrupted attempt reported its outcome" }] } });
});

test.each(["pending", "settled"] as const)("a refused switch preserves the preceding %s observation window", async phase => {
  const f = fixture([host(1)]);
  const id = "checkout-original";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.clock.now += phase === "settled" ? PROTECTED_WORK_BUDGET_MS + 1 : 1000;
  expect(f.status(id).protectedWork?.owed).toBe(1);
  const request = join(f.dir, "request-install.json");
  expect(() => f.dispatch("checkout-collision", f.writer, () => writeFileSync(request, "{}"))).toThrow();
  expect(f.status("checkout-collision").protectedWork?.noRestart).toBe(true);
  f.clock.now++;
  const cut = f.record(1);
  f.deliver(cut.conversationId, cut.id);
  const reader = f.reader();
  reader.start();
  await reader.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "recovered", owed: 0, recovered: 1 });
});

test.each(["work", "result only", "torn", "late work", "long work", "long result", "long torn"] as const)("bounded transcript reads revisit work behind large results (%s)", async shape => {
  const f = fixture([{ ...host(1), hostKey: "claude:worker" }]);
  const id = "checkout-large";
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  writeFileSync(join(f.dir, "protected-work", "handoffs", `deployment-${id}`, "successor"),
    JSON.stringify({ generation: "next", startedAt: start }));
  f.clock.now += shape === "late work" ? 11 * 60_000 : 1000;
  const file = join(f.root, "worker-transcript.jsonl");
  const work = { type: "assistant", timestamp: iso(f.clock.now), message: { content: [{ type: "tool_use", name: "Read" }] } };
  const result = (length: number) => JSON.stringify({ type: "user", timestamp: iso(f.clock.now),
    message: { content: [{ type: "tool_result", content: "x".repeat(length) }] } }) + "\n";
  const large = JSON.stringify({ ...work, message: { content: [{ type: "tool_use", name: "Write",
    input: { content: "y".repeat(180000) } }] } }) + "\n";
  writeFileSync(file, shape.startsWith("long")
    ? result(75000) + (shape === "long result" ? result(180000) : large) + result(110000) + (shape === "long torn" ? "{" : "")
    : (shape === "result only" ? "" : JSON.stringify(work) + "\n") + result(140000).repeat(4) + (shape === "torn" ? "{" : ""));
  const evidence = { ...f.evidence, progress: (row, from, until) => nativeWorkProgress(row, from, until, file, f.root) } satisfies WorkEvidence;
  for (let i = 0; i < 7; i++) {
    const reader = f.reader(evidence);
    reader.start();
    await reader.sample();
    reader.stop();
    f.clock.now += 60_000;
  }
  expect(f.status(id).protectedWork).toMatchObject(shape.endsWith("work") ? { recovered: 1, owed: 0 } : { recovered: 0, owed: 1 });
});

test("shared deployment records stay bounded while named and compact replies include every agent", () => {
  const f = fixture(Array.from({ length: 84 }, (_, i) => host(i)));
  const id = "checkout-many";
  f.deploy(id);
  const read = (file: string) => JSON.parse(readFileSync(join(f.dir, file), "utf8"));
  expect(read("apply.json").protectedWork.items.length).toBeLessThanOrEqual(4);
  expect(read("deployments.json")[0].protectedWork.items.length).toBeLessThanOrEqual(4);
  for (const delay of [0, PROTECTED_WORK_BUDGET_MS]) {
    f.clock.now = start + delay;
    setSystemTime(new Date(f.clock.now));
    const named = checkoutDeploymentByIdempotencyKey(f.dir, id)!;
    expect(named.protectedWork?.items.map(row => row.hostKey).sort()).toEqual(f.hosts.map(row => row.hostKey).sort());
    expect(compactDeployment(named).protectedWork).toEqual(named.protectedWork);
    expect(viewerDeploymentSummary(named).protectedWork).toEqual(named.protectedWork);
  }
});

test("Codex compaction and a bare start stay owed until a dated user turn arrives", async () => {
  const f = fixture([host(1)]);
  const id = "checkout-compaction";
  f.deploy(id);
  f.record(1);
  await initializeRecipientInterruptionIndex(f.cuts);
  writeFileSync(join(f.dir, "protected-work", "handoffs", `deployment-${id}`, "successor"),
    JSON.stringify({ generation: "next", startedAt: start }));
  const ledger = new FileRuntimeEventStore(f.root);
  const project = createEngineHostLedgerProjection();
  const observer = f.reader({ ...f.evidence, progress: (row, from, until) =>
    nativeWorkProgress(row, from, until, join(f.root, "transcript.jsonl"), f.root) });
  observer.start();
  const accountingAt = iso(++f.clock.now);
  ledger.append("host-1", project({ kind: "turn-started", turnId: "compact", seq: 1, accountingAt }));
  await observer.sample();
  expect(f.status(id).protectedWork?.owed).toBe(1);
  ledger.append("host-1", project({ kind: "item", turnId: "compact", seq: 2, accountingAt, phase: "started",
    item: { type: "contextCompaction", id: "control" } }));
  ledger.append("host-1", project({ kind: "turn-ended", turnId: "compact", seq: 3, accountingAt, status: "error" }));
  const item = { type: "userMessage", id: "input", content: [] };
  ledger.append("host-1", project({ kind: "item", turnId: "other", seq: 4, accountingAt, phase: "completed", item }));
  await observer.sample();
  expect(f.status(id).protectedWork?.owed).toBe(1);
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ state: "needs_decision", owed: 1 });
  ledger.append("host-1", project({ kind: "turn-started", turnId: "task", seq: 5, accountingAt: iso(f.clock.now) }));
  ledger.append("host-1", project({ kind: "item", turnId: "task", seq: 6, accountingAt: iso(f.clock.now), phase: "completed", item }));
  await observer.sample();
  expect(f.status(id).protectedWork).toMatchObject({ recovered: 1, items: [{ reason: "A new turn started after restart" }] });
});

test("a broken switch pointer loses neither census and only the newest receives late evidence", async () => {
  const f = fixture([host(1), host(2)]);
  mkdirSync(join(f.dir, "protected-work"));
  writeFileSync(join(f.dir, "protected-work", "latest-switch.json"), "{");
  for (const id of ["first", "second"]) {
    f.deploy(id);
    expect(f.status(id).protectedWork).toMatchObject({ state: "observing", owed: 2,
      items: f.hosts.map(row => ({ hostKey: row.hostKey })) });
    f.clock.now += PROTECTED_WORK_BUDGET_MS + 1;
    expect(f.status(id).protectedWork?.settledAt).toBe(iso(f.clock.now - 1));
  }
  const cut = f.record(1);
  f.deliver(cut.conversationId, cut.id);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.writer.start();
  await f.writer.sample();
  expect(f.status("first").protectedWork).toMatchObject({ recovered: 0, owed: 2 });
  expect(f.status("second").protectedWork).toMatchObject({ recovered: 1, owed: 1 });
});

test.each(["warm", "cold"] as const)("a missing preview array cannot hold serving admission (%s)", mode => {
  const f = fixture([host(1)]);
  const id = "checkout-preview";
  const { apply, launcher } = f.dispatch(id);
  const path = join(f.dir, "deployments.json");
  const rows = JSON.parse(readFileSync(path, "utf8"));
  delete rows[0].protectedWork.items;
  writeFileSync(path, JSON.stringify(rows));
  const controller = mode === "warm" ? apply : new ApplyController(f.dir);
  expect(controller.observe({ ...launcher, launcher: { ...launcher.launcher, requestId: apply.current!.requestId } },
    true, start + 500)).toBe("done");
  expect(existsSync(launcher.requestFile)).toBe(false);
  expect(new ApplyController(f.dir).current?.state).toBe("done");
  expect(f.status(id)).toMatchObject({ phase: "succeeded", terminal: true,
    protectedWork: { owed: 1, items: [{ hostKey: host(1).hostKey }] } });
});

test.each(["before settlement", "detail", "receipt", "both", "legacy preview"] as const)("replies survive losing inventory sources (%s)", missing => {
  const f = fixture(Array.from({ length: 6 }, (_, index) => host(index)));
  const id = "checkout-lost";
  f.deploy(id);
  if (missing !== "before settlement") f.clock.now += PROTECTED_WORK_BUDGET_MS;
  setSystemTime(new Date(f.clock.now));
  const original = f.status(id).protectedWork!;
  expect(original.items).toHaveLength(6);
  if (missing !== "receipt") rmSync(join(f.root, original.inventory));
  if (missing === "both" || missing === "receipt") rmSync(compactFile(f.dir, id));
  if (missing === "legacy preview") {
    writeFileSync(compactFile(f.dir, id), JSON.stringify({ ...original, items: original.items.slice(0, 4) }));
  }
  const status = checkoutDeploymentByIdempotencyKey(f.dir, id)!;
  for (const work of [status.protectedWork, compactDeployment(status).protectedWork, viewerDeploymentSummary(status).protectedWork]) {
    if (missing === "both" || missing === "legacy preview") {
      expect(work?.state).toBe("needs_decision");
      expect(work?.owed).toBe(6);
      expect(work?.items).toEqual(original.items.slice(0, 4));
      expect(work?.inventoryError).toBe(missing === "both"
        ? "The durable cut inventory is unreadable" : "The deployment work list is incomplete");
    } else expect(work).toEqual(original);
  }
});

test.each(["report", "delivery", "historical", "other activation", "next switch"] as const)
("a retry after a failed restart replacement stays bound to its activation (%s)", async shape => {
  const f = fixture([]);
  const id = "checkout-chain";
  const activatedBy = { stageId: "plan", attempt: 1, edge: "pass" as const };
  const attempt = { n: 1, state: "running", conversationId: host(1).conversationId, activatedBy } as PipelineStageAttempt;
  const attempts = [attempt];
  const lane = { id: "lane", state: "running", cursor: { stageId: "build", state: "running" },
    runs: [{ stageId: "build", attempts }] } as Pipeline;
  f.stages.push(lane);
  f.deploy(id);
  await initializeRecipientInterruptionIndex(f.cuts);
  const recovery = { bootId: "boot", requestedAt: iso(++f.clock.now), lastRecordAt: null };
  Object.assign(attempt, { state: "failed", restartRecovery: { ...recovery, replacementAttempt: 2 } });
  attempts.push({ n: 2, state: "failed", activatedBy, restartRecovery: { ...recovery, replacedAttempt: 1 } } as PipelineStageAttempt);
  f.writer.start();
  await f.writer.sample();
  expect(f.status(id).protectedWork?.givenUp).toBe(1);
  f.clock.now = start + 17 * 60_000;
  if (shape === "next switch") f.deploy("checkout-new");
  attempts.push({ n: 3, state: "passed", historical: shape === "historical", launchId: "retry",
    conversationId: "conversation_retry", activatedBy: { ...activatedBy, attempt: shape === "other activation" ? 2 : 1 },
    report: shape === "delivery" ? null : { at: iso(f.clock.now), verdict: { status: "pass" } } } as PipelineStageAttempt);
  if (shape === "delivery") f.deliver("conversation_retry", "spawn_retry");
  lane.state = "completed";
  await f.writer.sample();
  expect(f.status(id).protectedWork).toMatchObject(shape === "delivery" || shape === "report"
    ? { recovered: 1, givenUp: 0, items: [{ reason: expect.stringContaining("attempt 3") }] }
    : { recovered: 0, givenUp: 1 });
});

test("refusing a switch after losing its predecessor pointer cannot reopen an older receipt", async () => {
  const f = fixture([host(1)]);
  f.deploy("older");
  f.clock.now += PROTECTED_WORK_BUDGET_MS + 1;
  expect(f.status("older").protectedWork?.owed).toBe(1);
  const marker = join(f.dir, "protected-work", "latest-switch.json");
  writeFileSync(marker, JSON.stringify({ id: "older", cutAt: null }));
  const request = join(f.dir, "request-install.json");
  expect(() => f.dispatch("refused", f.writer, () => writeFileSync(request, "{}"))).toThrow();
  expect(f.status("refused").protectedWork?.noRestart).toBe(true);
  expect(existsSync(marker)).toBe(false);
  const cut = f.record(1);
  f.deliver(cut.conversationId, cut.id);
  await initializeRecipientInterruptionIndex(f.cuts);
  f.writer.start();
  await f.writer.sample();
  expect(f.status("older").protectedWork?.owed).toBe(1);
});

test("replacing or refusing a prepared census removes both private copies", () => {
  const f = fixture(Array.from({ length: 6 }, (_, index) => host(index)));
  f.writer.prepare("unused");
  f.writer.prepare("refused");
  f.writer.capture("refused", "no-restart");
  expect(readdirSync(join(f.dir, "protected-work")).filter(name => name.startsWith(".prepare-"))).toEqual([]);
});

const { closeDeploymentWork } = deploymentActions;
const exited = () => ({ ...captureProcessIdentity(process.pid), startIdentity: process.platform === "darwin"
  ? `${process.pid}:1:000000` : `${process.pid}:1` });
const writer = { kind: "seat" as const, conversationId: "conversation_seat" };

test.each(["sample", "deadline", "late"] as const)("a dead unbound host closes with historical ownership at %s", async path => {
  const f = fixture([]);
  const { registry, sessionId, conversation } = structuredRestartFixture(f.root, "claude");
  const id = "checkout-orphan";
  try {
    const next = registry.ensureConversation("claude", join(f.root, "cccccccc-cccc-0ccc-0ccc-cccccccccccc.jsonl"), null);
    registry.recordSupersedence(conversation.id, next.id);
    const entry = registry.hostEntry(`claude:${sessionId}`)!;
    registry.upsert({ ...entry, status: "idle", structuredHost: { ...entry.structuredHost!, process: exited() } });
    f.hosts.push(...registry.deploymentHostTurns());
    f.deploy(id);
    expect(f.inventory(id).rows).toMatchObject([{ conversationId: null }]);
    if (path === "late") {
      // A receipt written by a predecessor which did not recognize dead hosts.
      const report = f.inventory(id);
      report.settledAt = report.deadlineAt;
      report.discoveryOpen = false;
      saveObservation(f.dir, id, report);
      f.clock.now = Date.parse(report.deadlineAt) + 1;
      expect(f.status(id).protectedWork?.owed).toBe(1);
    }
    if (path === "deadline") f.clock.now += PROTECTED_WORK_BUDGET_MS;
    else {
      f.writer.start();
      await f.writer.sample();
    }
    expect(f.status(id)).toMatchObject({ phase: "succeeded", protectedWork: { state: "closed", closed: 1, recovered: 0,
      owed: 0, givenUp: 0, items: [{ state: "closed", reason: "The captured host process exited without a conversation binding" }] } });
    expect(f.inventory(id).rows[0].historicalConversationId).toBe(conversation.id);
    expect(f.inventory(id).rows[0].reason).toBe(f.status(id).protectedWork!.items[0].reason);
    expect(existsSync(pendingFile(f.dir, id))).toBe(false);
  } finally { registry.close(); }
});

test("automatic and manual closure both refuse live, uncertain and malformed host identities", async () => {
  const live = captureProcessIdentity(process.pid);
  const absent = { ...live, pid: 0x7fffffff, startIdentity: null };
  const hosts = [live, { ...live, bootEpoch: "unrecognized" }, { ...absent, bootEpoch: null },
    ...(process.platform === "linux" ? [{ ...absent, bootEpoch: live.bootEpoch?.replace(/:pidns:.+$/, ":pidns:pid:[1]") }] : []),
    { ...live, startIdentity: "unrecognized" }, { ...live, startIdentity: null }, null, { ...live, pid: 0 }, { ...live, startIdentity: "" }]
    .map((process, i) => ({ ...host(i), process, conversationId: null }));
  const f = fixture(hosts);
  const id = "checkout-live";
  f.deploy(id);
  f.writer.start();
  await f.writer.sample();
  f.clock.now += PROTECTED_WORK_BUDGET_MS;
  const before = f.status(id).protectedWork!;
  expect(before.owed).toBe(hosts.length);
  for (const [i, item] of before.items.entries()) {
    expect(closeDeploymentWork(f.dir, { deploymentId: id, rowId: item.rowId!, writer, clientRequestId: `live-${i}`, reason: "Reviewed" }))
      .toEqual({ error: "The recorded process may still be alive" });
  }
  expect(f.status(id).protectedWork).toEqual(before);
});

test("a reasoned closure fences late evidence, survives reload and leaves independent errors open", async () => {
  const f = fixture([{ ...host(1), process: exited() }]);
  const id = "checkout-close";
  f.dispatch(id);
  const request = { deploymentId: id, rowId: f.status(id).protectedWork!.items[0].rowId!, writer,
    clientRequestId: "review", reason: "Replaced manually" };
  expect(closeDeploymentWork(f.dir, request)).toHaveProperty("error");
  const status = f.status(id);
  saveCheckoutDeployment(f.dir, { ...status, terminal: true, phase: "succeeded" });
  expect(closeDeploymentWork(f.dir, request)).toHaveProperty("error");
  mkdirSync(handoffDirectory(f.dir, id), { recursive: true });
  writeFileSync(join(handoffDirectory(f.dir, id), "successor"), JSON.stringify({ generation: "next", startedAt: start }));
  f.clock.now += PROTECTED_WORK_BUDGET_MS + 1;
  const before = f.status(id).protectedWork!;
  expect(before).toMatchObject({ state: "needs_decision", owed: 1, inventoryError: expect.any(String) });
  request.rowId = before.items[0].rowId!;
  expect(closeDeploymentWork(f.dir, { ...request, reason: "  " })).toHaveProperty("error");
  expect(closeDeploymentWork(f.dir, { ...request, rowId: "work_" + "0".repeat(32) })).toHaveProperty("error");
  await initializeRecipientInterruptionIndex(f.cuts);
  let result: ReturnType<typeof closeDeploymentWork> | undefined;
  const observer = f.reader({ ...f.evidence, progress: async () => {
    result = closeDeploymentWork(f.dir, request);
    return { state: "recovered", reason: "The agent wrote new work after restart" };
  } });
  observer.start();
  await observer.sample();
  observer.stop();
  if (!result) throw new Error("The late evidence read never ran");
  expect(result).toMatchObject({ state: "closed", reason: request.reason });
  expect(closeDeploymentWork(f.dir, request)).toEqual(result);
  expect(closeDeploymentWork(f.dir, { ...request, reason: "Override" })).toHaveProperty("error");
  expect(closeDeploymentWork(f.dir, { ...request, clientRequestId: "again" })).toHaveProperty("error");
  const reloaded = f.reader();
  reloaded.start();
  await reloaded.sample();
  const after = f.status(id).protectedWork!;
  expect(after).toMatchObject({ state: "needs_decision", inventoryError: before.inventoryError, settledAt: before.settledAt,
    closed: 1, owed: 0, recovered: 0, items: [{ state: "closed", reason: request.reason }] });
  expect(f.inventory(id).rows[0].closure).toMatchObject({ writer, previous: { state: "owed", reason: before.items[0].reason } });
  rmSync(compactFile(f.dir, id));
  expect(f.status(id).protectedWork).toEqual(after);
});

test.each(["live", "unknown", "missing", "exited", "historical"] as const)(
  "a stage without a binding checks the captured engine before closing (%s)", scenario => {
    const id = "checkout-stage";
    const conversationId = "conversation_stage";
    const f = fixture(scenario === "missing" ? [] : [{ ...host(1), conversationId: null, process: scenario === "unknown" ? null
      : scenario === "exited" ? exited() : captureProcessIdentity(process.pid),
      historicalConversationId: scenario === "historical" ? conversationId : undefined }]);
    f.stages.push({ id: "lane", state: "running", cursor: { stageId: "build" },
      runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", conversationId,
        effectiveRole: { engine: "codex" }, sessionId: scenario === "historical" ? null : "host-1" }] }] } as Pipeline);
    f.deploy(id);
    f.clock.now += PROTECTED_WORK_BUDGET_MS;
    const stage = f.status(id).protectedWork!.items.find(row => row.stage)!;
    const result = closeDeploymentWork(f.dir, { deploymentId: id, rowId: stage.rowId!, writer,
      clientRequestId: "close-stage", reason: "Reviewed" });
    expect(result).toMatchObject(scenario === "exited" ? { state: "closed" } : { error: "The recorded process may still be alive" });
    expect(f.inventory(id).rows.find(row => row.stage)?.state).toBe(scenario === "exited" ? "closed" : "owed");
  });
