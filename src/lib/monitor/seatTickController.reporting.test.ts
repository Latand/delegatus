import { spyOn } from "bun:test";
import { OPEN_LANE, OVERDUE } from "./seatTickController.fixture";
import { claudeSignIn } from "@/lib/accounts/claudeSignIn.fixture";
import { describe, expect, test, fs, path, spawn, SANDBOX, RESTORE, SESSIONS, reconcileSeatTick, runSeatTickCheck, startSeatTick, DEFAULT_SEAT_TICK_POLICY, defaultSeatTickSettings, readSeatTickState, writeSeatTickState, FileRuntimeEventStore, statePath, AgentRegistry, setAgentRegistryForTests, emptyLaunchProfile, PROJECT, NOW, MINUTE, pipelineRecord, harness, outstandingWake, childFixture, childRig, ago, agendaOf, idleWakeRig, finishIdleWorker, SEAT_TICK_COMMAND } from "./seatTickController.fixture";
import type { AgentLivenessRecord } from "./seatTickController.fixture";


function unexpectedChildErrors(buffers: Buffer[]): string[] {
  return Buffer.concat(buffers).toString().split("\n").filter(line => line && !line.startsWith("[blocking-wait] "));
}

// Real context reader, registry, seat command, board and bridge. The controller
// owns a fake clock; process launch is the only rotation effect replaced.
describe("seat auto-rotation through production seams", () => {
  const AT = "2026-10-09T03:00:00.000Z";
  const TS = Date.parse(AT);
  async function fixture(run: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>, tokens: number | null = 720_000, enabled = true, history = false) {
    const previous = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME, LLV_VIEWER_CONTROL_URL: process.env.LLV_VIEWER_CONTROL_URL };
    const dir = fs.mkdtempSync(path.join(SANDBOX, "auto-case-"));
    process.env.LLV_STATE_DIR = path.join(dir, "state");
    process.env.LLV_CLAUDE_HOME = path.join(dir, "legacy-claude");
    process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
    try { await run(await makeFixture(dir, tokens, enabled, history)); }
    finally {
      setAgentRegistryForTests(null);
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  }
  async function makeFixture(dir: string, tokens: number | null, enabled: boolean, history: boolean) {
    const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
    const { BINDINGS_SOURCE } = await import("@/lib/accounts/accountsStore");
    const { seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
    const { executeOrchestratorRotation, productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
    const { defaultSeatTickSources } = await import("./seatTickSources");
    const { writeSeatTickSettings, readSeatTickSettings } = await import("./seatTickSettings");
    const { readBridgeReportLog } = await import("@/lib/bridge/store");
    const { loadTasks } = await import("@/lib/tasks/store");
    const account = createManagedClaudeAccount("Account A");
    fs.writeFileSync(path.join(account.home, ".credentials.json"), claudeSignIn(), { mode: 0o600 });
    seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "claude", accountId: account.id, project: PROJECT, createdAt: AT }] });
    const transcript = path.join(account.projectsDir, "fixture", `${crypto.randomUUID()}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true }); fs.writeFileSync(transcript, "");
    function appendUsage(count: number, target = transcript) {
      fs.appendFileSync(target, JSON.stringify({ type: "assistant", timestamp: AT, message: { role: "assistant", model: "opus", stop_reason: "end_turn",
        usage: { input_tokens: count, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "Work is complete." }] } }) + "\n");
    }
    if (tokens !== null) { fs.appendFileSync(transcript, JSON.stringify({ type: "user", timestamp: AT, message: { role: "user", content: "Report the board" } }) + "\n"); appendUsage(tokens); }
    else fs.appendFileSync(transcript, JSON.stringify({ type: "user", timestamp: AT, message: { role: "user", content: "x".repeat(6 * 1024 * 1024) } }) + "\n");
    const registryPath = path.join(dir, "registry.json");
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "sqlite" });
    registry.setEngineRouting("claude", account.id);
    const now = TS;
    registry.recordQuotaObservation({ engine: "claude", accountId: account.id, authenticated: true, authCheckedAt: new Date(now).toISOString(), observedAt: new Date(now).toISOString(), bootId: "rotation-fixture",
      limits: { session: { usedPercent: 5, resetsAt: Math.floor(now / 1000) + 3600 }, weekly: null, plan: "max", capturedAt: Math.floor(now / 1000) }, provenance: { source: "live", reason: null, staleSince: null } });
    const conversation = registry.ensureConversation("claude", transcript, null);
    let clock = TS;
    let busy = false;
    const profile = emptyLaunchProfile({ cwd: dir, model: "opus", title: "Rotation fixture seat" });
    function turn(value: boolean | "unknown", target = transcript) {
      busy = value === true;
      registry.reconcileConversations([{ engine: "claude", path: target, accountId: account.id, launchProfile: profile,
        turn: { state: value === "unknown" ? "unknown" : value ? "busy" : "idle", source: value ? "tool" : "assistant", terminalAt: value ? null : new Date(clock).toISOString() }, observedAt: new Date(clock).toISOString() }]);
    }
    turn(false); setAgentRegistryForTests(registry);
    beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Own the board and report results." + (history ? "\n\n## Rotation history\nPrior decisions" : ""), engine: "claude", model: "opus", clientRequestId: "seed_rotation_fixture", mode: "spawn", now: AT });
    completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "seed_rotation_fixture", conversationId: conversation.id, path: transcript, now: AT });
    const original = orchestratorSeatFor(PROJECT).active!;
    writeSeatTickSettings(PROJECT, { ...defaultSeatTickSettings(PROJECT), monitorPrompt: "Keep reporting owed work", ...(enabled ? {
      autoRotate: { enabled: true, thresholdPercent: 60, updatedAt: AT, setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, why: null },
    } : {}) });
    const settingsBefore = JSON.stringify(readSeatTickSettings(PROJECT));
    let spawnStatus = 200;
    const spawns: Record<string, unknown>[] = [];
    const command: import("@/lib/orchestrator/seatCommand").SeatCommandDependencies = {
      ...productionSeatCommandDependencies,
      // The fixture project has no scanned catalog row; name it directly.
      resolveProject: named => ({ project: named, displayName: named }),
      // The launch is replaced below, so no installed engine command is needed.
      engineReadiness: () => "connected",
      spawn: async body => {
        spawns.push(body);
        if (spawnStatus !== 200) return { status: spawnStatus, body: { ok: false, error: "fixture spawn refused" } };
        const successorPath = path.join(account.projectsDir, "fixture", `${crypto.randomUUID()}.jsonl`);
        const { receipt } = await registry.beginSpawnRequestAsync({ engine: "claude", cwd: account.home,
          clientAttemptId: String(body.clientAttemptId), transport: "structured", accountId: account.id,
          explicitProject: PROJECT, role: "orchestrator", launchProfile: profile });
        fs.writeFileSync(successorPath, "");
        registry.settleSpawn(receipt.launchId, { key: { engine: "claude", sessionId: `rotation-${spawns.length}` }, artifactPath: successorPath,
          cwd: account.home, accountId: account.id, launchProfile: receipt.launchProfile, status: "live", host: null,
          claimEpoch: 0, claimOwner: null, pendingAction: null });
        return { status: 200, body: { ok: true, conversationId: receipt.conversationId, path: successorPath, launchId: receipt.launchId } };
      },
      now: () => new Date(clock).toISOString(),
    };
    const rig = harness({ registry, now: clock });
    const defaults = defaultSeatTickSources();
    rig.deps.sources!.seatFor = orchestratorSeatFor;
    rig.deps.sources!.settings = readSeatTickSettings;
    rig.deps.sources!.seatContextUsage = defaults.seatContextUsage;
    rig.deps.sources!.seatTurnOutcome = defaults.seatTurnOutcome;
    rig.deps.sources!.now = () => clock;
    rig.deps.sources!.liveness = async () => busy ? [{ conversationId: original.conversationId, lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" } as AgentLivenessRecord] : [];
    rig.deps.readState = readSeatTickState; rig.deps.writeState = writeSeatTickState;
    rig.deps.reconcileSeat = () => null; delete rig.deps.ensureCard;
    rig.deps.seatAutoRotation = { rotate: (body, _deps, actor, admission) => executeOrchestratorRotation(body, command, actor, admission) };
    const cards = () => loadTasks(statePath("tasks.json")).filter(t => (t.details ?? "").includes("monitor-ref: seat-auto-rotation"));
    const reports = () => readBridgeReportLog().reports;
    return { rig, original, spawns, command, settingsBefore, appendUsage, turn, cards, reports, registry, registryPath, account,
      active: () => orchestratorSeatFor(PROJECT).active!, settings: () => readSeatTickSettings(PROJECT), state: () => readSeatTickState(PROJECT),
      advance: (minutes: number) => { clock += minutes * MINUTE; }, now: () => clock, refuse: (status: number) => { spawnStatus = status; },
      check: () => runSeatTickCheck(PROJECT, rig.deps), rotate: executeOrchestratorRotation };
  }
  test.each(["seat", "revocation"])("the sweep reports the damaged %s row once without a seated project", kind => fixture(async f => {
    const { addStoredSeatRows } = await import("@/lib/orchestrator/seatStoreFixture");
    const { orchestratorSeatCollectionForTests, resetOrchestratorSeatStoreForTests } = await import("@/lib/orchestrator/seatStore");
    const { loadTasks } = await import("@/lib/tasks/store");
    const key = kind === "seat" ? `seat:${PROJECT}` : "revocation:000000000042";
    addStoredSeatRows([{ key, value: { project: PROJECT, conversationId: "conversation_damaged" } }]);
    const deps = { ...f.rig.deps, ownsTraffic: () => true, recordSuccessions: () => [], curation: null };
    deps.sources!.activeSeats = () => [];
    deps.sources!.tasks = () => loadTasks(statePath("tasks.json"));
    const ensure = (await import("./seatTickController")).ensureSeatTickCard;
    deps.ensureCard = () => false;
    await reconcileSeatTick(deps);
    deps.ensureCard = ensure;
    await reconcileSeatTick(deps);
    await reconcileSeatTick(deps);
    const cards = loadTasks(statePath("tasks.json")).filter(task => task.text.includes(key));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ project: PROJECT, status: "inbox" });
    orchestratorSeatCollectionForTests().patchSync(() => ({ records: [], deleteKeys: [key] }));
    resetOrchestratorSeatStoreForTests();
    deps.ensureCard = () => false;
    await reconcileSeatTick(deps);
    deps.ensureCard = ensure;
    await reconcileSeatTick(deps);
    expect(loadTasks(statePath("tasks.json")).find(task => task.id === cards[0]!.id)?.status).toBe("done");
  }));
  test("a refused notice survives another rotation and reaches the next wake", () => fixture(async f => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      let reason = "board storage busy";
      f.rig.deps.ensureCard = (_project, card) => {
        if (card.kind === "auto-rotation") throw new Error(reason);
        return true;
      };
      f.refuse(500);
      await f.check();
      await f.check();
      const refusals = () => log.mock.calls.map(args => args.join(" ")).filter(line => line.includes("notice refused"));
      expect(f.rig.sent.filter(message => message.text.includes("rotation notice refused") && message.text.includes(reason))).toHaveLength(1);
      expect(f.state().autoRotation?.wakeRefusal).toBeUndefined();
      expect(refusals()).toEqual([expect.stringContaining(reason)]);
      reason = "board storage unavailable";
      f.advance(60); f.refuse(200);
      await f.check();
      expect(f.spawns).toHaveLength(2);
      expect(refusals()).toEqual([expect.stringContaining("board storage busy"), expect.stringContaining(reason)]);
      delete f.rig.deps.ensureCard;
      await f.check(); await f.check();
      expect(f.reports()).toHaveLength(2);
      expect(f.cards()).toHaveLength(2);
      expect(f.cards().every(card => card.status === "done")).toBeTrue();
    } finally { log.mockRestore(); }
  }));
  test("a refused report retries under its original key without repeating the card", () => fixture(async f => {
    const bridge = await import("@/lib/bridge/service");
    const report = spyOn(bridge, "recordManagerReport").mockReturnValue(null);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      f.refuse(500); await f.check();
      expect(f.cards()).toHaveLength(1);
      expect(f.state().autoRotation?.lastAttempt?.told).toMatchObject({ card: true, report: false });
      f.advance(60); f.refuse(200); await f.check();
      expect(f.spawns).toHaveLength(2);
      expect(log.mock.calls.filter(args => args.join(" ").includes("report write refused"))).toHaveLength(1);
    } finally { report.mockRestore(); log.mockRestore(); }
    await f.check(); await f.check();
    expect(f.reports().map(row => row.class).sort()).toEqual(["failed", "status"]);
    expect(f.cards()).toHaveLength(2);
    expect(f.cards().every(card => card.status === "done")).toBeTrue();
  }));
  test("a refused close retries only the close, including after a fresh process reads the receipt", () => fixture(async f => {
    const calls: string[] = [];
    let blocked = true;
    f.rig.deps.ensureCard = (_project, card) => {
      if (card.kind !== "auto-rotation") return true;
      calls.push(card.state!);
      return card.state !== "resolved" || !blocked;
    };
    await f.check();
    const child = Bun.spawn([process.execPath, "-e", `
      const { readSeatTickState } = await import("./src/lib/monitor/seatTickState");
      console.log(JSON.stringify(readSeatTickState(process.argv[1]).autoRotation.lastAttempt.told));
    `, PROJECT], { stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ report: true, card: false, opened: true });
    blocked = false;
    await f.check(); await f.check();
    expect(calls).toEqual(["open", "resolved", "resolved"]);
    expect(f.reports()).toHaveLength(1);
  }));
  test("a lost close receipt cannot reopen a queued success after restart", () => fixture(async f => {
    await f.check();
    const state = f.state(), attempt = state.autoRotation!.lastAttempt!;
    expect(f.cards()[0]?.status).toBe("done");
    writeSeatTickState(PROJECT, { ...state, autoRotation: { pendingNotices: [
      { ...attempt, told: { report: true, card: false } },
    ] } });
    const child = Bun.spawn([process.execPath, "-e", `
      import { readSeatTickState, writeSeatTickState } from "./src/lib/monitor/seatTickState";
      import { ensureSeatTickCard } from "./src/lib/monitor/seatTickController";
      import { runSeatAutoRotation } from "./src/lib/monitor/seatAutoRotation";
      const project = process.argv[1];
      await runSeatAutoRotation({ project, state: readSeatTickState(project), now: Number(process.argv[2]), settings: {} },
        { seatFor: () => ({}) }, readSeatTickState, writeSeatTickState,
        (project, card, at) => card.state === "open" && ensureSeatTickCard(project, card, at), undefined, {});
    `, PROJECT, String(TS)], { stderr: "pipe" });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    expect(f.cards().map(card => card.status)).toEqual(["done"]);
  }));
  test("a new refused occurrence with the same reason owes a fresh wake after recovery", () => fixture(async f => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const refuse = () => { throw new Error("board offline"); };
      f.rig.deps.ensureCard = refuse;
      f.refuse(500); await f.check(); await f.check();
      expect(f.rig.sent.filter(message => message.text.includes("board offline"))).toHaveLength(1);
      expect(f.state().autoRotation?.wakeRefusal).toBeUndefined();
      delete f.rig.deps.ensureCard;
      await f.check();
      expect(f.state().autoRotation?.lastAttempt?.told.card).toBeTrue();
      f.rig.deps.ensureCard = refuse;
      f.advance(60); f.refuse(200); await f.check();
      expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
      expect(f.state().autoRotation?.wakeRefusal).toContain("board offline");
      expect(log.mock.calls.filter(args => args.join(" ").includes("notice refused"))).toHaveLength(1);
    } finally { log.mockRestore(); }
  }));
  test("a delayed failure closes on delivery after disabling rotation", () => fixture(async f => {
    const { writeSeatTickSettings } = await import("./seatTickSettings");
    const { ensureSeatTickCard } = await import("./seatTickController");
    f.rig.deps.ensureCard = (project, card, at) =>
      !(card.kind === "auto-rotation" && card.state === "open") && ensureSeatTickCard(project, card, at);
    f.refuse(500); await f.check();
    writeSeatTickSettings(PROJECT, { ...f.settings(), autoRotate: { ...f.settings().autoRotate!, enabled: false } });
    await f.check();
    expect(f.cards()).toHaveLength(0);
    delete f.rig.deps.ensureCard;
    await f.check(); await f.check();
    expect(f.cards().map(card => card.status)).toEqual(["done"]);
    expect(f.state().autoRotation?.failureTold?.resolved).toBeTrue();
  }));
  test("an unwritten card cannot veto the next due rotation", () => fixture(async f => {
    f.rig.deps.ensureCard = () => false;
    f.refuse(500); await f.check();
    f.advance(60); f.refuse(200); await f.check();
    expect(f.spawns).toHaveLength(2);
    expect(f.active().predecessorConversationId).toBe(f.original.conversationId);
  }));
  test("a seat rotation notice reaches a full board", () => fixture(async f => {
    const { BOARD_TASKS_PER_PROJECT_LIMIT, createTask } = await import("@/lib/tasks/commands");
    const { saveTasks } = await import("@/lib/tasks/store");
    const seed = createTask([], { project: PROJECT, text: "Work", placement: "unplaced" }, [], { now: () => AT, id: () => "seed" });
    if (!seed.ok) throw new Error(seed.error);
    saveTasks(Array.from({ length: BOARD_TASKS_PER_PROJECT_LIMIT }, (_, index) => ({ ...seed.task, id: `work-${index}` })), statePath("tasks.json"));
    await f.check();
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0].status).toBe("done");
  }));
  test("an automatic rotation keeps the incumbent's fallback binding", () => fixture(async f => {
    const { BINDINGS_SOURCE } = await import("@/lib/accounts/accountsStore");
    const { seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
    seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [
      { engine: "claude", accountId: f.account.id, project: PROJECT, createdAt: AT, fallback: true },
    ] });
    await f.check();
    expect(f.spawns[0].accountId).toBe(f.account.id);
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
  }));
  test.each([0, 1])("only successful disk reports leave the board after resolution (%i errors)", errors => fixture(async () => {
    const { ensureSeatTickCard } = await import("./seatTickController");
    const { diskCleanerCard } = await import("@/lib/cleaner/diskReport");
    const { loadTasks } = await import("@/lib/tasks/store");
    const { taskShowsOnBoard } = await import("@/lib/tasks/boardVisibility");
    const pass = { id: "fixture-pass", project: PROJECT, episode: "pressure", mode: "on" as const, startedAt: TS, before: [],
      finished: { at: TS, after: [], kept: [], removed: { evidence: 0, release: 0, "attempt-temp": 0 }, errors, uncertain: 0, incomplete: errors > 0 } };
    const tasks = () => loadTasks(statePath("tasks.json"));
    for (const episode of [null, "pressure"]) {
      const card = diskCleanerCard({ ...pass, episode }, episode);
      expect(ensureSeatTickCard(PROJECT, card, AT)).toBeTrue();
      if (episode) {
        expect(taskShowsOnBoard(tasks().at(-1)!, false, { now: TS })).toBeTrue();
        expect(ensureSeatTickCard(PROJECT, { kind: "disk-pressure", ref: card.ref, instance: episode, state: "resolved", detail: "" }, AT)).toBeTrue();
      }
    }
    expect(tasks()).toHaveLength(2);
    for (const task of tasks()) {
      expect(task.status).toBe("done");
      expect(taskShowsOnBoard(task, false, { now: TS })).toBe(errors > 0);
    }
  }));
  test.each(["error then success", "early recovery", "late delivery"])("cleanup during pressure retains the right records after %s", scenario => fixture(async () => {
    const { diskCleanerCard } = await import("@/lib/cleaner/diskReport");
    const { loadTasks } = await import("@/lib/tasks/store");
    const { taskShowsOnBoard } = await import("@/lib/tasks/boardVisibility");
    const { reconcileDiskPressure, productionDiskPressureActions } = await import("@/lib/state/diskPressureActions");
    const ports = productionDiskPressureActions();
    ports.project = async () => PROJECT;
    ports.report = async () => { throw new Error("premature warning"); };
    const pressure = { at: AT, episode: AT, consumers: [], volumes: [], warningBytes: 100, criticalBytes: 50 };
    await reconcileDiskPressure(pressure, ports);
    const deliver = (id: string, errors: number, at: number) => ports.card(PROJECT, diskCleanerCard({
      id, project: PROJECT, episode: AT, mode: "on", startedAt: TS, before: [],
      finished: { at, after: [], kept: [], removed: { evidence: 0, release: 0, "attempt-temp": 0 }, errors, uncertain: 0, incomplete: errors > 0 },
    }, AT), new Date(at).toISOString());
    const errors = scenario === "error then success";
    if (errors) expect(await deliver("failed-pass", 1, TS)).toBeTrue();
    const end = TS + (errors ? 120 * MINUTE : 10000);
    if (scenario !== "late delivery") expect(await deliver("clean-pass", 0, end)).toBeTrue();
    const now = end + 20000;
    await reconcileDiskPressure({ ...pressure, at: new Date(now).toISOString(), episode: null }, ports);
    if (scenario === "late delivery") expect(await deliver("clean-pass", 0, end)).toBeTrue();
    const tasks = loadTasks(statePath("tasks.json"));
    const visible = tasks.filter(task => taskShowsOnBoard(task, false, { now }));
    if (errors) expect(visible.some(task => task.text.includes("failed-pass"))).toBeTrue();
    expect(visible).toHaveLength(errors ? 1 : 0);
    expect(tasks.find(task => task.text.includes("clean-pass"))?.status).toBe("done");
  }));
  test("idle reported usage rotates through the normal command once, preserving handoff, lineage and project settings", () => fixture(async f => {
    const record = await f.check();
    expect(f.spawns).toHaveLength(1); const successor = f.active();
    expect(successor.seatEpoch).toBe(f.original.seatEpoch + 1);
    expect(successor.predecessorConversationId).toBe(f.original.conversationId);
    expect(successor.intent.clientRequestId).toStartWith("seat-autorotate-");
    const { ORCHESTRATOR_PROMPT_VERSION } = await import("@/lib/orchestrator/prompt");
    expect(f.original.promptVersion).toBeNull();
    expect(successor.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);
    expect(successor.mandate).toContain(f.original.conversationId!);
    expect(JSON.stringify(f.settings())).toBe(f.settingsBefore);
    expect(f.cards()).toHaveLength(1); expect(f.cards()[0]!.status).toBe("done");
    expect(f.reports()).toHaveLength(1); expect(f.reports()[0]!.class).toBe("status");
    for (const text of [f.cards()[0]!.details!, f.reports()[0]!.body]) {
      expect(text).toContain("72%"); expect(text).toContain("60%"); expect(text).toContain(f.original.conversationId!); expect(text).toContain(successor.conversationId!);
    }
    // The card reads as a title and one sentence in the operator's language
    // (Ukrainian until one is chosen); ids, figures and the marker stay folded.
    expect(f.cards()[0]!.text).toBe("Оркестратора замінено\nКонтекст досяг 60%, тож справи передано новому оркестратору.");
    expect(f.cards()[0]!.details).toMatch(/\n\nmonitor-ref: seat-auto-rotation-[0-9a-f]{32}$/);
    expect(record?.detail).toContain("auto-rotation: rotated");
    for (let i = 0; i < 3; i++) { f.advance(5); await f.check(); }
    expect(f.spawns).toHaveLength(1); expect(f.cards()).toHaveLength(1); expect(f.reports()).toHaveLength(1);
  }));
  test.each(["available", "fallback", "unbound", "spent before reservation", "spent after receipt"] as const)("context rotation through production spawn with capacity %s", capacity => fixture(async f => {
    const { productionSpawnCommandDependencies: spawn } = await import("@/lib/agent/spawnCommand");
    const { productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
    if (capacity === "fallback" || capacity === "unbound") {
      const { BINDINGS_SOURCE } = await import("@/lib/accounts/accountsStore");
      const { seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
      seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [
        { engine: "claude", accountId: capacity === "fallback" ? f.account.id : "other", project: PROJECT, createdAt: AT, fallback: true },
      ] });
    }
    const original = { ...spawn };
    const env = { ...process.env };
    const { spyOn } = await import("bun:test");
    const nowSpy = spyOn(Date, "now").mockReturnValue(TS);
    let launched = false;
    let deferredWork: Promise<void> | undefined;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const cwd = path.dirname(f.registryPath);
    const account = { engine: "claude" as const, accountId: f.account.id, kind: "managed" as const,
      home: f.account.home, transcriptRoot: f.account.projectsDir, env: { NODE_ENV: "test" } };
    Object.assign(process.env, { LLV_SPAWN_TRANSPORT: "structured", LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1",
      LLV_RUNTIME_HOST_SOCKET: path.join(cwd, "fixture.sock") });
    Object.assign(spawn, {
      registry: () => f.registry,
      engineReadiness: () => "connected",
      assertStructuredRuntime: () => {},
      resolveHealthySpawnAccount: async () => {
        const sample = f.registry.quotaObservations("claude").find(row => row.accountId === account.accountId)!;
        sample.observedAt = sample.authCheckedAt = new Date(TS).toISOString();
        sample.limits!.capturedAt = Math.floor(TS / 1000);
        if (capacity === "spent before reservation") {
          sample.limits!.weekly = { usedPercent: 100, resetsAt: sample.limits!.session!.resetsAt };
        }
        f.registry.recordQuotaObservation(sample);
        return account;
      },
      resolveSpawnAccount: () => account,
      resolvePinnedSpawnAdmission: async () => ({ kind: "admissible", basis: "current", stale: false, retryAt: null }),
      runtimeHostClient: () => ({}),
      defer: (work: () => Promise<void>) => original.defer(() => {
        deferredWork = work();
        return deferredWork;
      }),
      publishFilesRevision: async () => {},
      spawnStructuredConversation: async (input: Parameters<typeof spawn.spawnStructuredConversation>[0]) => {
        const successorPath = path.join(cwd, "successor.jsonl");
        fs.writeFileSync(successorPath, "");
        f.registry.settleSpawn(input.receipt.launchId, {
          key: { engine: "claude", sessionId: "rotation-successor" }, artifactPath: successorPath,
          cwd, accountId: account.accountId, launchProfile: input.receipt.launchProfile,
          status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
        });
        launched = true;
        finish();
        return { ok: true, target: null, path: successorPath, effectivePermissionMode: "default", launchId: input.receipt.launchId,
          conversationId: input.receipt.conversationId, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
      },
    });
    const productionSpawn = productionSeatCommandDependencies.spawn;
    f.command.spawn = async (...args) => {
      const result = await productionSpawn(...args);
      if (capacity === "spent after receipt") {
        const sample = f.registry.quotaObservations("claude").find(row => row.accountId === account.accountId)!;
        sample.observedAt = sample.authCheckedAt = new Date(TS).toISOString();
        sample.limits!.weekly = { usedPercent: 100, resetsAt: sample.limits!.session!.resetsAt };
        sample.limits!.capturedAt = Math.floor(TS / 1000);
        f.registry.recordQuotaObservation(sample);
      }
      return result;
    };
    f.command.engineReadiness = () => "connected";
    f.command.startBoardReport = () => {};
    f.command.stampRegistryIdentity = () => {};
    try {
      const checked = await f.check();
      if (capacity === "unbound") {
        expect(f.state().autoRotation?.lastAttempt).toMatchObject({ state: "failed", error: expect.stringContaining("allowed claude accounts: other") });
        expect(launched).toBeFalse();
        expect(f.active().conversationId).toBe(f.original.conversationId);
        return;
      }
      if (capacity !== "available" && capacity !== "fallback") {
        const reason = capacity === "spent before reservation" ? "no allowed claude account has capacity" : "no longer has verified, allowed quota capacity";
        expect(f.state().autoRotation?.lastAttempt).toMatchObject({ state: "failed", error: expect.stringContaining(reason) });
        expect(checked?.detail).toContain(reason);
        expect(f.active().conversationId).toBe(f.original.conversationId);
        expect(deferredWork).toBeUndefined();
        expect(f.cards()).toHaveLength(1);
        expect(f.cards()[0]?.details).toContain(reason);
        return;
      }
      // The production spawn answers 202 and launches in the background; the
      // replacement seats once its transcript exists, at the next check.
      expect(f.state().autoRotation?.lastAttempt).toMatchObject({ state: "pending" });
      await finished;
      await deferredWork;
      const { reconcileOrchestratorSeatLaunch } = await import("@/lib/orchestrator/seatCommand");
      await reconcileOrchestratorSeatLaunch(PROJECT, f.command);
      await f.check();
      expect(f.state().autoRotation?.lastAttempt).toMatchObject({ state: "rotated" });
      expect(launched).toBe(true);
      expect(f.active().predecessorConversationId).toBe(f.original.conversationId);
      expect(f.active().intent.launchId).toBeTruthy();
      expect(f.active().intent.error).toBeNull();
      expect(f.registry.spawnReceiptForClientAttempt(f.active().intent.clientRequestId)).toMatchObject({ state: "completed", accountId: f.account.id });
      expect(f.cards().every(card => card.status === "done")).toBe(true);
    } finally {
      await deferredWork?.catch(() => {});
      Object.assign(spawn, original);
      nowSpy.mockRestore();
      for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
      Object.assign(process.env, env);
    }
  }));
  test("busy seat receives one steer-or-queue nudge at fifteen minutes and rotates only after the turn ends", () => fixture(async f => {
    f.turn(true);
    for (let i = 0; i < 3; i++) { await f.check(); f.advance(5); }
    expect(f.spawns).toHaveLength(0); expect(f.rig.sent).toHaveLength(0);
    await f.check(); f.advance(5); await f.check();
    const nudges = f.rig.sent.filter(m => m.clientMessageId?.startsWith("seat-autorotate-nudge-"));
    expect(nudges).toHaveLength(1); expect(nudges[0]!.policy).toBe("steer-or-queue");
    expect(f.spawns).toHaveLength(0); f.turn(false); await f.check(); expect(f.spawns).toHaveLength(1);
  }));
  /* #5490: the nudge went out through the raw transport and was recorded before
     anyone knew whether it had arrived. */
  test.each(["fails", "succeeds"] as const)("a successor launched while the transport admits the nudge stops it, and the launch %s", outcome => fixture(async f => {
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, failOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    const nudges: string[] = [];
    let launch = true;
    f.rig.deps.deliver = async message => {
      if (!message.clientMessageId?.startsWith("seat-autorotate-nudge-")) return { ok: true, target: "structured", outcome: "delivered", structured: true };
      if (launch) { launch = false; beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Take over.", clientRequestId: "manual_rotation_fixture", mode: "spawn", now: new Date(f.now()).toISOString() }); }
      try { message.admissionGuard?.(); }
      catch (error) { return { ok: false, outcome: "failed", status: 409, code: (error as { code?: string }).code, error: (error as Error).message, admission: "refused" }; }
      nudges.push(message.conversationId!);
      return { ok: true, target: "structured", outcome: "delivered", structured: true };
    };
    f.turn(true);
    for (let i = 0; i < 3; i++) { await f.check(); f.advance(5); }
    const refused = await f.check();
    expect({ launch, nudges, nudged: f.state().autoRotation?.nudged }).toEqual({ launch: false, nudges: [], nudged: undefined });
    expect(refused?.detail).toContain("successor-launch-pending");
    if (outcome === "fails") {
      failOrchestratorSeatIntent(PROJECT, "manual_rotation_fixture", "fixture launch failed", AT);
      f.advance(5); await f.check();
      expect(nudges).toEqual([f.original.conversationId!]);
      expect(f.state().autoRotation?.nudged).toMatchObject({ seatEpoch: f.original.seatEpoch });
      f.advance(5); await f.check(); expect(nudges).toHaveLength(1);
    } else {
      completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "manual_rotation_fixture", conversationId: "conversation_manual_successor", path: f.original.path, now: AT });
      f.advance(5); await f.check(); f.advance(15); await f.check();
      expect(nudges).not.toContain(f.original.conversationId!);
    }
  }));
  /* The sign-in stop writes the row right before the rotation does, in one check (#5490, #5496). */
  test.each([true, false])("a check that ends a sign-in stop keeps the rotation's own writes and its fenced nudge (successor launching: %s)", launching => fixture(async f => {
    const { beginOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    const nudges: string[] = [];
    f.rig.deps.deliver = async message => {
      if (!message.clientMessageId?.startsWith("seat-autorotate-nudge-")) return { ok: true, target: "structured", outcome: "delivered", structured: true };
      if (launching) beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Take over.", clientRequestId: "manual_rotation_fixture", mode: "spawn", now: new Date(f.now()).toISOString() });
      try { message.admissionGuard?.(); }
      catch (error) { return { ok: false, outcome: "failed", status: 409, code: (error as { code?: string }).code, error: (error as Error).message, admission: "refused" }; }
      nudges.push(message.conversationId!);
      return { ok: true, target: "structured", outcome: "delivered", structured: true };
    };
    f.turn(true);
    for (let i = 0; i < 3; i++) { await f.check(); f.advance(5); }
    writeSeatTickState(PROJECT, { ...f.state(), authWakeStop: { cause: "sign-in", conversationId: f.original.conversationId!, episode: "sign-in-fixture", engine: "claude",
      accountId: f.account.id, refusedAt: TS, resetsAt: null, phase: "stopped", phaseAt: AT, operatorTold: true, legatusTold: true } });
    const record = await f.check();
    expect(f.state().authWakeStop).toBeUndefined();
    expect(nudges).toEqual(launching ? [] : [f.original.conversationId!]);
    if (launching) { expect(record?.detail).toContain("successor-launch-pending"); expect(f.state().autoRotation?.nudged).toBeUndefined(); }
    else expect(f.state().autoRotation?.nudged).toEqual({ seatEpoch: f.original.seatEpoch, at: new Date(f.now()).toISOString() });
  }));
  /* A send that restarts the seat's host writes the recovery record into the same
     row while the rotation waits for it (#5490). The delivery layer here follows
     the registry's rule: one key keeps its first bytes. */
  test.each(["delivered", "queued"] as const)("a wrap-up message that restarts the seat's host is recorded once and keeps the recovery record (%s)", outcome => fixture(async f => {
    const held = new Map<string, string>();
    const sends: { key: string; code: string | null }[] = [];
    f.rig.deps.sources!.wakeState = async () => "landed";
    f.rig.deps.deliver = async message => {
      const key = message.clientMessageId!;
      if (!key.startsWith("seat-autorotate-nudge-")) return { ok: true, target: "structured", outcome: "delivered", structured: true };
      message.admissionGuard?.();
      const conflict = held.has(key) && held.get(key) !== message.text;
      sends.push({ key, code: conflict ? "idempotency-conflict" : null });
      if (conflict) return { ok: false, outcome: "failed", status: 409, code: "idempotency-conflict", error: "the key names another message" };
      held.set(key, message.text);
      return { ok: true, target: "structured", outcome, structured: true, spawned: true, operationId: "nudge-operation" };
    };
    f.turn(true);
    for (let i = 0; i < 3; i++) { await f.check(); f.advance(5); }
    expect(sends).toHaveLength(0);
    const at = new Date(f.now()).toISOString();
    const record = await f.check();
    const recovery = { state: "revived", conversationId: f.original.conversationId, seatEpoch: f.original.seatEpoch, at, told: true };
    expect(sends).toEqual([{ key: expect.any(String), code: null }]);
    expect(record?.verdict).not.toBe("error");
    expect(record?.detail ?? "").not.toContain("was not delivered");
    expect(f.state().hostRecovery).toMatchObject(recovery);
    const nudged = { seatEpoch: f.original.seatEpoch, at };
    expect(f.state().autoRotation?.nudged).toEqual(outcome === "delivered" ? nudged
      : { ...nudged, send: { clientMessageId: sends[0]!.key, text: held.get(sends[0]!.key)!, operationId: "nudge-operation" } });
    expect(f.state().lastCheckAt).toBe(at);
    // The figures move on, and a fresh controller over the same row has nothing left to send.
    f.appendUsage(740_000);
    for (let i = 0; i < 3; i++) { f.advance(5); await runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } }); }
    expect(sends).toHaveLength(1);
    expect(f.state().hostRecovery).toMatchObject(recovery);
    expect(f.state().autoRotation?.nudged).toEqual(nudged);
  }));
  test("a wrap-up send that fails after the row moved is recorded as sent and keeps what was written", () => fixture(async f => {
    let sends = 0;
    f.rig.deps.deliver = async message => {
      if (!message.clientMessageId?.startsWith("seat-autorotate-nudge-")) return { ok: true, target: "structured", outcome: "delivered", structured: true };
      sends++;
      writeSeatTickState(PROJECT, { ...f.state(), quotaAlarmPending: false });
      throw new Error("fixture transport is gone");
    };
    f.turn(true);
    for (let i = 0; i < 3; i++) { await f.check(); f.advance(5); }
    const failed = await f.check();
    expect(sends).toBe(1);
    expect(failed).toMatchObject({ verdict: "error", detail: expect.stringContaining("fixture transport is gone") });
    expect(f.state().quotaAlarmPending).toBe(false);
    expect(f.state().autoRotation?.nudged?.send).toMatchObject({ operationId: null });
    f.advance(5); await f.check();
    expect(sends).toBe(1);
  }));
  test("a seat replaced during the nudge's delivery is not nudged under its old designation", () => fixture(async f => {
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    const admitted: string[] = [];
    let codes: (string | undefined)[] = [];
    f.rig.deps.deliver = async message => {
      beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Take over.", clientRequestId: "swift_rotation_fixture", mode: "spawn", now: AT });
      completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "swift_rotation_fixture", conversationId: "conversation_swift_successor", path: null, now: AT });
      try { message.admissionGuard?.(); admitted.push(message.conversationId!); }
      catch (error) { codes = [...codes, (error as { code?: string }).code]; return { ok: false, outcome: "failed", status: 409, error: (error as Error).message, admission: "refused" }; }
      return { ok: true, target: "structured", outcome: "delivered", structured: true };
    };
    f.turn(true);
    for (let i = 0; i < 4; i++) { await f.check(); f.advance(5); }
    expect({ admitted, codes: codes.slice(0, 1) }).toEqual({ admitted: [], codes: ["seat-rotated"] });
    expect(f.state().autoRotation?.nudged).toBeUndefined();
  }));
  test("a nudge whose fate is unknown is not sent twice", () => fixture(async f => {
    let sends = 0;
    f.rig.deps.deliver = async () => { sends++; return { ok: false, outcome: "failed", error: "the host answered nothing", status: 503, actuation: "started", operationId: "nudge-operation", resend: "verify-first" }; };
    f.turn(true);
    for (let i = 0; i < 6; i++) { await f.check(); f.advance(5); }
    expect(sends).toBe(1);
    expect(f.state().autoRotation?.nudged).toBeDefined();
  }));
  /* #5490: the delivery layer can prove a send lost before it reached the
     journal and still name its operation. Recorded as sent, it was never
     looked at again and the seat was never asked to wrap up. */
  test.each(["dropped", "uncertain", "delivered"] as const)("a reserved nudge proved %s after restart", fate => fixture(async f => {
    const { defaultSeatTickSources } = await import("./seatTickSources");
    const sent: { key: string; text: string }[] = [];
    const reserve = (message: { conversationId?: string | null; clientMessageId?: string | null; text: string }) => {
      const held = f.registry.holdDelivery(message.conversationId as never, message.text, message.clientMessageId!, "text", [], null, SEAT_TICK_COMMAND as never);
      const claimed = f.registry.beginDeliveryAttempt(held.id, held.generationId!);
      if (!claimed) throw new Error("the reservation could not be claimed");
      return claimed;
    };
    f.rig.deps.sources!.wakeState = defaultSeatTickSources().wakeState;
    f.rig.deps.deliver = async message => {
      if (!message.clientMessageId?.startsWith("seat-autorotate-nudge-")) return { ok: true, target: "structured", outcome: "delivered", structured: true };
      message.admissionGuard?.();
      sent.push({ key: message.clientMessageId, text: message.text });
      const claimed = reserve(message);
      if (sent.length > 1) { f.registry.recordDeliveryOutcome(claimed.id, "delivered", null, "delivered"); return { ok: true, target: "structured", outcome: "delivered", structured: true, operationId: claimed.command.operationId }; }
      if (fate === "dropped") f.registry.recordDeliveryOutcome(claimed.id, "failed", "delivery admission deadline passed", "lost");
      if (fate === "uncertain") f.registry.recordDeliveryOutcome(claimed.id, "failed", "the journal did not answer", "unverified");
      if (fate === "delivered") f.registry.recordDeliveryOutcome(claimed.id, "delivered", null, "delivered");
      return { ok: false, outcome: "failed", error: "delivery admission deadline passed", status: 503, operationId: claimed.command.operationId };
    };
    f.turn(true);
    for (let i = 0; i < 4; i++) { await f.check(); f.advance(5); }
    expect(sent).toHaveLength(1);
    expect(f.state().autoRotation?.nudged?.send).toMatchObject({ clientMessageId: sent[0]!.key, operationId: expect.any(String) });
    const restarted = () => runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } });
    // Growth between the two sends changes what the message would say; the key keeps its bytes.
    f.appendUsage(740_000);
    for (let i = 0; i < 4; i++) { await restarted(); f.advance(5); }
    expect(sent).toHaveLength(fate === "dropped" ? 2 : 1);
    expect(sent.at(-1)).toEqual(sent[0]!);
    if (fate === "uncertain") expect(f.state().autoRotation?.nudged?.send).toMatchObject({ clientMessageId: sent[0]!.key });
    else expect(f.state().autoRotation?.nudged?.send).toBeUndefined();
    expect(f.state().autoRotation?.nudged).toMatchObject({ seatEpoch: f.original.seatEpoch });
    expect(f.spawns).toHaveLength(0);
  }));
  test("a lost nudge is not sent again to a seat whose successor is launching", () => fixture(async f => {
    const { beginOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    let sends = 0;
    f.rig.deps.sources!.wakeState = async () => "dropped";
    f.rig.deps.deliver = async () => { sends++; return { ok: false, outcome: "failed", error: "lost before the journal", status: 503, operationId: "nudge-operation" }; };
    f.turn(true);
    for (let i = 0; i < 4; i++) { await f.check(); f.advance(5); }
    expect(sends).toBe(1);
    beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Take over.", clientRequestId: "manual_rotation_fixture", mode: "spawn", now: new Date(f.now()).toISOString() });
    await f.check(); f.advance(5); await f.check();
    expect(sends).toBe(1);
    expect(f.state().autoRotation?.nudged?.send?.lost).toBe(true);
  }));
  test("a transport that throws on the nudge is not asked again at every later check", () => fixture(async f => {
    let sends = 0;
    f.rig.deps.deliver = async () => { sends++; throw new Error("fixture transport is gone"); };
    f.turn(true);
    for (let i = 0; i < 6; i++) { await f.check(); f.advance(5); }
    expect(sends).toBe(1);
  }));
  test("seats that start at a learned trigger stop being replaced, the operator is told once, and a restart keeps the bound", () => fixture(async f => {
    writeSeatTickState(PROJECT, { ...f.state(), autoRotation: { compactionPoint: { model: "opus", tokens: 66_000, at: AT } } });
    const settle = (tokens: number) => {
      const active = f.active();
      f.appendUsage(tokens, active.path!);
      f.registry.reconcileConversations([{ engine: "claude", path: active.path!, accountId: f.account.id, launchProfile: emptyLaunchProfile({ cwd: f.account.home, model: "opus", title: "Rotation fixture seat" }),
        turn: { state: "idle", source: "assistant", terminalAt: new Date(f.now()).toISOString() }, observedAt: new Date(f.now()).toISOString() }]);
    };
    const paused = () => f.cards().filter(card => card.text.startsWith("Автоматичну ротацію призупинено"));
    for (let i = 0; i < 8; i++) { await f.check(); if (f.spawns.length === i + 1) settle(60_500); f.advance(5); }
    expect(f.spawns).toHaveLength(3);
    expect(paused().map(card => card.status)).toEqual(["inbox"]);
    expect(paused()[0]!.details).toContain(f.active().conversationId!);
    // A new process over the same row, with the seat, usage and settings it reads itself.
    const child = spawn(process.execPath, ["-e", `
      const { readSeatTickState } = await import("./src/lib/monitor/seatTickState");
      const { autoRotationStep, readSeatContextUsage } = await import("./src/lib/monitor/seatAutoRotation");
      const { orchestratorSeatFor } = await import("./src/lib/orchestrator/seats");
      const { readSeatTickSettings, effectiveSeatTickSettings } = await import("./src/lib/monitor/seatTickSettings");
      const now = Number(process.env.FIXTURE_NOW);
      const seat = orchestratorSeatFor("viewer").active;
      const decision = autoRotationStep({ settings: effectiveSeatTickSettings(readSeatTickSettings("viewer"), now, 3600000), seat: { ...seat, turn: "idle" }, pendingSeat: false,
        state: readSeatTickState("viewer"), usage: readSeatContextUsage({ engine: "claude", generations: [{ path: seat.path, launchProfile: { model: "opus" } }] }), now, drainHeld: false, authIncidentOpen: false });
      console.log(JSON.stringify({ kind: decision.kind, paused: decision.paused }));
    `], { cwd: process.cwd(), env: { ...process.env, FIXTURE_NOW: String(f.now()) }, stdio: ["ignore", "pipe", "inherit"] });
    const stdout: Buffer[] = []; child.stdout!.on("data", data => stdout.push(data));
    expect(await new Promise<number | null>(resolve => child.on("close", resolve))).toBe(0);
    expect(JSON.parse(Buffer.concat(stdout).toString())).toEqual({ kind: "wait", paused: true });
    // Growing past the learned point disproves it; the configured share governs and the pause is over.
    settle(95_000); f.advance(5); await f.check();
    expect(f.spawns).toHaveLength(3); expect(paused().map(card => card.status)).toEqual(["done"]);
    settle(610_000); f.advance(5); await f.check(); expect(f.spawns).toHaveLength(4);
  }, 60_500));
  test.each(["busy", "unknown"] as const)("stalled seat with %s liveness keeps authority until positive idle evidence", turnState => fixture(async f => {
    f.turn(true);
    f.rig.deps.sources!.liveness = async () => [{ conversationId: f.original.conversationId, lifecycle: "stalled", reason: "host_alive_transcript_silent", turnState } as AgentLivenessRecord];
    await f.check();
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.spawns).toHaveLength(0);
    expect(f.state().autoRotation?.lastAttempt).toBeUndefined();
    f.turn(false); await f.check();
    expect(f.spawns).toHaveLength(1);
  }));
  test("a large estimate waits until the transcript reports usage", () => fixture(async f => {
    for (let i = 0; i < 3; i++) { expect((await f.check())?.detail).toContain("waiting for a provider-reported figure"); f.advance(5); }
    expect(f.spawns).toHaveLength(0); f.appendUsage(720_000); await f.check(); expect(f.spawns).toHaveLength(1);
  }, null));
  test("failures keep the incumbent, report once per epoch and retry after the persisted cooldown", () => fixture(async f => {
    f.refuse(500); await f.check();
    expect(f.active().conversationId).toBe(f.original.conversationId); expect(f.cards()).toHaveLength(1); expect(f.cards()[0]!.status).toBe("inbox");
    expect(f.cards()[0]!.text).toMatch(/^Ротація не вдалася\nПоточний оркестратор працює далі\. Наступна спроба після \d{2}:\d{2}\.$/);
    expect(f.cards()[0]!.details).toContain("fixture spawn refused"); expect(f.cards()[0]!.details).toContain(f.original.conversationId!);
    expect(f.reports()).toHaveLength(1); expect(f.reports()[0]!.class).toBe("failed");
    f.advance(59); await f.check(); expect(f.spawns).toHaveLength(1);
    // Recreate the controller dependencies over the same SQLite row.
    await runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } }); expect(f.spawns).toHaveLength(1);
    f.advance(1); await f.check(); expect(f.spawns).toHaveLength(2); expect(f.cards()).toHaveLength(1); expect(f.reports()).toHaveLength(1);
    f.advance(60); f.refuse(200); await f.check(); expect(f.spawns).toHaveLength(3);
    expect(f.cards()).toHaveLength(2); expect(f.cards().every(c => c.status === "done")).toBe(true);
    expect(f.reports()).toHaveLength(2); expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
  }));
  test.each(["usage read", "handoff digest"])("a turn starting during %s defers automatic replacement until completion", seam => fixture(async f => {
    if (seam === "usage read") {
      const read = f.rig.deps.sources!.seatContextUsage!;
      f.rig.deps.sources!.seatContextUsage = id => { f.turn(true); return read(id); };
    } else {
      f.command.summarizeHandoffs = async () => { f.turn(true); return { kind: "fallback", reason: "unavailable" }; };
    }
    await f.check();
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.spawns).toHaveLength(0);
    expect(f.cards()).toHaveLength(0); expect(f.reports()).toHaveLength(0);
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    // A deferral consumes no failure or cooldown: the next idle tick retries.
    f.rig.deps.sources!.seatContextUsage = (await import("./seatTickSources")).defaultSeatTickSources().seatContextUsage;
    f.command.summarizeHandoffs = async () => ({ kind: "fallback", reason: "unavailable" });
    f.turn(false); await f.check();
    expect(f.spawns).toHaveLength(1);
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
  }, 720_000, true, seam === "handoff digest"));
  test("off by default reads no usage and keeps the ordinary controller journal identical", () => fixture(async f => {
    let reads = 0;
    f.rig.deps.sources!.seatContextUsage = () => { reads++; throw new Error("off must not read usage"); };
    const actual = await f.check(); expect(reads).toBe(0); expect(f.spawns).toHaveLength(0); expect(f.cards()).toHaveLength(0); expect(f.reports()).toHaveLength(0);
    const ordinary = harness({ seat: { conversationId: f.original.conversationId!, seatEpoch: f.original.seatEpoch, path: f.original.path }, now: TS });
    const baseline = await runSeatTickCheck(PROJECT, ordinary.deps);
    expect(actual?.detail).toBe(baseline?.detail);
  }, 860_000, false));
  test("a lost outcome write recovers the accepted key and finishes a refused card without a second rotation", () => fixture(async f => {
    let lose = true;
    f.rig.deps.writeState = (project, state) => {
      if (lose && state.autoRotation?.lastAttempt?.state === "rotated") { lose = false; throw new Error("fixture lost checkpoint"); }
      writeSeatTickState(project, state);
    };
    await f.check(); expect(f.spawns).toHaveLength(1); expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    f.rig.deps.ensureCard = () => false;
    await f.check(); expect(f.state().autoRotation?.lastAttempt).toMatchObject({ state: "rotated", told: { report: true, card: false } });
    expect(f.reports()).toHaveLength(1); expect(f.cards()).toHaveLength(0);
    delete f.rig.deps.ensureCard;
    await f.check(); await f.check();
    expect(f.spawns).toHaveLength(1); expect(f.reports()).toHaveLength(1); expect(f.cards()).toHaveLength(1); expect(f.cards()[0]!.status).toBe("done");
  }));
  test("wakes off withholds the busy nudge and still permits idle automatic rotation", () => fixture(async f => {
    const { writeSeatTickSettings } = await import("./seatTickSettings");
    writeSeatTickSettings(PROJECT, { ...f.settings(), enabled: false, reason: "operator paused wakes" });
    f.turn(true); await f.check(); f.advance(15); await f.check();
    expect(f.rig.sent).toHaveLength(0); expect(f.spawns).toHaveLength(0);
    f.turn(false); await f.check(); expect(f.spawns).toHaveLength(1);
  }));
  test.each(["success", "exhaustion"] as const)("an accepted 202 rotation reports its settled %s outcome", outcome => fixture(async f => {
    const cwd = path.dirname(f.registryPath);
    let receipt: ReturnType<typeof f.registry.spawnReceiptForClientAttempt> = null;
    f.command.spawn = async body => {
      const begun = await f.registry.beginSpawnRequestAsync({ engine: "claude", cwd,
        clientAttemptId: String(body.clientAttemptId), transport: "structured", accountId: f.account.id,
        explicitProject: PROJECT, role: "orchestrator", launchProfile: emptyLaunchProfile({ cwd, model: "opus", title: "Context rotation fixture" }) });
      receipt = begun.receipt;
      return { status: 202, body: { ok: true, accepted: true, launched: false, state: "accepted",
        conversationId: receipt.conversationId, launchId: receipt.launchId } };
    };
    await f.check();
    const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
    const { reconcileOrchestratorSeatLaunch } = await import("@/lib/orchestrator/seatCommand");
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.cards()).toHaveLength(0); expect(f.reports()).toHaveLength(0);
    // A same-key replay of the pending rotation, through the same command seams.
    const replay = await f.rotate({ project: PROJECT, clientRequestId: orchestratorSeatFor(PROJECT).pending!.intent.clientRequestId }, f.command);
    expect(replay).toMatchObject({ status: 202, body: { accepted: true, code: "rotation_launch_pending" } });
    expect(f.active().conversationId).toBe(f.original.conversationId);

    const successorPath = path.join(cwd, `rotation-${outcome}.jsonl`);
    fs.writeFileSync(successorPath, "");
    if (outcome === "exhaustion") {
      const sample = f.registry.quotaObservations("claude").find(row => row.accountId === f.account.id)!;
      sample.observedAt = sample.authCheckedAt = new Date(TS).toISOString();
      sample.limits!.session = { usedPercent: 100, resetsAt: Math.floor(TS / 1000) + 3600 };
      sample.limits!.capturedAt = Math.floor(TS / 1000);
      f.registry.recordQuotaObservation(sample);
    }
    f.registry.settleSpawn(receipt!.launchId, { key: { engine: "claude", sessionId: `rotation-${outcome}` },
      artifactPath: successorPath, cwd, accountId: f.account.id, launchProfile: receipt!.launchProfile,
      status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    await reconcileOrchestratorSeatLaunch(PROJECT, f.command);
    await f.check();
    if (outcome === "success") {
      expect(orchestratorSeatFor(PROJECT).pending).toBeNull();
      expect(f.active().predecessorConversationId).toBe(f.original.conversationId);
      expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
      expect(f.cards().every(card => card.status === "done")).toBe(true);
      expect(f.reports().map(report => report.class)).toEqual(["status"]);
    } else {
      expect(orchestratorSeatFor(PROJECT).pending).toBeNull();
      expect(f.active().conversationId).toBe(f.original.conversationId);
      expect(f.state().autoRotation?.lastAttempt?.state).toBe("failed");
      expect(f.cards()).toHaveLength(1); expect(f.cards()[0]!.status).toBe("inbox");
      expect(f.cards()[0]!.details).toContain("no longer has verified, allowed quota capacity");
      expect(f.reports().map(report => report.class)).toEqual(["failed"]);
    }
  }));
  test.each(["auth", "context"] as const)("an older %s rotation intent is checked from its durable key and cannot activate on an exhausted receipt", kind => fixture(async f => {
    const { beginOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
    const { reconcileOrchestratorSeatLaunch } = await import("@/lib/orchestrator/seatCommand");
    const cwd = path.dirname(f.registryPath);
    const clientRequestId = kind === "auth" ? "seat-auth-legacy-fixture" : "seat-autorotate-legacy-fixture";
    beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Rotate after authentication failure.", clientRequestId,
      mode: "spawn", engine: "claude", model: "opus",
      ...(kind === "context" ? { automaticReplacement: { conversationId: f.original.conversationId!, seatEpoch: f.original.seatEpoch } } : {}), now: AT });
    const { receipt } = await f.registry.beginSpawnRequestAsync({ engine: "claude", cwd, clientAttemptId: clientRequestId,
      transport: "structured", accountId: f.account.id, explicitProject: PROJECT, role: "orchestrator",
      launchProfile: emptyLaunchProfile({ cwd, model: "opus", title: "Legacy auth rotation" }) });
    const successorPath = path.join(cwd, "legacy-auth-successor.jsonl");
    fs.writeFileSync(successorPath, "");
    f.registry.settleSpawn(receipt.launchId, { key: { engine: "claude", sessionId: "legacy-auth-successor" },
      artifactPath: successorPath, cwd, accountId: f.account.id, launchProfile: receipt.launchProfile,
      status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    const sample = f.registry.quotaObservations("claude").find(row => row.accountId === f.account.id)!;
    sample.observedAt = sample.authCheckedAt = new Date(TS).toISOString();
    sample.limits!.session = { usedPercent: 100, resetsAt: Math.floor(TS / 1000) + 3600 };
    sample.limits!.capturedAt = Math.floor(TS / 1000);
    f.registry.recordQuotaObservation(sample);

    await reconcileOrchestratorSeatLaunch(PROJECT, f.command);
    expect(orchestratorSeatFor(PROJECT).pending).toBeNull();
    expect(orchestratorSeatFor(PROJECT).active?.conversationId).toBe(f.original.conversationId);
    expect(orchestratorSeatFor(PROJECT).history?.at(-1)?.seat.intent.error)
      .toContain("no longer has verified, allowed quota capacity");
  }));
  /* A context rotation's accepted successor waits as the pending intent and
     takes no authority before its launch settles (#4965). A launch that fails
     there leaves the seat with the predecessor under its own epoch. */
  test("a provisional successor rollback is reported once and its failure card stays open until disabled", () => fixture(async f => {
    const { reconcileOrchestratorSeatLaunch } = await import("@/lib/orchestrator/seatCommand");
    const { writeSeatTickSettings } = await import("./seatTickSettings");
    const cwd = path.dirname(f.registryPath);
    let launchId = "";
    f.command.spawn = async body => {
      const { receipt } = await f.registry.beginSpawnRequestAsync({ engine: "claude", cwd,
          clientAttemptId: String(body.clientAttemptId), transport: "structured", accountId: f.account.id,
        explicitProject: PROJECT, role: "orchestrator", launchProfile: emptyLaunchProfile({ cwd, model: "opus", title: "Context rotation fixture" }) });
      launchId = receipt.launchId;
      return { status: 202, body: { ok: true, accepted: true, launched: false, state: "accepted",
        conversationId: receipt.conversationId, launchId } };
    };
    await f.check();
    const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
    const key = orchestratorSeatFor(PROJECT).pending!.intent.clientRequestId;
    expect(key).toStartWith("seat-autorotate-");
    expect(f.active()).toMatchObject({ conversationId: f.original.conversationId, seatEpoch: f.original.seatEpoch });
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    expect(f.reports()).toHaveLength(0); expect(f.cards()).toHaveLength(0);
    const privatePath = path.join(process.env.HOME!, "private", "launch-fixture.txt");
    expect(f.registry.failSpawn(launchId, `fixture asynchronous launch failure ${privatePath}`)).toBe(true);
    f.advance(1); await reconcileOrchestratorSeatLaunch(PROJECT, f.command);
    expect(orchestratorSeatFor(PROJECT)).toMatchObject({ pending: null, active: { conversationId: f.original.conversationId, seatEpoch: f.original.seatEpoch } });
    await f.check(); await f.check();
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("failed"); expect(f.cards()).toHaveLength(1); expect(f.cards()[0]!.status).toBe("inbox");
    expect(f.reports().map(r => r.class)).toEqual(["failed"]);
    expect(f.reports()[0]!.body).not.toContain(privatePath);
    writeSeatTickSettings(PROJECT, { ...f.settings(), autoRotate: { ...f.settings().autoRotate!, enabled: false } });
    await f.check(); await f.check(); expect(f.cards()[0]!.status).toBe("done");
  }));
  test("a manual rotation winning between decision and command supersedes the automatic attempt", () => fixture(async f => {
    f.rig.deps.seatAutoRotation = { rotate: async (body, _deps, actor, admission) => {
      await f.rotate({ project: PROJECT, clientRequestId: "manual_rotation_fixture", handoffNotes: "operator requested" }, f.command);
      return f.rotate(body, f.command, actor, admission);
    } };
    await f.check(); expect(f.spawns).toHaveLength(1); expect(f.state().autoRotation?.lastAttempt?.state).toBe("superseded");
    expect(f.cards()).toHaveLength(0); expect(f.reports()).toHaveLength(0);
  }));
  test("an update-held launch replays its own pending intent and key at the next safe check", () => fixture(async f => {
    const spawn = f.command.spawn;
    let held = true;
    const keys: unknown[] = [];
    f.command.spawn = async (...args) => {
      keys.push(args[0].clientAttemptId);
      if (held) return { status: 409, body: { code: "AUTO_UPDATE_DRAIN", error: "fixture update hold" } };
      return spawn(...args);
    };
    await f.check();
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.cards()).toHaveLength(0); expect(f.reports()).toHaveLength(0);
    f.advance(5); held = false; await f.check();
    expect(keys).toHaveLength(2); expect(keys[1]).toBe(keys[0]);
    expect(f.spawns).toHaveLength(1); expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
    expect(f.cards()).toHaveLength(1); expect(f.reports()).toHaveLength(1);
  }));
  test.each(["busy", "unknown"] as const)("an update-held attempt waits on stalled/%s before replay", turnState => fixture(async f => {
    const spawn = f.command.spawn;
    f.command.spawn = async () => ({ status: 409, body: { code: "AUTO_UPDATE_DRAIN", error: "fixture update hold" } });
    await f.check();
    const key = f.state().autoRotation!.lastAttempt!.id;
    f.command.spawn = spawn; f.turn(true);
    f.rig.deps.sources!.liveness = async () => [{ conversationId: f.original.conversationId, lifecycle: "stalled", reason: "host_alive_transcript_silent", turnState } as AgentLivenessRecord];
    await f.check();
    expect(f.spawns).toHaveLength(0); expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.state().autoRotation?.lastAttempt).toMatchObject({ id: key, state: "pending" });
    f.turn(false); await f.check();
    expect(f.spawns).toHaveLength(1); expect(f.state().autoRotation?.lastAttempt).toMatchObject({ id: key, state: "rotated" });
  }));
  test("positive idle liveness corrects a stale busy registry turn at admission", () => fixture(async f => {
    f.turn(true);
    f.rig.deps.sources!.liveness = async () => [{ conversationId: f.original.conversationId, lifecycle: "waiting", reason: "host_alive_turn_idle", turnState: "idle" } as AgentLivenessRecord];
    await f.check();
    expect(f.spawns).toHaveLength(1); expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
  }));
  /* #5490: the launch is accepted and only waits for the incumbent's turn, so
     calling it failed announced a failure, spent an hour and reset the count. */
  test.each(["commits", "fails"] as const)("a turn change after launch reconciles the same automatic attempt after restart, and it %s", outcome => fixture(async f => {
    // The seat being replaced is itself the second automatic replacement in a row that did no work.
    writeSeatTickState(PROJECT, { ...f.state(), autoRotation: { compactionPoint: { model: "opus", tokens: 750_000, at: AT }, tenure: { conversationId: f.original.conversationId!, startTokens: 700_000, idleReplacements: 2 } } });
    const spawn = f.command.spawn;
    f.command.spawn = async (...args) => { const result = await spawn(...args); f.turn(true); return result; };
    await f.check();
    const attempt = f.state().autoRotation!.lastAttempt!;
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(attempt).toMatchObject({ state: "pending", idleReplacements: 3 }); expect(attempt.error).toBeUndefined();
    // Checks of a fresh controller while the turn runs: nothing launched, nothing said.
    const restarted = () => runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } });
    f.advance(5); await restarted();
    expect(f.state().autoRotation!.lastAttempt).toMatchObject({ id: attempt.id, state: "pending" });
    expect({ spawns: f.spawns.length, reports: f.reports().length, cards: f.cards().length }).toEqual({ spawns: 1, reports: 0, cards: 0 });
    if (outcome === "fails") {
      const { failOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
      failOrchestratorSeatIntent(PROJECT, orchestratorSeatFor(PROJECT).pending!.intent.clientRequestId, "fixture launch died", new Date(f.now()).toISOString());
      f.advance(5); f.turn(false); await restarted();
      expect(f.state().autoRotation!.lastAttempt).toMatchObject({ id: attempt.id, state: "failed", error: "fixture launch died" });
      expect(f.reports().map(report => report.class)).toEqual(["failed"]);
      f.advance(5); expect((await restarted())?.detail).toContain("cooldown"); expect(f.spawns).toHaveLength(1);
      return;
    }
    f.advance(5); f.turn(false); await restarted();
    expect(f.spawns).toHaveLength(1);
    expect(f.active().predecessorConversationId).toBe(f.original.conversationId);
    expect(f.state().autoRotation!.lastAttempt).toMatchObject({ id: attempt.id, state: "rotated", successorConversationId: f.active().conversationId });
    expect(f.reports().map(report => report.class)).toEqual(["status"]); expect(f.cards().map(card => card.status)).toEqual(["done"]);
    // The successor carries the count and owes no hour: at its trigger it is paused, not cooling down.
    f.appendUsage(700_000, f.active().path!);
    f.registry.reconcileConversations([{ engine: "claude", path: f.active().path!, accountId: f.account.id, launchProfile: emptyLaunchProfile({ cwd: f.account.home, model: "opus", title: "Rotation fixture seat" }),
      turn: { state: "idle", source: "assistant", terminalAt: new Date(f.now()).toISOString() }, observedAt: new Date(f.now()).toISOString() }]);
    f.advance(5); const next = await restarted();
    expect(f.state().autoRotation!.tenure).toMatchObject({ conversationId: f.active().conversationId, idleReplacements: 3 });
    expect(next?.detail).toContain("paused"); expect(next?.detail).not.toContain("cooldown");
  }));
  test("panel reconciliation during spawn preserves a predecessor that started a turn", () => fixture(async f => {
    const { reconcileOrchestratorSeatLaunch } = await import("@/lib/orchestrator/seatCommand");
    const spawn = f.command.spawn;
    f.command.spawn = async (...args) => {
      const result = await spawn(...args);
      f.turn(true);
      f.command.launchSettlement = () => ({ kind: "settled", conversationId: String(result.body.conversationId), path: String(result.body.path), launchId: null });
      await reconcileOrchestratorSeatLaunch(PROJECT, f.command);
      expect(f.active().conversationId).toBe(f.original.conversationId);
      return result;
    };
    await f.check();
    expect(f.active().conversationId).toBe(f.original.conversationId);
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending");
    expect(f.reports()).toHaveLength(0);
    await f.check(); expect(f.spawns).toHaveLength(1); expect(f.reports()).toHaveLength(0);
  }));
  test.each(["busy", "unknown", "idle"] as const)("a fresh process reconciles a lost automatic request with a %s predecessor", state => fixture(async f => {
    const spawnSuccessor = f.command.spawn;
    let settled!: Record<string, unknown>;
    let resume!: () => void;
    let ready!: () => void;
    const launched = new Promise<void>(resolve => { ready = resolve; });
    const lostAnswer = new Promise<void>(resolve => { resume = resolve; });
    f.command.spawn = async (...args) => {
      const result = await spawnSuccessor(...args);
      settled = result.body;
      ready();
      await lostAnswer;
      return result;
    };
    // Leave only the pending checkpoint on disk, as with a request lost at launch.
    let loseOutcome = state !== "idle";
    f.rig.deps.writeState = (project, row) => {
      if (loseOutcome && row.autoRotation?.lastAttempt?.state === "rotated") { loseOutcome = false; throw new Error("fixture lost outcome checkpoint"); }
      writeSeatTickState(project, row);
    };
    const checking = f.check();
    await launched;
    try {
      f.turn(state === "unknown" ? "unknown" : state === "busy");
      const child = spawn(process.execPath, ["-e", `
        const { AgentRegistry, setAgentRegistryForTests } = await import("./src/lib/agent/registry");
        const { reconcileOrchestratorSeatLaunch, productionSeatCommandDependencies } = await import("./src/lib/orchestrator/seatCommand");
        setAgentRegistryForTests(new AgentRegistry(process.env.FIXTURE_REGISTRY, undefined, undefined, { sqliteMode: "sqlite" }));
        const result = JSON.parse(process.env.FIXTURE_SETTLEMENT);
        await reconcileOrchestratorSeatLaunch("viewer", { ...productionSeatCommandDependencies,
          now: () => process.env.FIXTURE_AT,
          launchSettlement: () => ({ kind: "settled", conversationId: result.conversationId, path: result.path, launchId: null }) });
      `], { cwd: process.cwd(), env: { ...process.env, FIXTURE_REGISTRY: f.registryPath, FIXTURE_SETTLEMENT: JSON.stringify(settled), FIXTURE_AT: AT }, stdio: ["ignore", "pipe", "pipe"] });
      const errors: Buffer[] = [];
      child.stdout!.resume(); child.stderr!.on("data", data => errors.push(data));
      const exitCode = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
      expect({ exitCode, errors: unexpectedChildErrors(errors) }).toEqual({ exitCode: 0, errors: [] });
      expect(f.active().conversationId).toBe(state === "idle" ? String(settled.conversationId) : f.original.conversationId);
    } finally { resume(); await checking; }
    await runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } });
    expect(f.spawns).toHaveLength(1);
    if (state !== "idle") {
      const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
      // The launch still waits for the turn. Its end seats the same launch, and the first write of that outcome is lost.
      expect(f.state().autoRotation?.lastAttempt?.state).toBe("pending"); expect(f.reports()).toHaveLength(0);
      expect(f.active().conversationId).toBe(f.original.conversationId);
      const key = orchestratorSeatFor(PROJECT).pending!.intent.clientRequestId;
      f.advance(5); f.turn(false); await f.check().catch(() => null);
      expect(loseOutcome).toBe(false);
      expect(f.active().intent.clientRequestId).toBe(key);
      expect(f.active().conversationId).toBe(String(settled.conversationId));
      await f.check();
    }
    expect(f.spawns).toHaveLength(1);
    expect(f.state().autoRotation?.lastAttempt?.state).toBe("rotated");
    expect(f.reports()).toHaveLength(1);
    await f.check(); expect(f.reports()).toHaveLength(1);
  }));
  test.each([
    ["turn", "rotated"], ["turn", "failed"], ["update", "rotated"], ["update", "failed"],
  ] as const)("a %s-held attempt executed after an hour and %s: only a failure holds the cooldown, including restart", (hold, outcome) => fixture(async f => {
    const read = f.rig.deps.sources!.seatContextUsage!;
    const spawnSuccessor = f.command.spawn;
    if (hold === "turn") f.rig.deps.sources!.seatContextUsage = id => { f.turn(true); return read(id); };
    else f.command.spawn = async () => ({ status: 409, body: { code: "AUTO_UPDATE_DRAIN", error: "fixture update hold" } });
    await f.check();
    const attemptId = f.state().autoRotation!.lastAttempt!.id;
    expect(f.spawns).toHaveLength(0);
    f.rig.deps.sources!.seatContextUsage = read;
    f.command.spawn = spawnSuccessor;
    f.advance(65); f.turn(false);
    if (outcome === "failed") f.refuse(500);
    await f.check();
    expect(f.spawns).toHaveLength(1);
    expect(f.state().autoRotation?.lastAttempt).toMatchObject({ id: attemptId, state: outcome, startedAt: new Date(TS + 65 * MINUTE).toISOString() });
    if (outcome === "rotated") {
      const successor = f.active().path!;
      f.appendUsage(720_000, successor);
      f.advance(1); f.turn(false, successor);
    }
    f.advance(5);
    const retryAt = new Date(TS + 125 * MINUTE).toISOString();
    if (outcome === "failed") {
      expect(f.reports()[0]!.body).toContain(retryAt);
      const { seatTickSettingsAnswer, autoRotationFailureAnswer } = await import("./seatTickSettingsAnswer");
      expect(seatTickSettingsAnswer(PROJECT, false, { kind: "gateway", conversationId: null, project: null, seatEpoch: null }).autoRotate?.lastAttempt?.nextAttemptAt).toBe(retryAt);
      expect(autoRotationFailureAnswer(PROJECT).lastAttempt?.nextAttemptAt).toBe(retryAt);
    }
    const child = spawn(process.execPath, ["-e", `
      const { readSeatTickState } = await import("./src/lib/monitor/seatTickState");
      const { autoRotationStep } = await import("./src/lib/monitor/seatAutoRotation");
      const { orchestratorSeatFor } = await import("./src/lib/orchestrator/seats");
      const { readSeatTickSettings, effectiveSeatTickSettings } = await import("./src/lib/monitor/seatTickSettings");
      const now = Number(process.env.FIXTURE_NOW);
      const seat = orchestratorSeatFor("viewer").active;
      const decision = autoRotationStep({ settings: effectiveSeatTickSettings(readSeatTickSettings("viewer"), now, 3600000),
        seat: { ...seat, turn: "idle" }, pendingSeat: false, state: readSeatTickState("viewer"),
        usage: { engine: "claude", model: "opus", tokens: 720000, windowTokens: 1000000, estimated: false },
        now, drainHeld: false, authIncidentOpen: false });
      console.log(JSON.stringify({ kind: decision.kind, detail: decision.detail }));
    `], { cwd: process.cwd(), env: { ...process.env, FIXTURE_NOW: String(TS + 70 * MINUTE) }, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout!.on("data", data => stdout.push(data)); child.stderr!.on("data", data => stderr.push(data));
    const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    expect({ code, errors: unexpectedChildErrors(stderr) }).toEqual({ code: 0, errors: [] });
    // #5490: a success leaves the successor, over its own trigger, nothing to wait for.
    expect(JSON.parse(Buffer.concat(stdout).toString())).toEqual(outcome === "failed"
      ? { kind: "wait", detail: `cooldown until ${retryAt}` } : { kind: "rotate", detail: "context threshold reached at an idle point" });
    await runSeatTickCheck(PROJECT, { ...f.rig.deps, sources: { ...f.rig.deps.sources! } });
    expect(f.spawns).toHaveLength(outcome === "failed" ? 1 : 2);
    if (outcome === "rotated") return;
    f.advance(54); await f.check(); expect(f.spawns).toHaveLength(1);
    f.advance(1); await f.check(); expect(f.spawns).toHaveLength(2);
  }));
});

test("a new terminal child wakes an idle seat on its first check despite a recent wake (#2346)", async () => {
  for (const checkMinutes of [5, 1]) {
    const f = childFixture("first-check");
    let clock = f.now;
    const child = f.spawn({ title: "worker", turn: "busy", host: "live" });
    f.seed({ lastWakeAt: new Date(clock + MINUTE).toISOString() });
    clock += 2 * MINUTE;
    finishIdleWorker(f, child, clock);
    const finishedAt = clock;
    clock += (checkMinutes === 5 ? 3 : 1) * MINUTE;
    const rig = idleWakeRig(f, () => clock);
    rig.deps.policy = { ...DEFAULT_SEAT_TICK_POLICY, checkIntervalMs: checkMinutes * MINUTE };
    const record = await runSeatTickCheck(f.project, rig.deps);
    expect(record!.verdict).toBe("wake");
    expect(record!.reasons).toContain("child-terminal");
    expect(clock - finishedAt).toBeLessThanOrEqual(checkMinutes * MINUTE);
    expect(f.acknowledged()).toEqual([child.id]);
    clock += checkMinutes * MINUTE;
    expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).not.toContain("child-terminal");
  }
});


test("an idle seat keeps its five-minute cadence for unchanged running children and lanes (#2346)", async () => {
  for (const work of ["child", "lane"] as const) {
    const f = childFixture(`cadence-${work}`);
    let clock = f.now;
    const child = work === "child" ? f.spawn({ title: "worker", turn: "busy", host: "live" }) : null;
    f.seed();
    const rig = idleWakeRig(f, () => clock);
    if (child) rig.deps.sources!.liveness = async ({ conversationId }) => conversationId === child.id
      ? [{ conversationId, lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" } as never] : [];
    else rig.deps.sources!.pipelines = () => [pipelineRecord({ id: "running-lane", project: f.project,
      state: "running", createdAt: new Date(f.now - MINUTE).toISOString(), movedAt: null })] as never;
    for (let check = 0; check < 6; check++) {
      const record = await runSeatTickCheck(f.project, rig.deps);
      expect(record!.verdict).toBe("wake");
      expect(record!.reasons).toContain("interval");
      expect(rig.sent.at(-1)!.text).toContain(work === "child" ? "worker" : "running-lane");
      expect(f.row().outstandingWake).toBeNull();
      clock += 5 * MINUTE;
    }
    expect(rig.cards.filter(entry => entry.card.kind === "retry-guard")).toEqual([]);
    expect(f.acknowledged()).toEqual([]);
  }
});


test("quiet unparented and cold-inbox work explains interval eligibility in settings and the board (#2346)", async () => {
  const { seatTickSettingsAnswer } = await import("./seatTickSettingsAnswer");
  for (const work of ["unparented", "inbox"] as const) {
    const f = childFixture(`excluded-${work}`);
    const clock = f.now;
    if (work === "unparented") f.spawn({ title: "unparented worker", turn: "busy", host: "live", parent: null });
    f.seed();
    const rig = idleWakeRig(f, () => clock);
    const settings = { ...defaultSeatTickSettings(f.project), wakeIntervalMinutes: 5, reason: "work check", updatedAt: new Date(clock).toISOString() };
    rig.deps.sources!.settings = () => settings;
    if (work === "inbox") rig.deps.sources!.tasks = () => [{ id: "cold-card", project: f.project, status: "inbox",
      text: "operator triage", placement: "unplaced", assignments: [], createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString() }] as never;
    const record = await runSeatTickCheck(f.project, rig.deps);
    expect(record!.verdict).toBe("quiet");
    expect(rig.sent).toEqual([]);
    expect(record!.detail).toContain("no eligible interval agenda");
    const answer = seatTickSettingsAnswer(f.project, false, { kind: "operator" } as never, {
      now: () => clock, settings: () => settings, readState: () => f.row(), records: () => rig.journal,
      policy: () => DEFAULT_SEAT_TICK_POLICY,
    });
    expect(JSON.stringify(answer)).toContain("unparented workers");
    expect(answer.cardText).toMatch(/unparented workers|без батьківського зв’язку/);
  }
});


test("a read and acted-on child is described by delivered-wake acknowledgement (#2346)", async () => {
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const f = childFixture("handled-outcome");
  let clock = f.now;
  const child = f.spawn({ title: "worker", turn: "busy", host: "live" });
  clock += MINUTE;
  finishIdleWorker(f, child, clock);
  f.seed();
  setAgentRegistryForTests(f.registry);
  fs.writeFileSync(child.path, JSON.stringify({ type: "assistant", timestamp: new Date(clock).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "Final: review passed." }] } }) + "\n");
  const binding = viewerMcpBindings(undefined, undefined, {
    selectedContext: {
      selectedConversation: () => ({ resolve: () => ({ conversationId: child.id,
        engine: "claude", path: child.path, project: f.project }) }),
      pathAllowed: (candidate: string) => candidate === child.path,
    },
    pinnedTranscript: (candidate: string) => {
      expect(candidate).toBe(child.path);
      const descriptor = fs.openSync(candidate, "r");
      return { descriptor, stat: fs.fstatSync(descriptor), rootName: "claude-projects",
        root: SESSIONS, sameIdentity: () => true };
    },
  } as never);
  const page = await binding.conversation_messages({ conversationId: child.id, roles: ["assistant"] });
  expect(JSON.stringify(page.records)).toContain("Final: review passed.");
  f.spawn({ title: "follow-up after passing review", turn: "busy", host: "live" });
  expect(f.acknowledged()).toEqual([]);
  const rig = idleWakeRig(f, () => clock);
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).toContain("child-terminal");
  expect(f.acknowledged()).toContain(child.id);
  clock += 5 * MINUTE;
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).not.toContain("child-terminal");
});


test("a deploy admitted before a lost reply still wakes its idle seat exactly once (#2346)", async () => {
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const { seatDeploymentsFor } = await import("@/lib/orchestrator/seatDeployments");
  const f = childFixture("lost-deploy-reply");
  let clock = f.now;
  f.seed();
  const rig = idleWakeRig(f, () => clock);
  const revision = "a".repeat(40);
  const key = `lost-reply-${crypto.randomUUID()}`;
  let admissions = 0, reconciliations = 0;
  const status = { deploymentId: `deploy-${crypto.randomUUID()}`, idempotencyKey: key,
    requestedRevision: revision, revision, phase: "building", terminal: false,
    error: null, updatedAt: new Date(clock).toISOString() };
  const binding = viewerMcpBindings(undefined, { post: async (path: string, body: unknown) => {
    // The lost admission is settled once by a read-only reconciliation under its own key (#4014).
    if (path === "/api/runtime/deployments") admissions++;
    else {
      expect({ path, body }).toEqual({ path: "/api/runtime/deployments/reconcile", body: { revision, idempotencyKey: key, reconcileOnly: true } });
      reconciliations++;
    }
    throw new Error("Viewer control did not reconnect after 2 attempts");
  } }, {
    callerAttribution: () => ({ kind: "manager", conversationId: f.seat.conversationId, role: null }),
    callerProject: () => f.project, viewerProjects: () => [f.project],
    authorizedSeats: () => [{ ...f.seat, project: f.project }],
  } as never);
  await expect(binding.deploy_exact_sha({ revision, clientRequestId: key })).rejects.toThrow("Viewer control did not reconnect");
  status.phase = "succeeded";
  status.terminal = true;
  clock += MINUTE;
  rig.deps.sources!.seatDeployments = seatDeploymentsFor;
  rig.deps.sources!.deployment = () => ({ state: "ok", value: status }) as never;
  // The seat check recovers the admission by its original key.
  rig.deps.sources!.deploymentByKey = async originalKey => {
    expect(originalKey).toBe(key);
    return status as never;
  };
  const record = await runSeatTickCheck(f.project, rig.deps);
  expect(record!.reasons).toContain("deploy-settled");
  expect(rig.sent).toHaveLength(1);
  clock += 5 * MINUTE;
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).not.toContain("deploy-settled");
  expect(rig.sent).toHaveLength(1);
  expect({ admissions, reconciliations }).toEqual({ admissions: 1, reconciliations: 1 });
});


test("a matching busy deploy records its seat and delivers the deploy-settled wake once", async () => {
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const { seatDeploymentsFor } = await import("@/lib/orchestrator/seatDeployments");
  const f = childFixture("matching-busy-deploy");
  let clock = f.now;
  f.seed();
  const rig = idleWakeRig(f, () => clock);
  const revision = "e".repeat(40);
  const status = { deploymentId: "same-sha-building", revision, phase: "building", terminal: false,
    error: null, updatedAt: new Date(clock).toISOString() };
  const binding = viewerMcpBindings(undefined, { post: async () => ({
    state: "busy", deploymentId: status.deploymentId, revision,
  }) }, {
    callerAttribution: () => ({ kind: "manager", conversationId: f.seat.conversationId, role: null }),
    callerProject: () => f.project, viewerProjects: () => [f.project],
    authorizedSeats: () => [{ ...f.seat, project: f.project }],
  } as never);
  expect(await binding.deploy_exact_sha({ revision, clientRequestId: "join-same-sha" }))
    .toMatchObject({ state: "accepted", deploymentId: status.deploymentId, wakeOnSettle: true });
  rig.deps.sources!.seatDeployments = seatDeploymentsFor;
  rig.deps.sources!.deployment = () => ({ state: "ok", value: status }) as never;
  status.phase = "succeeded";
  status.terminal = true;
  clock += MINUTE;
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).toContain("deploy-settled");
  expect(rig.sent).toHaveLength(1);
  clock += 5 * MINUTE;
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).not.toContain("deploy-settled");
  expect(rig.sent).toHaveLength(1);
});

test("a fresh controller recovers pending original-key deployments without borrowing another admission (#2346)", async () => {
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const { seatDeploymentsFor } = await import("@/lib/orchestrator/seatDeployments");
  for (const reply of ["lost", "busy", "refused"] as const) {
    const f = childFixture(`pending-deploy-${reply}`);
    let clock = f.now;
    f.seed();
    idleWakeRig(f, () => clock);
    const revision = "b".repeat(40);
    const key = `pending-${crypto.randomUUID()}`;
    const status = { deploymentId: `deploy-${crypto.randomUUID()}`, idempotencyKey: key,
      requestedRevision: revision, revision, phase: "succeeded", terminal: true,
      error: null, updatedAt: new Date(clock).toISOString() };
    let admissions = 0;
    const settlements: unknown[] = [];
    const binding = viewerMcpBindings(undefined, { post: async (path: string, body: unknown) => {
      if (path === "/api/runtime/deployments") admissions++;
      else settlements.push({ path, body });
      if (reply === "lost") throw new Error("Viewer control did not reconnect");
      return { state: reply, deploymentId: status.deploymentId, revision: reply === "busy" ? "c".repeat(40) : revision };
    } }, {
      callerAttribution: () => ({ kind: "manager", conversationId: f.seat.conversationId, role: null }),
      callerProject: () => f.project, viewerProjects: () => [f.project],
      authorizedSeats: () => [{ ...f.seat, project: f.project }],
      findDeploymentByIdempotencyKey: async () => { throw new Error("lookup unavailable"); },
    } as never);
    if (reply === "lost") await expect(binding.deploy_exact_sha({ revision, clientRequestId: key })).rejects.toThrow("did not reconnect");
    else expect((await binding.deploy_exact_sha({ revision, clientRequestId: key })).wakeOnSettle).toBe(false);
    expect(seatDeploymentsFor(f.seat.conversationId)).toEqual([]);
    const fresh = idleWakeRig(f, () => clock);
    fresh.deps.sources!.seatDeployments = seatDeploymentsFor;
    fresh.deps.sources!.deployment = () => ({ state: "ok", value: status }) as never;
    for (const lookup of ["unavailable", "unknown", "different-key", "different-sha", "accepted"] as const) {
      fresh.deps.sources!.deploymentByKey = async originalKey => {
        expect(originalKey).toBe(key);
        if (lookup === "unavailable") throw new Error("ledger offline");
        if (lookup === "unknown") return null;
        return { ...status, idempotencyKey: lookup === "different-key" ? "another-request" : key,
          requestedRevision: lookup === "different-sha" ? "c".repeat(40) : revision } as never;
      };
      const result = await runSeatTickCheck(f.project, fresh.deps);
      if (reply === "lost" && lookup === "accepted") expect(result!.reasons).toContain("deploy-settled");
      else expect(result!.reasons).not.toContain("deploy-settled");
      clock += 5 * MINUTE;
    }
    const other = childFixture("foreign-seat");
    other.seed();
    const foreign = idleWakeRig(other, () => clock);
    foreign.deps.sources!.seatDeployments = seatDeploymentsFor;
    foreign.deps.sources!.deploymentByKey = async () => status as never;
    foreign.deps.sources!.deployment = () => ({ state: "ok", value: status }) as never;
    expect((await runSeatTickCheck(other.project, foreign.deps))!.reasons).not.toContain("deploy-settled");
    const restarted = idleWakeRig(f, () => clock);
    restarted.deps.sources!.seatDeployments = seatDeploymentsFor;
    restarted.deps.sources!.deploymentByKey = async () => status as never;
    restarted.deps.sources!.deployment = () => ({ state: "ok", value: status }) as never;
    expect((await runSeatTickCheck(f.project, restarted.deps))!.reasons).not.toContain("deploy-settled");
    expect(f.row().announcedDeploys ?? []).toEqual(reply === "lost" ? [status.deploymentId] : []);
    expect(fresh.sent).toHaveLength(reply === "lost" ? 1 : 0);
    expect(admissions).toBe(1);
    // Only a lost reply is asked about again, and that request can never admit a deployment.
    expect(settlements).toEqual(reply === "lost"
      ? [{ path: "/api/runtime/deployments/reconcile", body: { revision, idempotencyKey: key, reconcileOnly: true } }] : []);
  }
});


test("the independent timer delivers a finished child while the seat has no operator turns (#2346)", async () => {
  const { seatTickIdle } = await import("./seatTickController");
  const f = childFixture("idle-timer");
  let clock = f.now;
  const child = f.spawn({ title: "worker", turn: "busy", host: "live" });
  f.seed();
  const rig = idleWakeRig(f, () => clock);
  rig.deps.sources!.activeSeats = () => [f.project];
  rig.deps.ownsTraffic = () => true;
  rig.deps.recordSuccessions = () => [];
  rig.deps.sources!.liveness = async ({ conversationId }) => conversationId === child.id
    ? [{ conversationId, lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" } as never] : [];
  let callback!: () => void;
  let interval = 0;
  const drainSweep = async () => {
    for (let count = 0; !seatTickIdle() && count < 1000; count++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(seatTickIdle()).toBe(true);
  };
  expect(startSeatTick({ policy: DEFAULT_SEAT_TICK_POLICY, recordSuccessions: () => [],
    handoffHeld: () => false, drainHeld: () => false,
    scheduleInterval: (run, delay) => { callback = run; interval = delay; return setInterval(() => {}, 1_000_000_000); },
    sweep: () => reconcileSeatTick(rig.deps), log: () => {},
  })).toBe(true);
  await drainSweep();
  expect(rig.sent).toHaveLength(1);
  const wakeAt = clock;
  clock += MINUTE;
  finishIdleWorker(f, child, clock);
  clock = wakeAt + interval;
  callback();
  await drainSweep();
  expect(rig.sent).toHaveLength(2);
  expect(rig.journal.at(-1)!.reasons).toContain("child-terminal");
});


test("delivered task obligations cannot hide a running child's recurring interval (#2346)", async () => {
  const f = childFixture("mixed-cadence");
  let clock = f.now;
  const child = f.spawn({ title: "worker", turn: "busy", host: "live" });
  f.seed();
  const rig = idleWakeRig(f, () => clock);
  rig.deps.sources!.liveness = async ({ conversationId }) => conversationId === child.id
    ? [{ conversationId, lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" } as never] : [];
  rig.deps.sources!.tasks = () => [{ id: "assigned-card", project: f.project, status: "assigned", text: "ready work",
    placement: "unplaced", assignments: [], createdAt: new Date(f.now).toISOString(), updatedAt: new Date(f.now).toISOString() }] as never;
  expect((await runSeatTickCheck(f.project, rig.deps))!.reasons).toContain("unstarted-task");
  for (let check = 0; check < 5; check++) {
    clock += 5 * MINUTE;
    const record = await runSeatTickCheck(f.project, rig.deps);
    expect(record!.reasons).toEqual(["interval"]);
    expect(rig.sent.at(-1)!.text).toContain("worker");
    expect(agendaOf(rig.sent.at(-1)!.text).join("\n")).not.toContain("assigned-card");
  }
});


test("recurring lane reminders leave room for lanes not yet shown (#2346)", async () => {
  const f = childFixture("cadence-pages");
  let clock = f.now;
  f.seed();
  const rig = idleWakeRig(f, () => clock);
  const lanes = Array.from({ length: 7 }, (_, i) => pipelineRecord({ id: `live-lane-${i}`, project: f.project,
    state: "running", createdAt: new Date(f.now - MINUTE).toISOString(), movedAt: null }));
  rig.deps.sources!.pipelines = () => lanes as never;
  const shown = new Set<string>();
  for (let check = 0; check < 2; check++) {
    const record = await runSeatTickCheck(f.project, rig.deps);
    expect(record!.reasons).toEqual(["interval"]);
    for (const item of agendaOf(rig.sent.at(-1)!.text)) {
      const id = /\[pipeline\] (\S+)/.exec(item)?.[1];
      if (id) shown.add(id);
    }
    clock += 5 * MINUTE;
  }
  expect(shown).toEqual(new Set(lanes.map(lane => lane.id)));
});

test("rule outcomes reach the report during a seat check without needing an operator wake", async () => {
  const rig = harness({ pipelines: [] });
  const reported: Array<{ project: string; at: string }> = [];
  rig.deps.sources!.recordRuleReports = (project, at) => { reported.push({ project, at }); };
  await runSeatTickCheck(PROJECT, rig.deps);
  expect(reported).toEqual([{ project: PROJECT, at: new Date(NOW).toISOString() }]);
});


test.each(["closed-idle", "newer-turn", "newer-provider", "newer-prompt", "unowned-gap", "owner-mismatch", "epoch-mismatch", "cursor-ahead", "sequence-gap", "unreadable-ledger", "unknown-owner"] as const)(
  "a recovered idle writer wakes its settled deploy before timeout and once across controller restart: %s", async control => {
    const f = childFixture("recovered-deploy-seat");
    const { claudeProjectRoots } = await import("@/lib/accounts/claude");
    const isolatedRoots = [SANDBOX, path.dirname(RESTORE.HOME!)];
    const scannerRoot = claudeProjectRoots().find(root => isolatedRoots.some(isolated => root.startsWith(isolated + path.sep)));
    expect(scannerRoot).toBeDefined();
    const seatPath = path.join(scannerRoot!, path.basename(f.dir), `${crypto.randomUUID()}.jsonl`);
    fs.mkdirSync(path.dirname(seatPath), { recursive: true });
    const rooted = f.registry.ensureConversation("claude", seatPath, null);
    f.seat = { conversationId: rooted.id, seatEpoch: 7, path: seatPath };
    f.seed({ lastWakeAt: ago(f, 6) });
    setAgentRegistryForTests(f.registry);
    const { livenessProbe } = await import("@/lib/agent/accountLiveness");
    const startIdentity = livenessProbe().processIdentity(process.pid);
    expect(startIdentity).not.toBeNull();
    const sessionId = f.registry.conversation(f.seat.conversationId as never)!.generations.at(-1)!.id;
    // The entire gap must predate the recovered writer. A timestamp relative
    // to the current test crosses its birth when earlier cases take 100s.
    const { processLaunchedAt } = await import("@/lib/runtime/liveness");
    const startedAt = processLaunchedAt(startIdentity);
    expect(startedAt).not.toBeNull();
    const at = new Date(startedAt! - MINUTE).toISOString();
    fs.writeFileSync(f.seat.path!, [
      { type: "assistant", uuid: "deploy-call", timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", id: "deploy-tool", name: "create_pipeline", input: {} }] } },
      { type: "user", uuid: "deploy-result", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "deploy-tool", content: "x".repeat(150 * 1024) }] } },
      // The predecessor stopped journaling; native frames continued before recovery.
      { type: "attachment", uuid: "deploy-gap-attachment", parentUuid: "deploy-result", timestamp: new Date(Date.parse(at) + 1).toISOString(), attachment: { type: "total_tokens_reminder" } },
      { type: "assistant", uuid: "deploy-gap-thinking", parentUuid: "deploy-gap-attachment", timestamp: new Date(Date.parse(at) + 2_000).toISOString(), message: { role: "assistant", content: [{ type: "thinking", thinking: "continue" }] } },
      { type: "assistant", uuid: "deploy-gap-call", parentUuid: "deploy-gap-thinking", timestamp: new Date(Date.parse(at) + 19_000).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "deploy-tool-two", name: "create_pipeline", input: {} }] } },
      { type: "user", uuid: "deploy-gap-result", parentUuid: "deploy-gap-call", timestamp: new Date(Date.parse(at) + 20_000).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "deploy-tool-two", content: "created" }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    f.registry.reconcileConversations([{ engine: "claude", path: f.seat.path!, accountId: null, launchProfile: emptyLaunchProfile({ cwd: f.cwd, title: "seat" }),
      turn: { state: "busy", source: "assistant", terminalAt: null }, observedAt: at }]);
    f.registry.upsert({
      key: { engine: "claude", sessionId }, artifactPath: f.seat.path!, cwd: f.cwd, accountId: null,
      status: "idle", host: null, claimEpoch: 3,
      claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity })}`, pendingAction: null,
      structuredHost: { kind: "claude-broker", endpoint: "fixture:seat", process: { pid: process.pid, startIdentity },
        writerClaimEpoch: 3, eventCursor: 5, protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    });
    const ledger = new FileRuntimeEventStore(statePath("structured-host-events"));
    ledger.append(sessionId, { kind: "turn-started", turnId: "old-turn", seq: 1 });
    ledger.append(sessionId, { kind: "item", turnId: "old-turn", phase: "completed", item: { type: "assistant", uuid: "deploy-call", timestamp: at }, seq: 2 });
    ledger.append(sessionId, { kind: "item", turnId: "old-turn", phase: "completed", item: { type: "user", uuid: "deploy-result", timestamp: at }, seq: 3 });
    ledger.append(sessionId, { kind: "turn-ended", turnId: "old-turn", status: "error", seq: 4 });
    ledger.append(sessionId, { kind: "session-status", status: "idle", seq: 5 });
    const entry = structuredClone(Object.values(f.registry.readOnlySnapshot().entries).find(row => row.artifactPath === f.seat.path)!);
    // Mutate through the actual registry so source gathering observes the fence.
    if (control === "newer-turn") { ledger.append(sessionId, { kind: "turn-started", turnId: "new-turn", seq: 6 }); entry!.structuredHost!.eventCursor = 6; }
    if (control === "newer-provider" || control === "newer-prompt") fs.appendFileSync(f.seat.path!, JSON.stringify({
      type: control === "newer-provider" ? "assistant" : "user", uuid: "later-work", parentUuid: "deploy-gap-result", timestamp: ago(f, 1),
      message: { role: control === "newer-provider" ? "assistant" : "user", content: [{ type: "text", text: "continue" }] },
    }) + "\n");
    if (control === "unowned-gap") fs.writeFileSync(f.seat.path!, fs.readFileSync(f.seat.path!, "utf8").replace('"parentUuid":"deploy-gap-thinking"', '"parentUuid":"other-turn"'));
    if (control === "owner-mismatch") entry!.claimOwner = `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: "old-writer" })}`;
    if (control === "epoch-mismatch") entry!.structuredHost!.writerClaimEpoch = 2;
    if (control === "cursor-ahead") entry!.structuredHost!.eventCursor = 6;
    if (control === "unknown-owner") entry!.claimOwner = `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`;
    const ledgerPath = statePath("structured-host-events", `${encodeURIComponent(sessionId)}.jsonl`);
    if (control === "sequence-gap") fs.writeFileSync(ledgerPath, fs.readFileSync(ledgerPath, "utf8").replace('"seq":3', '"seq":9'));
    if (control === "unreadable-ledger") fs.appendFileSync(ledgerPath, "invalid-record\n");
    if (control !== "closed-idle") f.registry.upsert(entry!);
    const { defaultSeatTickSources } = await import("./seatTickSources");
    const production = defaultSeatTickSources();
    const activity = await production.liveness({ reconcileStructuredIdle: true, conversationId: f.seat.conversationId,
      stallAfterMs: DEFAULT_SEAT_TICK_POLICY.stallAfterMs, limit: 1 });
    expect(activity).toHaveLength(1);
    expect(activity[0]!.turnState).toBe(control === "closed-idle" ? "idle" : "busy");
    const deploys = { seatDeployments: [{ deploymentId: "deploy-recovered", conversationId: f.seat.conversationId }],
      deployments: { "deploy-recovered": { phase: "succeeded", terminal: true, revision: "abcdef1234" } } };
    const rig = () => {
      const r = childRig(f, deploys);
      r.deps.sources!.seatDeployments = () => [{ ...deploys.seatDeployments[0]!, project: f.project, revision: "abcdef1234", requestedAt: ago(f, 10) }];
      r.deps.sources!.deployment = () => ({ state: "ok", value: { deploymentId: "deploy-recovered", error: null, updatedAt: ago(f, 2), ...deploys.deployments["deploy-recovered"] } }) as never;
      // A fresh source/controller reads the persisted gap and wake accounting.
      r.deps.sources!.liveness = defaultSeatTickSources().liveness;
      return r;
    };
    const first = rig();
    const result = await runSeatTickCheck(f.project, first.deps);
    if (control !== "closed-idle") {
      expect(result!.verdict).toBe("skipped");
      expect(first.sent).toHaveLength(0);
      expect(f.row().announcedDeploys ?? []).not.toContain("deploy-recovered");
      return;
    }
    expect(result!.verdict).toBe("wake");
    expect(result!.reasons).toContain("deploy-settled");
    expect(first.sent).toHaveLength(1);
    const restarted = rig();
    expect((await runSeatTickCheck(f.project, restarted.deps))!.reasons).not.toContain("deploy-settled");
    expect(restarted.sent).toHaveLength(0);
  },
);


test("a seat check awaits report production and retains the same ordered wake", async () => {
  const baseline = harness({ pipelines: OPEN_LANE, state: OVERDUE });
  const expected = await runSeatTickCheck(PROJECT, baseline.deps);
  const rig = harness({ pipelines: OPEN_LANE, state: OVERDUE });
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  rig.deps.sources!.recordRuleReports = async () => { entered(); await held; };
  let settled = false;
  const running = runSeatTickCheck(PROJECT, rig.deps).finally(() => { settled = true; });
  await ready;
  expect(settled).toBe(false);
  expect(rig.sent).toEqual([]);
  release();
  const actual = await running;
  expect({ verdict: actual?.verdict, reasons: actual?.reasons, items: actual?.items, deferred: actual?.deferred })
    .toEqual({ verdict: expected?.verdict, reasons: expected?.reasons, items: expected?.items, deferred: expected?.deferred });
  expect(rig.sent.map(row => row.text)).toEqual(baseline.sent.map(row => row.text));
});

test("an asynchronous report failure leaves the wake unsent and records its cause", async () => {
  const rig = harness({ pipelines: OPEN_LANE, state: OVERDUE });
  rig.deps.sources!.recordRuleReports = async () => { throw new Error("report source refused"); };
  expect(await runSeatTickCheck(PROJECT, rig.deps)).toMatchObject({ verdict: "error", detail: expect.stringContaining("report source refused") });
  expect(rig.sent).toEqual([]);
});


test("a seat replacement during report production fences the original wake", async () => {
  const rig = harness({ pipelines: OPEN_LANE, state: OVERDUE });
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  rig.deps.sources!.recordRuleReports = async () => { entered(); await held; };
  const running = runSeatTickCheck(PROJECT, rig.deps);
  await ready;
  rig.seat = { ...rig.seat!, conversationId: "conversation_replacement", seatEpoch: 8 };
  release();
  await running;
  expect(rig.sent).toEqual([]);
});
