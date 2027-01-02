import { expect, test, runSeatTickCheck, harness, defaultSeatTickSettings, offSettings, NOW, PROJECT, OPEN_LANE, OVERDUE, outstandingWake, RECENT, reconcileSeatTick, startSeatTick, stopSeatTick, DEFAULT_SEAT_TICK_POLICY, spawn, AgentRegistry, path, fs, statePath, SANDBOX, CONVERSATION, SUCCESSOR } from "./seatTickController.fixture";
import { setSystemTime } from "bun:test";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { sendReceiptFor } from "@/lib/runtime/sendSettlement";
import type { DeadlineScheduler } from "@/lib/deadline";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { seatTickList } from "./seatTickSources";
import { outsideSeatTickWork, seatTickWorkDetail } from "./seatTickWork";

function virtualClock() {
  let now = 0, next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const scheduler: DeadlineScheduler = {
    setTimeout: (run, delay) => { const id = ++next; timers.set(id, { at: now + delay, run }); return id; },
    clearTimeout: handle => { timers.delete(handle as number); },
  };
  return { now: () => now, scheduler, timers, advance(delta: number) {
    now += delta;
    for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); }
  } };
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test("an entirely stuck roster reaches all 17 projects within their separate budget envelope", async () => {
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  const projects = Array.from({ length: 17 }, (_, i) => `stuck-project-${String(i).padStart(2, "0")}`);
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [],
    workClock: clock.now, workScheduler: clock.scheduler, workBudgetMs: 75_000,
    curation: null, release: null, maintenance: null });
  rig.deps.sources!.prepareRead = async () => { clock.advance(75_000); return new Promise<void>(() => {}); };
  const records = await reconcileSeatTick(rig.deps, projects);
  expect(records.map(row => row.project)).toEqual(projects);
  expect(records.every(row => row.verdict === "error")).toBe(true);
  expect(rig.journal.map(row => row.project)).toEqual([...projects, ...projects, ...projects]);
  expect(clock.now()).toBe(3 * 17 * 75_000);
  expect(clock.timers.size).toBe(0);
  expect(rig.sent).toHaveLength(0);
});

test("17 projects with five-second loop stalls charge only the stuck project's deadline", async () => {
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  const projects = Array.from({ length: 17 }, (_, i) => `queue-project-${String(i).padStart(2, "0")}`);
  let current = "", entered!: () => void;
  const started: { project: string; at: number }[] = [];
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [],
    workClock: clock.now, workScheduler: clock.scheduler, workBudgetMs: 75_000,
    workStarted: (work: { project: string; started: number }) => {
      current = work.project; started.push({ project: work.project, at: work.started });
    }, curation: null, release: null, maintenance: null });
  rig.deps.sources!.activeSeats = () => projects;
  // prepareRead is reached after opening awaits. On the concurrent baseline,
  // all scopes already exist when these synchronous five-second stalls run.
  rig.deps.sources!.prepareRead = async () => {
    if (seatTickWorkDetail()?.startsWith(`project=${projects[0]};`)) {
      if (started.length % 19 === 1) entered();
      else clock.advance(75_000);
      return new Promise<void>(() => {});
    }
    clock.advance(5_000);
  };
  for (let pass = 0; pass < 3; pass++) {
    const before = clock.now();
    const stuckEntered = new Promise<void>(resolve => { entered = resolve; });
    const sweep = reconcileSeatTick(rig.deps);
    try {
      await stuckEntered;
      await turn();
      const waitingStarts = started.length;
      // Repeated resumes while the last project waits add no check or failure.
      const callbacks = [reconcileSeatTick(rig.deps, [projects[16]!]), reconcileSeatTick(rig.deps, [projects[16]!])];
      await turn();
      const waitingErrors = rig.journal.filter(row => row.verdict === "error").length;
      clock.advance(75_000);
      const records = await sweep;
      await Promise.all(callbacks);
      expect(records).toHaveLength(17);
      expect(records.filter(row => row.verdict === "error").map(row => row.project)).toEqual([projects[0]!]);
      expect(waitingStarts).toBe(pass * 19 + 1);
      expect(waitingErrors).toBe(pass * 3);
      expect(started.slice(pass * 19).map(row => row.project)).toEqual([...projects, projects[0]!, projects[0]!]);
      expect(started[pass * 19 + 1]!.at).toBe(before + 75_000);
      expect(current).toBe(projects[0]!);
      expect(rig.sent).toHaveLength(0);
      expect(clock.timers.size).toBe(0);
    } finally { stopSeatTick(); await sweep; }
  }
  expect([...new Set(rig.cards.filter(row => row.card.kind === "check-errors" && row.card.state === "open").map(row => row.project))]).toEqual([projects[0]!]);
});

test.each([false, true])("queued curation chooses after refreshed projects with its own bound; stuck=%s", async stuck => {
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  const projects = ["curation-project-a", "curation-project-b", "curation-project-c"];
  let choices = 0, choiceRows = 0, entered!: () => void, isCurrent: (() => boolean) | undefined;
  const launched = new Promise<void>(resolve => { entered = resolve; });
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [],
    workClock: clock.now, workScheduler: clock.scheduler, workBudgetMs: 75_000,
    release: null, maintenance: null, curation: {
      reconcile: async () => null,
      launchIfDue: async (input: { sweepIsCurrent?: () => boolean }) => {
        choices++;
        isCurrent = input.sweepIsCurrent;
        choiceRows = rig.journal.length;
        entered();
        return stuck ? new Promise<null>(() => {}) : null;
      },
    } });
  rig.deps.sources!.activeSeats = () => projects;
  const sweep = reconcileSeatTick(rig.deps);
  try {
    await launched;
    if (stuck) clock.advance(75_000);
    const records = await sweep;
    expect(choices).toBe(1);
    expect(choiceRows).toBe(3);
    expect(records.filter(row => row.verdict === "error")).toHaveLength(0);
    expect(clock.timers.size).toBe(0);
    if (stuck) expect(isCurrent!()).toBe(false);
    expect(rig.sent).toHaveLength(0);
  } finally { stopSeatTick(); await sweep; }
});

test("stopping withdraws the queued generation before a replacement starts", async () => {
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  let entered!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const started: string[] = [];
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [],
    workClock: clock.now, workScheduler: clock.scheduler,
    workStarted: (work: { project: string }) => { started.push(work.project); },
    curation: null, release: null, maintenance: null });
  rig.deps.sources!.prepareRead = async () => { entered(); return new Promise<void>(() => {}); };
  const old = reconcileSeatTick(rig.deps, ["generation-a", "generation-b"]);
  await preparing;
  stopSeatTick();
  rig.deps.sources!.prepareRead = async () => {};
  const replacement = reconcileSeatTick(rig.deps, ["replacement"]);
  await Promise.all([old, replacement]);
  expect(started).toEqual(["generation-a", "replacement"]);
  expect(clock.timers.size).toBe(0);
  expect(rig.sent).toHaveLength(0);
});

test("a stuck shared curator recovery cannot spend every queued project's budget", async () => {
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  let entered!: () => void, last!: () => void;
  const recovering = new Promise<void>(resolve => { entered = resolve; });
  const rosterDone = new Promise<void>(resolve => { last = resolve; });
  let recoveries = 0, choices = 0;
  // The retry can still be closing its check-error alarm after appending.
  // Wait for the sweep's own deadline to be armed before advancing it.
  const schedule = clock.scheduler.setTimeout;
  clock.scheduler.setTimeout = (run, delay) => {
    const handle = schedule(run, delay);
    if (rig.journal.length === 4) last();
    return handle;
  };
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [],
    workClock: clock.now, workScheduler: clock.scheduler, workBudgetMs: 75_000,
    release: null, maintenance: null, curation: {
      reconcile: async () => { recoveries++; entered(); return new Promise<null>(() => {}); },
      launchIfDue: async () => { choices++; return null; },
    } });
  const sweep = reconcileSeatTick(rig.deps, ["recovery-a", "recovery-b", "recovery-c"]);
  try {
    await recovering;
    clock.advance(75_000);
    await rosterDone;
    clock.advance(75_000);
    const records = await sweep;
    expect(rig.journal.filter(row => row.verdict === "error").map(row => row.project)).toEqual(["recovery-a"]);
    expect(records.every(row => row.verdict !== "error")).toBe(true);
    expect(recoveries).toBe(1);
    expect(choices).toBe(0);
    expect(clock.timers.size).toBe(0);
    expect(rig.sent).toHaveLength(0);
  } finally { stopSeatTick(); await sweep; }
});

test("a restarted process admits the complete roster with fresh queue and pass guards", async () => {
  for (let generation = 0; generation < 2; generation++) {
    const child = spawn(process.execPath, ["test", "--timeout=20000", import.meta.path, "--test-name-pattern", "^(17 projects|ticks skip)"], {
      env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject); child.once("exit", resolve);
      });
      expect({ code, output }).toMatchObject({ code: 0 });
      expect(output).toContain("2 pass");
      expect(output).toContain("0 fail");
    } finally { clearTimeout(timeout); }
  }
});

test("ticks skip a running pass without accumulating another pass", async () => {
  let poll!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let passes = 0;
  startSeatTick({ policy: DEFAULT_SEAT_TICK_POLICY, recordSuccessions: () => [],
    handoffHeld: () => false, drainHeld: () => false, log: () => {},
    scheduleInterval: run => { poll = run; return { unref() {} } as never; },
    sweep: async () => { passes++; await held; } });
  try {
    for (let tick = 0; tick < 20; tick++) poll();
    expect(passes).toBe(1);
    release();
    await turn();
    expect(passes).toBe(1);
    poll();
    await turn();
    expect(passes).toBe(2);
  } finally { release(); stopSeatTick(); await turn(); }
});

test("the oldest enabled seats go first and a change during maintenance overtakes waiting inactive projects", async () => {
  const rig = harness({ state: RECENT });
  const s = rig.deps.sources!;
  const seat = s.seatFor;
  const started: string[] = [], prepared = new Set<string>(), maintained: string[] = [];
  const enabled = new Set(["older", "newer", "empty"]);
  s.activeSeats = () => ["older", "newer", "off", "switched"];
  s.settings = project => enabled.has(project) ? defaultSeatTickSettings(project) : offSettings({ project });
  s.seatFor = project => project === "empty" ? { active: null, pending: null, history: [] } : seat(project);
  s.prepareRead = async () => { prepared.add(started.at(-1)!); };
  for (const [project, ago] of [["older", 600_000], ["newer", 300_000]] as const) {
    rig.deps.writeState!(project, { ...rig.deps.readState!(project), lastCheckAt: new Date(NOW - ago).toISOString() });
  }
  rig.deps.workStarted = work => { started.push(work.project); };
  rig.deps.maintenance = {
    reconcile: async project => { if (project === "empty") enabled.add("switched"); return null; },
    launchIfDue: async input => { maintained.push(input.project); return null; },
  };
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [], release: null, curation: null });
  await reconcileSeatTick(rig.deps, ["empty", "newer", "off", "older", "switched"]);
  expect(started).toEqual(["older", "newer", "empty", "switched", "off"]);
  expect([...prepared]).toEqual(["older", "newer", "switched"]);
  expect(maintained).toEqual(started);
  expect(rig.journal.find(row => row.project === "empty")?.verdict).toBe("no-seat");
  expect(rig.journal.find(row => row.project === "off")?.detail).toContain("ticking is off");
});

test.each(["off", "empty"])("an inactive check keeps settings and housekeeping without full evidence (%s)", async kind => {
  const rig = harness({ state: { ...RECENT, eventsThrough: 12, stalledSeen: ["held"] },
    seat: kind === "empty" ? null : undefined, settings: offSettings() });
  const calls: string[] = [];
  const unexpected = () => { calls.push("evidence"); throw new Error("unexpected evidence"); };
  const registry = rig.deps.sources!.registry;
  Object.assign(rig.deps.sources!, { prepareRead: unexpected, liveness: unexpected,
    registry: () => Object.assign(registry(), {
      incomingDeliveryHealth: () => { calls.push("receipts"); return { uncertain: 0 }; },
      seatTickConversation: unexpected, readOnlySnapshot: unexpected,
    }),
    pipelines: unexpected, tasks: unexpected, lifecycleJournal: unexpected, openPullRequests: unexpected });
  const controller = (name: string) => ({
    reconcile: async () => { calls.push(name); return null; },
    launchIfDue: async () => { calls.push(name + "-due"); return null; },
  });
  const row = await runSeatTickCheck(PROJECT, { ...rig.deps, maintenance: controller("board"), curation: controller("curation") });
  expect(row?.verdict).toBe(kind === "off" ? "quiet" : "no-seat");
  expect(calls).toEqual([...(kind === "off" ? ["receipts"] : []), "curation", "board", "curation-due", "board-due"]);
  expect(rig.cards.some(({ card }) => card.kind === "tick-settings")).toBe(true);
  expect(rig.deps.readState!(PROJECT)).toMatchObject({ eventsThrough: 12, stalledSeen: ["held"] });
  expect(rig.sent).toHaveLength(0);
});

test.each(["budget", "snapshot"] as const)("a %s cut resumes current lists, refreshes a moved list and wakes once", async kind => {
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE });
  const clock = virtualClock();
  let attempts = 0, version = 0, prepares = 0, reads = 0, taskReads = 0;
  const s = rig.deps.sources!;
  const lanes = s.pipelines;
  const list = seatTickList(() => "steady", async () => { prepares++; }, () => {
    reads++;
    return Object.freeze([...lanes()]);
  });
  const board = seatTickList(() => String(version), async () => {}, () => {
    taskReads++;
    return Object.freeze([]);
  });
  s.pipelines = list.read;
  s.tasks = board.read;
  s.prepareRead = async () => {
    await list.prepare();
    await board.prepare();
    list.read();
    board.read();
    if (attempts === 1) {
      version++;
      if (kind === "snapshot") throw new StateSnapshotChangedError();
      clock.advance(75_000);
    }
  };
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [], workStarted: () => { attempts++; },
    workClock: clock.now, workScheduler: clock.scheduler, curation: null, release: null });
  const result = await reconcileSeatTick(rig.deps, [PROJECT]);
  expect(result[0]?.verdict).toBe("wake");
  expect(rig.journal.map(row => row.verdict)).toEqual(["error", "wake"]);
  expect({ attempts, prepares, reads, taskReads }).toEqual({ attempts: 2, prepares: 1, reads: 1, taskReads: 2 });
  expect(clock.timers.size).toBe(0);
  expect(rig.sent).toHaveLength(1);
});

test.each(["prepare", "upkeep", "queued"])("demotion during %s stops upkeep and queued first attempts", async phase => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const projects = ["alpha", "bravo", "charlie"];
  const started: string[] = [], upkeep: string[] = [];
  let owns = true;
  rig.deps.sources!.activeSeats = () => projects;
  rig.deps.sources!.prepareRead = async () => { if (phase === "prepare") owns = false; };
  await reconcileSeatTick({ ...rig.deps, ownsTraffic: async () => owns, recordSuccessions: () => [],
    workStarted: work => started.push(work.project), curation: null, release: null,
    maintenance: {
      reconcile: async project => { upkeep.push(project); if (phase === "upkeep") owns = false; return null; },
      launchIfDue: async () => { upkeep.push("launch"); owns = false; return null; },
    } }, projects);
  expect(started).toEqual(["alpha"]);
  expect(upkeep).toEqual(phase === "prepare" ? [] : phase === "upkeep" ? ["alpha"] : ["alpha", "launch"]);
  expect(rig.journal.filter(row => row.verdict === "refused")).toHaveLength(1);
  expect(rig.sent).toHaveLength(0);
  await reconcileSeatTick({ ...rig.deps, ownsTraffic: () => true, recordSuccessions: () => [],
    workStarted: work => started.push(work.project), curation: null, release: null }, projects.slice(1));
  expect(started).toEqual(projects);
});

test("replenished enabled callbacks and repeated cuts allow one paused admission per round", async () => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const projects = ["alpha", "bravo", "charlie", "paused", "paused-next"];
  const started: string[] = [], callbacks: Promise<unknown>[] = [];
  const s = rig.deps.sources!;
  const deps = { ...rig.deps, ownsTraffic: () => true, recordSuccessions: () => [],
    curation: null, release: null, workStarted: (work: { project: string }) => started.push(work.project) };
  s.activeSeats = () => projects;
  s.settings = project => project.startsWith("paused") ? offSettings({ project }) : defaultSeatTickSettings(project);
  s.prepareRead = async () => {
    if (started.at(-1) !== "alpha") throw new StateSnapshotChangedError();
    if (started.includes("paused-next") || callbacks.length >= 12) return;
    callbacks.push(reconcileSeatTick(deps, ["alpha"]));
    await turn();
  };
  await reconcileSeatTick(deps, projects);
  await Promise.all(callbacks);
  expect(started.slice(0, 8)).toEqual(["alpha", "bravo", "charlie", "paused", "alpha", "bravo", "charlie", "paused-next"]);
  expect(started.filter(project => project === "bravo")).toHaveLength(3);
  expect(started.filter(project => project === "charlie")).toHaveLength(3);
});

test("a paused successor settles the predecessor's day-old unverified receipt without reviving a host", async () => {
  const file = path.join(SANDBOX, "rotation-registry.json");
  let registry = new AgentRegistry(file, () => false, undefined, { sqliteMode: "sqlite" });
  try {
    const at = NOW - 25 * 3_600_000;
    setSystemTime(new Date(at));
    const prior = registry.ensureConversation("claude", path.join(SANDBOX, "prior.jsonl"), null);
    const next = registry.ensureConversation("claude", path.join(SANDBOX, "next.jsonl"), null);
    const key = "paused-rotation";
    const held = registry.holdDelivery(prior.id, "Pending input", key, "text", [], null, { operationId: key });
    registry.recordDeliveryOutcome(held.id, "failed", "confirmation timed out", "unverified");
    expect(registry.incomingDeliveryHealth(prior.id)?.uncertain).toBe(1);
    setSystemTime(new Date(NOW));
    const seat = { project: PROJECT, conversationId: next.id, seatEpoch: 8, path: next.generations[0]!.path };
    const rig = harness({ state: RECENT, settings: offSettings(), seat });
    const s = rig.deps.sources!;
    s.registry = () => registry;
    s.rotationRecord = () => ({
      revocations: [{ project: PROJECT, conversationId: prior.id, seatEpoch: 7,
        revokedAt: new Date(at + 60_000).toISOString(), successorConversationId: next.id }],
      activeSeat: project => project === PROJECT ? seat : null, revoked: new Set([prior.id]),
    });
    expect((await runSeatTickCheck(PROJECT, rig.deps))?.verdict).toBe("quiet");
    expect(rig.liveness).toHaveLength(0);
    expect(rig.sent).toHaveLength(0);
    registry.close();
    registry = new AgentRegistry(file, () => false, undefined, { sqliteMode: "sqlite" });
    expect(registry.incomingDeliveryHealth(prior.id)?.uncertain).toBe(0);
    expect(sendReceiptFor(registry.deliverySnapshotForOperation(key), key)).toMatchObject({
      state: "failed", duplicateRisk: true, closedAs: { outcome: "superseded-by-rotation",
        at: new Date(NOW).toISOString(), successorConversationId: next.id },
    });
  } finally { registry.close(); setSystemTime(); }
});

test.each(["enable", "designate", "rotate"])("inactive input changes after sampling (%s) and retries in the same sweep", async change => {
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE, seat: change === "designate" ? null : undefined });
  const s = rig.deps.sources!;
  let armed = false, changed = false, reads = 0;
  s.settings = () => {
    const enabled = change === "designate" || (changed && change === "enable");
    if (armed && !changed) queueMicrotask(() => {
      changed = true;
      if (change !== "enable") rig.seat = { conversationId: change === "rotate" ? SUCCESSOR : CONVERSATION, seatEpoch: 8, path: null };
    });
    return enabled ? defaultSeatTickSettings(PROJECT) : offSettings();
  };
  s.prepareRead = async () => { reads++; };
  const rows = await reconcileSeatTick({ ...rig.deps, ownsTraffic: () => true, recordSuccessions: () => [],
    curation: null, release: null, maintenance: {
      reconcile: async () => { armed = true; return null; }, launchIfDue: async () => null,
    } }, [PROJECT]);
  const wake = change !== "rotate";
  expect(rig.journal.map(row => row.verdict)).toEqual(["error", wake ? "wake" : "quiet"]);
  expect(rows[0]?.seatEpoch).toBe(rig.seat!.seatEpoch);
  expect(reads > 0).toBe(wake);
  expect(rig.sent).toHaveLength(wake ? 1 : 0);
});

test("alias movement on retry one rebuilds the frozen projection on retry two", async () => {
  const rig = harness({ state: RECENT, turn: "busy", tasks: [{ id: "local", status: "done" }, { id: "moved", status: "inbox" }] });
  const s = rig.deps.sources!;
  let attempts = 0, published = false;
  const [local, moved] = s.tasks();
  const source = "dir-tick-former";
  const fixed = Object.freeze([
    Object.freeze({ ...local!, get text() {
      if (attempts === 2 && !published) published = persistProjectAliases([{ source, target: PROJECT, displayName: "Board" }]);
      return local!.text;
    } }),
    Object.freeze({ ...moved!, project: source }),
  ]);
  s.tasks = () => fixed;
  s.prepareRead = async () => { if (attempts === 1) throw new StateSnapshotChangedError(); };
  const observed: string[] = [];
  await reconcileSeatTick({ ...rig.deps, ownsTraffic: () => true, recordSuccessions: () => [],
    curation: null, release: null, workStarted: () => { attempts++; }, maintenance: {
      reconcile: async () => null,
      launchIfDue: async input => { observed.push(...input.tasks.map(task => task.id)); return null; },
    } }, [PROJECT]);
  expect(published).toBe(true);
  expect(attempts).toBe(3);
  expect(rig.journal.map(row => row.verdict)).toEqual(["error", "error", "quiet"]);
  expect(observed).toContain("moved");
});

test("release succession refuses a queued retry before it can dispatch", async () => {
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE });
  let owns = true, attempts = 0;
  Object.assign(rig.deps, { ownsTraffic: () => owns, recordSuccessions: () => [], curation: null, release: null });
  rig.deps.sources!.prepareRead = async () => { attempts++; owns = false; throw new StateSnapshotChangedError(); };
  await reconcileSeatTick(rig.deps, [PROJECT]);
  expect(rig.journal.map(row => row.verdict)).toEqual(["error", "refused"]);
  expect(attempts).toBe(1);
  expect(rig.sent).toHaveLength(0);
});

test.each([
  [24, 1, 22], [24, 4, 22], [27, 4, 22],
  [24, 3, 22], [27, 3, 22], [24, 3, 27], [27, 3, 27],
] as const)("nine enabled seats in %i projects through %i clustered cuts with %i s reads", async (count, interruptions, steady) => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const clock = virtualClock();
  const projects = Array.from({ length: count }, (_, i) => `board-${String(i).padStart(2, "0")}`);
  const enabled = projects.filter((_, i) => i % 3 === 1 || count === 24 && i === 23);
  const starts = new Map(enabled.map(project => [project, [] as number[]]));
  const completed = new Map(enabled.map(project => [project, [] as number[]]));
  const empty = (project: string) => !completed.has(project) && projects.indexOf(project) % 3 === 2;
  const s = rig.deps.sources!, seat = s.seatFor;
  let current = "", round = 0, first = false;
  const cold = new Set<string>();
  s.activeSeats = () => projects.filter(project => !empty(project));
  s.seatFor = project => empty(project) ? { active: null, pending: null, history: [] } : seat(project);
  s.settings = project => empty(project) || completed.has(project) ? defaultSeatTickSettings(project) : offSettings({ project });
  s.now = () => NOW + clock.now();
  const cut = new Set(interruptions === 1 ? [4] : [1, 4, 7, 10].slice(0, interruptions));
  let retries = 0;
  const observed = new Set<string>();
  const lifecycle = s.lifecycleJournal;
  s.lifecycleJournal = () => { observed.add(current); return lifecycle(); };
  const board = seatTickList(() => "steady", async () => {}, s.tasks);
  s.needsPreparation = () => !board.prepared();
  s.tasks = board.read;
  rig.deps.workStarted = work => {
    first = true;
    current = work.project;
    const history = starts.get(current);
    if (history?.length === round) history.push(clock.now());
    clock.advance(100);
  };
  // Charge the first read of each attempt, including 22 s for a retry.
  // Alternate a normal read, an overrun and a moved snapshot.
  s.prepareRead = async () => {
    if (!first) return;
    first = false;
    const i = projects.indexOf(current);
    const retry = !cold.delete(current);
    if (retry) retries++;
    const seconds = retry ? 22 : cut.has(i) ? [steady, 85, 53][round % 3]!
      : completed.has(current) ? steady : empty(current) ? 53 : i < 19 ? 85 : 36;
    clock.advance(seconds * 1000 - 100);
    if (seconds === 53) throw new StateSnapshotChangedError();
    await board.prepare();
  };
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [], reconcileSeat: async () => null,
    workClock: clock.now, workScheduler: clock.scheduler, curation: null, release: null });
  rig.deps.appendRecord = row => {
    rig.journal.push(row);
    if (row.verdict !== "error") completed.get(row.project)?.push(clock.now());
  };
  let poll!: () => void, interval = 0, sweep!: ReturnType<typeof reconcileSeatTick>;
  startSeatTick({ clock: clock.now, policy: DEFAULT_SEAT_TICK_POLICY, recordSuccessions: () => [],
    handoffHeld: () => false, drainHeld: () => false, log: () => {},
    scheduleInterval: (run, ms) => { poll = run; interval = ms; return { unref() {} } as never; },
    sweep: () => {
      for (const project of projects) cold.add(project);
      sweep = reconcileSeatTick(rig.deps, projects);
      return sweep;
    } });
  try {
    for (; round < 6; round++) {
      observed.clear();
      if (round) { clock.advance(interval); poll(); }
      await sweep;
      await turn();
      expect([...observed].sort()).toEqual(enabled);
      expect([...cold].filter(project => !completed.has(project))).toHaveLength(count - 9);
    }
    expect(retries).toBe(4 * interruptions);
    expect(rig.journal.filter(row => row.verdict === "error")).toHaveLength(retries);
    const gaps = (times: number[]) => times.slice(1).map((at, i) => at - times[i]!);
    const initial = [...starts.values()].flatMap(gaps).sort((a, b) => a - b);
    expect(initial).toHaveLength(45);
    expect(initial[22]).toBeLessThanOrEqual(330_000);
    expect(initial[44]).toBeLessThanOrEqual(600_000);
    for (const times of completed.values()) {
      expect(times).toHaveLength(6);
      const intervals = gaps(times).sort((a, b) => a - b);
      expect(intervals[2]).toBeLessThanOrEqual(330_000);
      expect(intervals[4]).toBeLessThanOrEqual(600_000);
    }
  } finally { stopSeatTick(); }
});

test("a budget cut inside dispatch reconciles the original receipt before another wake", async () => {
  const clock = virtualClock();
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE, wakeState: "landed", deliverWith: async () => {
    clock.advance(75_000);
    return new Promise<never>(() => {});
  } });
  Object.assign(rig.deps, { ownsTraffic: () => true, recordSuccessions: () => [], workClock: clock.now,
    workScheduler: clock.scheduler, curation: null, release: null });
  await reconcileSeatTick(rig.deps, [PROJECT]);
  expect(rig.sent).toHaveLength(1);
  expect(rig.journal[0]?.verdict).toBe("error");
  const landedId = rig.journal.find(row => row.verdict === "landed")?.delivery?.clientMessageId;
  expect(landedId).toBeString();
  expect(rig.sent[0]!.clientMessageId).toBe(landedId);
  expect(rig.deps.readState!(PROJECT)).toMatchObject({ outstandingWake: null, lastWakeAt: new Date(NOW).toISOString() });
  expect(clock.timers.size).toBe(0);
});

test("the production sources only prepare the changed collection after a task write", async () => {
  const { spyOn } = await import("bun:test");
  const { defaultSeatTickSources } = await import("./seatTickSources");
  const { createTask } = await import("@/lib/tasks/commands");
  const tasks = await import("@/lib/tasks/store");
  const lanes = await import("@/lib/pipelines/store");
  const readTasks = spyOn(tasks, "loadTasksForListAsync");
  const readLanes = spyOn(lanes, "loadPipelinesForListAsync");
  try {
    const sources = defaultSeatTickSources();
    // Open the generated stores before reading their revision stamps.
    sources.pipelines();
    const before = sources.tasks();
    await sources.prepareRead!();
    await sources.prepareRead!();
    expect(sources.needsPreparation!()).toBe(false);
    expect(readTasks).toHaveBeenCalledTimes(1);
    expect(readLanes).toHaveBeenCalledTimes(1);
    tasks.mutateTasksFile(({ tasks, recentCreates }) => {
      const row = createTask(tasks, { project: PROJECT, text: "Check the queue", placement: "unplaced" },
        recentCreates, { id: () => "task_queue", now: () => new Date(NOW).toISOString() });
      if (!row.ok) throw new Error(row.error);
      return { state: { tasks: row.tasks, recentCreates: row.recentCreates }, result: true };
    });
    expect(sources.needsPreparation!()).toBe(true);
    await sources.prepareRead!();
    expect(readTasks).toHaveBeenCalledTimes(2);
    expect(readLanes).toHaveBeenCalledTimes(1);
    expect(sources.tasks()).toHaveLength(before.length + 1);
    expect(sources.tasks().some(task => task.text === "Check the queue")).toBe(true);
  } finally { readTasks.mockRestore(); readLanes.mockRestore(); }
});

test("recovery while an alarm waits to write cannot reopen the closed episode", async () => {
  const { spyOn } = await import("bun:test");
  const tasks = await import("@/lib/tasks/store");
  const rig = harness({ state: RECENT });
  const clock = virtualClock();
  Object.assign(rig.deps, { workClock: clock.now, workScheduler: clock.scheduler, ensureCard: undefined });
  rig.deps.sources!.prepareRead = async () => { clock.advance(75_000); };
  const load = tasks.loadTasksForList;
  let closed = false;
  const reads = spyOn(tasks, "loadTasksForList").mockImplementation(file => {
    const rows = load(file);
    const state = rig.deps.readState!(PROJECT);
    if (state.checkErrorAlarmEpisodeActive) queueMicrotask(() => {
      rig.deps.writeState!(PROJECT, { ...state, checkErrorAlarmEpisodeActive: false, checkErrorAlarmPending: false });
      closed = true;
    });
    return rows;
  });
  const writes = spyOn(tasks, "mutateTasksFile");
  try {
    await reconcileSeatTick({ ...rig.deps, ownsTraffic: () => true, recordSuccessions: () => [], curation: null, release: null }, [PROJECT]);
    expect(rig.journal.map(row => row.verdict)).toEqual(["error", "error", "error"]);
    expect(closed).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(clock.timers.size).toBe(0);
  } finally { reads.mockRestore(); writes.mockRestore(); }
});

const sweepPorts = { ownsTraffic: () => true, recordSuccessions: () => [], curation: null, release: null, maintenance: null };

test("a transport return during retry evidence keeps its dispatch and settles by operation ID", async () => {
  const clock = virtualClock();
  const operationId = "fixture_operation_late";
  const receipt = Promise.withResolvers<void>();
  let attempts = 0, captured = false;
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE, wakeState: "unknown", deliverWith: async () => {
    clock.advance(75_000);
    await receipt.promise;
    return { ok: true, target: "structured", outcome: "queued", structured: true, operationId };
  } });
  const deps = { ...rig.deps, ...sweepPorts, workClock: clock.now, workScheduler: clock.scheduler,
    workStarted: () => { attempts++; } };
  const read = () => deps.readState!(PROJECT).outstandingWake;
  deps.sources!.tempSweep = async () => {
    if (attempts === 2) {
      receipt.resolve();
      for (let i = 0; i < 50 && !read()?.operationId; i++) await turn();
      captured = read()?.operationId === operationId && read()?.dispatch?.state === "returned";
    }
    return null;
  };
  await reconcileSeatTick(deps, [PROJECT]);
  expect(captured).toBe(true);
  expect(read()).toMatchObject({ operationId, dispatch: { state: "returned" }, clientMessageId: rig.sent[0]!.clientMessageId });
  deps.sources!.wakeState = async wake => wake.operationId === operationId ? "landed" : "unknown";
  await reconcileSeatTick(deps, [PROJECT]);
  expect(read()).toBeNull();
  const landedId = rig.journal.find(row => row.verdict === "landed")?.delivery?.clientMessageId;
  expect(landedId).toBeString();
  expect(rig.sent[0]!.clientMessageId).toBe(landedId);
  expect(rig.sent).toHaveLength(1);
});

test.each(["quota", "curation"])("demotion during %s fences continuations with no waiting project", async phase => {
  const rig = harness({ state: RECENT, turn: "busy" });
  let owns = true, reads = 0, launches = 0;
  const guards: boolean[] = [];
  const s = rig.deps.sources!, registry = s.registry, live = s.liveness;
  s.registry = () => { if (!owns) reads++; return registry(); };
  s.liveness = query => { if (!owns) reads++; return live(query); };
  s.recoverQuota = async () => { await turn(); owns = phase !== "quota"; return false; };
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, ownsTraffic: () => owns, curation: {
    reconcile: async () => null,
    launchIfDue: async input => {
      guards.push(input.sweepIsCurrent!());
      await turn();
      owns = false;
      if (input.sweepIsCurrent!()) launches++;
      return null;
    },
  } }, [PROJECT]);
  expect({ reads, launches, guards }).toEqual({ reads: 0, launches: 0, guards: phase === "quota" ? [] : [true] });
  expect(rig.journal.filter(row => row.verdict === "refused")).toHaveLength(1);
  expect(rig.sent).toHaveLength(0);
});

test("a traffic reader that answers late lets curation settle and refuses its launch after demotion", async () => {
  const rig = harness({ state: RECENT, turn: "busy" });
  let owns = true;
  const seen: unknown[] = [], launch = Promise.withResolvers<void>();
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, ownsTraffic: async () => { await turn(); return owns; }, curation: {
    reconcile: async (_project, sweepIsCurrent) => { seen.push(sweepIsCurrent!()); return null; },
    launchIfDue: async input => {
      seen.push(input.sweepIsCurrent!());
      owns = false;
      seen.push(await input.sweepIsCurrent!.refresh!(), input.sweepIsCurrent!());
      launch.resolve();
      return null;
    },
  } }, [PROJECT]);
  // The refusal ends the sweep before the held launch reads its answer.
  await launch.promise;
  expect(seen).toEqual([true, true, false, false]);
  expect(rig.journal.filter(row => row.verdict === "refused")).toHaveLength(1);
});

test("disabling a selected seat during admission spends the group's one inactive slot", async () => {
  const rig = harness({ state: RECENT, turn: "busy" }), s = rig.deps.sources!;
  const projects = ["a-gate", "b-switch", "c-paused", "d-foreground"];
  const started: string[] = [], prepared = new Set<string>(), paused = new Set(["c-paused"]);
  let foreground: Promise<unknown> | undefined;
  const deps = { ...rig.deps, ...sweepPorts, workStarted: (work: { project: string }) => started.push(work.project) };
  s.activeSeats = () => projects;
  s.settings = project => {
    if (project === "b-switch" && foreground) queueMicrotask(() => paused.add(project));
    return paused.has(project) ? offSettings({ project }) : defaultSeatTickSettings(project);
  };
  s.prepareRead = async () => {
    prepared.add(started.at(-1)!);
    if (!foreground) {
      foreground = outsideSeatTickWork(() => reconcileSeatTick(deps, ["d-foreground"]));
      await turn();
    }
  };
  await reconcileSeatTick(deps, projects.slice(0, 3));
  await foreground;
  expect(started).toEqual(["a-gate", "b-switch", "d-foreground", "c-paused"]);
  expect([...prepared]).toEqual(["a-gate", "d-foreground"]);
});

test("rotation during report observation spends the last repeat on the successor", async () => {
  const rig = harness({ state: OVERDUE, turn: "busy", pipelines: OPEN_LANE });
  let attempts = 0;
  rig.deps.sources!.prepareRead = async () => { if (attempts === 1) throw new StateSnapshotChangedError(); };
  rig.deps.sources!.recordRuleReports = async () => {
    await turn();
    rig.seat = { ...rig.seat!, conversationId: SUCCESSOR, seatEpoch: 8 };
  };
  const rows = await reconcileSeatTick({ ...rig.deps, ...sweepPorts, workStarted: () => { attempts++; } }, [PROJECT]);
  expect(attempts).toBe(3);
  expect(rows[0]?.seatEpoch).toBe(8);
  expect(rig.journal.slice(0, 2).map(row => row.verdict)).toEqual(["error", "error"]);
  expect(rig.sent.map(message => message.conversationId)).toEqual([SUCCESSOR]);
});

test("PR eligibility churn and a moved task snapshot share two repeats and reuse stable lanes", async () => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const s = rig.deps.sources!, journal = s.lifecycleJournal;
  let attempts = 0, changed = false, reads = 0;
  const lanes = seatTickList(() => "steady", async () => {}, () => { reads++; return Object.freeze([]); });
  s.pipelines = lanes.read;
  s.settings = project => ({ ...defaultSeatTickSettings(project), wakeIntervalMinutes: changed ? 30 : 60 });
  s.lifecycleJournal = () => { changed = true; return journal(); };
  s.prepareRead = async () => {
    await lanes.prepare();
    lanes.read();
    if (changed) { changed = false; throw new StateSnapshotChangedError(); }
  };
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, workStarted: () => { attempts++; } }, [PROJECT]);
  expect(rig.journal).toHaveLength(3);
  expect(rig.journal[0]?.detail).toContain("Seat alarm sources changed");
  expect(rig.journal[1]?.detail).toContain("controller snapshot changed");
  expect(rig.journal[2]?.detail).toContain("Seat alarm sources changed");
  expect({ attempts, reads }).toEqual({ attempts: 3, reads: 1 });
});

test("enabling wakes during reconciliation includes memory problems in the first wake", async () => {
  const rig = harness({ state: OVERDUE, settings: offSettings() });
  const sources = rig.deps.sources!;
  let prepared = false;
  sources.prepareRead = async () => { await turn(); prepared = true; };
  sources.memoryProblems = () => prepared
    ? [{ id: "memory-problem:fixture", label: "Review the pending project problem", actionable: true }] : [];
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, maintenance: {
    reconcile: async () => { sources.settings = project => defaultSeatTickSettings(project); return null; },
    launchIfDue: async () => null,
  } }, [PROJECT]);
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]!.text).toContain("Review the pending project problem");
});

test("disabling wakes during the retry's rule report spends the last repeat on current settings", async () => {
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE });
  let attempts = 0;
  const sources = rig.deps.sources!;
  sources.prepareRead = async () => { if (attempts === 1) throw new StateSnapshotChangedError(); };
  sources.recordRuleReports = async () => { await turn(); sources.settings = () => offSettings(); };
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, workStarted: () => { attempts++; } }, [PROJECT]);
  expect(rig.sent).toHaveLength(0);
  expect(rig.journal.map(row => row.verdict)).toEqual(["error", "error", "quiet"]);
  expect(attempts).toBe(3);
});

test("a second selected seat switching off yields to the waiting foreground check", async () => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const sources = rig.deps.sources!;
  const projects = ["gate", "switch-a", "switch-b", "waiting"];
  const paused = new Set<string>();
  let foreground: Promise<unknown> | undefined;
  const started: string[] = [];
  const deps = { ...rig.deps, ...sweepPorts, workStarted: (work: { project: string }) => started.push(work.project) };
  sources.activeSeats = () => projects;
  sources.settings = project => {
    if (foreground && project.startsWith("switch-")) queueMicrotask(() => paused.add(project));
    return paused.has(project) ? offSettings({ project }) : defaultSeatTickSettings(project);
  };
  sources.prepareRead = async () => {
    if (!foreground) {
      foreground = outsideSeatTickWork(() => reconcileSeatTick(deps, ["waiting"]));
      await turn();
    }
  };
  await reconcileSeatTick(deps, projects.slice(0, 3));
  await foreground;
  expect(started).toEqual(["gate", "switch-a", "waiting", "switch-b"]);
  expect(rig.journal.map(row => row.project)).toEqual(started);
});

test.each(["selection", "reconciliation", "preparation"])("a foreground arrival during paused maintenance precedes a seat disabled during %s", async phase => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const sources = rig.deps.sources!;
  const projects = ["paused", "foreground", "older"];
  const callbacks: Promise<unknown>[] = [], maintained: string[] = [];
  let current = "";
  let olderEnabled = true, active = 0, peak = 0;
  sources.activeSeats = () => projects;
  sources.settings = project => {
    if (project === "older" && phase === "selection") queueMicrotask(() => { olderEnabled = false; });
    return project === "paused" || (project === "older" && !olderEnabled)
      ? offSettings({ project }) : defaultSeatTickSettings(project);
  };
  for (const [project, age] of [["foreground", 60_000], ["older", 240_000]] as const) {
    rig.deps.writeState!(project, { ...rig.deps.readState!(project), lastCheckAt: new Date(NOW - age).toISOString() });
  }
  Object.assign(rig.deps, sweepPorts);
  rig.deps.workStarted = work => {
    current = work.project;
    peak = Math.max(peak, ++active);
    work.signal.addEventListener("abort", () => { active--; }, { once: true });
  };
  sources.prepareRead = async () => {
    if (current === "older" && phase === "preparation") {
      await turn();
      olderEnabled = false;
    }
  };
  rig.deps.reconcileSeat = async project => {
    if (project === "older" && phase === "reconciliation") {
      await turn();
      olderEnabled = false;
    }
    return null;
  };
  rig.deps.maintenance = {
    reconcile: async project => {
      maintained.push(project);
      if (project === "paused") {
        for (const arrival of ["foreground", "older"]) {
          callbacks.push(outsideSeatTickWork(() => reconcileSeatTick(rig.deps, [arrival])));
          await turn();
        }
      }
      return null;
    },
    launchIfDue: async () => null,
  };
  await reconcileSeatTick(rig.deps, ["paused"]);
  await Promise.all(callbacks);
  expect(peak).toBe(1);
  expect(olderEnabled).toBe(false);
  expect(rig.journal.map(row => row.project)).toEqual(projects);
  expect(maintained).toEqual(projects);
});

test("demotion at final admission fences both delivery guards and maintenance submission", async () => {
  let owns = true;
  const refused: string[] = [];
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE, deliverWith: async message => {
    await turn();
    owns = false;
    for (const guard of [message.admissionGuard, message.recoveryAuthorityGuard]) {
      try { guard!(); } catch (error) { refused.push((error as { code: string }).code); }
    }
    return { ok: false, outcome: "failed", admission: "refused", status: 409, error: "release replaced" };
  } });
  const ownsTraffic = () => owns;
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, ownsTraffic }, [PROJECT]);
  expect(refused).toEqual(["viewer-release-replaced", "viewer-release-replaced"]);

  const { productionBoardMaintenanceController } = await import("@/lib/boardMaintenance/run");
  const board = harness({ state: RECENT, turn: "busy", pipelines: OPEN_LANE });
  const sources = board.deps.sources!;
  const registry = sources.registry, pipelines = sources.pipelines;
  sources.registry = () => Object.assign(registry(), { spawnReceiptForClientAttempt: () => null });
  sources.pipelines = () => pipelines().map(lane => ({ ...lane, repoDir: "/fixtures/repository" }));
  owns = true;
  let launches = 0;
  const maintenance = productionBoardMaintenanceController(sources, {
    evidence: async () => { await turn(); owns = false; return []; },
    launch: async () => {
      launches++;
      await turn();
      owns = false;
      return { status: 202, body: { launchId: "fixture-run", conversationId: "conversation_fixture_maintenance" } };
    },
  });
  const deps = { ...board.deps, ...sweepPorts, maintenance, ownsTraffic };
  await reconcileSeatTick(deps, [PROJECT]);
  expect({ owns, launches }).toEqual({ owns: false, launches: 0 });
  owns = true;
  await reconcileSeatTick(deps, [PROJECT]);
  expect(launches).toBe(1);
  const { maintenanceRuns } = await import("@/lib/boardMaintenance/store");
  expect(maintenanceRuns(PROJECT)[0]?.launchId).toBe("fixture-run");
});

test("a quiet sweep retries a durable cursor advance during upkeep before collection", async () => {
  const rig = harness({ state: { ...RECENT, eventsThrough: 5 }, turn: "busy" });
  const read = () => rig.deps.readState!(PROJECT);
  let attempts = 0;
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, maintenance: {
    reconcile: async () => {
      if (++attempts === 1) rig.deps.writeState!(PROJECT, { ...read(), eventsThrough: 13 });
      return null;
    },
    launchIfDue: async () => null,
  } }, [PROJECT]);
  expect(read().eventsThrough).toBe(13);
  expect(attempts).toBe(2);
  expect(rig.sent).toHaveLength(0);
});

for (const replay of [false, true]) test(`a pause at transport fences both ordinary wake guards, replay=${replay}`, async () => {
  const prepared = outstandingWake({ operationId: null, text: "prepared", preparedAt: new Date(NOW - 60_000).toISOString() });
  const refused: string[] = [];
  const rig = harness({ state: { ...OVERDUE, outstandingWake: replay ? prepared : null },
    pipelines: OPEN_LANE, wakeState: "absent", deliverWith: async message => {
      await turn();
      rig.deps.sources!.settings = () => offSettings();
      for (const guard of [message.admissionGuard, message.recoveryAuthorityGuard]) {
        try { guard!(); } catch (error) { refused.push((error as { code: string }).code); }
      }
      return { ok: false, outcome: "failed", admission: "refused", status: 409, error: "paused" };
    } });
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts }, [PROJECT]);
  expect(rig.sent).toHaveLength(1);
  if (replay) expect(rig.sent[0]!.clientMessageId).toBe(prepared.clientMessageId);
  expect(refused).toEqual(["seat-tick-paused", "seat-tick-paused"]);
  expect(rig.deps.readState!(PROJECT).lastWakeAt).toBe(OVERDUE.lastWakeAt);
});

for (const answer of ["approve", "deny", "pending", "reject", "delayed", "demoted", "delayed-deny", "delayed-reject"] as const) test(`async traffic ownership at final admission: ${answer}`, async () => {
  let atGuard = false, admitted = 0;
  let createdTarget = false;
  const target = statePath("viewer-release.json");
  const port = process.env.PORT;
  const ownsTraffic = async () => {
    if (answer === "delayed-deny" || answer === "delayed-reject") {
      if (!atGuard) { await turn(); return true; }
      if (answer === "delayed-reject") throw new Error("traffic unavailable");
      return false;
    }
    if (answer === "delayed" || answer === "demoted") { await turn(); return true; }
    if (!atGuard) return admitted === 0;
    if (answer === "reject") throw new Error("traffic unavailable");
    if (answer === "pending") await turn();
    return answer === "approve";
  };
  const rig = harness({ state: OVERDUE, pipelines: OPEN_LANE, deliverWith: async message => {
    await turn();
    atGuard = true;
    if (answer === "demoted") {
      fs.writeFileSync(target, JSON.stringify({ endpoint: "http://127.0.0.1:3102" }), { flag: "wx" });
      createdTarget = true;
      process.env.PORT = "3101";
    }
    try {
      await message.admissionGuardAsync?.();
      message.admissionGuard!();
      message.recoveryAuthorityGuard!();
      admitted++;
    } finally { atGuard = false; }
    rig.deps.sources!.settings = () => offSettings();
    return { ok: true, target: "structured", outcome: "delivered", structured: true };
  } });
  try { await reconcileSeatTick({ ...rig.deps, ...sweepPorts, ownsTraffic }, [PROJECT]); }
  finally {
    if (createdTarget) {
      if (port === undefined) delete process.env.PORT;
      else process.env.PORT = port;
      fs.rmSync(target, { force: true });
    }
  }
  expect(createdTarget).toBe(answer === "demoted");
  const approved = answer === "approve" || answer === "delayed";
  expect(rig.sent).toHaveLength(1);
  expect(admitted).toBe(approved ? 1 : 0);
  expect(rig.deps.readState!(PROJECT).lastWakeAt).toBe(approved ? new Date(NOW).toISOString() : OVERDUE.lastWakeAt);
});

test("delayed traffic approval is renewed after maintenance evidence and admits the recovered claim once", async () => {
  const { productionBoardMaintenanceController } = await import("@/lib/boardMaintenance/run");
  const project = "delayed-maintenance";
  const rig = harness({ state: RECENT, turn: "busy", pipelines: OPEN_LANE });
  const sources = rig.deps.sources!;
  const registry = sources.registry, pipelines = sources.pipelines;
  sources.registry = () => Object.assign(registry(), { spawnReceiptForClientAttempt: () => null });
  sources.pipelines = () => pipelines().map(lane => ({ ...lane, project, repoDir: "/fixtures/repository" }));
  sources.activeSeats = () => [project];
  sources.settings = () => defaultSeatTickSettings(project);
  let owns = true, submitted = 0, admitted = 0;
  const maintenance = productionBoardMaintenanceController(sources, {
    evidence: async () => { await turn(); owns = false; return []; },
    launch: async (_, authorize) => {
      submitted++;
      await turn();
      await authorize?.refresh?.();
      authorize!();
      admitted++;
      return { status: 202, body: { launchId: "fixture-delayed", conversationId: "conversation_fixture_delayed" } };
    },
  });
  const deps = { ...rig.deps, ...sweepPorts, maintenance, ownsTraffic: async () => { await turn(); return owns; } };
  await reconcileSeatTick(deps, [project]);
  expect({ owns, submitted, admitted }).toEqual({ owns: false, submitted: 0, admitted: 0 });
  owns = true;
  await reconcileSeatTick(deps, [project]);
  expect({ submitted, admitted }).toEqual({ submitted: 1, admitted: 1 });
});

for (const boundary of ["wake", "recovery", "maintenance"] as const) {
  for (const answer of ["approve", "deny", "reject", "demote", "sync-only"] as const) {
    test(`settled traffic at ${boundary} reservation: ${answer}`, async () => {
      const project = boundary === "maintenance" ? `reservation-${answer}` : PROJECT;
      const target = statePath("viewer-release.json");
      const port = process.env.PORT;
      let reserving = false, settled = false, demoted = false;
      const actuations: boolean[] = [];
      const ownsTraffic = async () => {
        const final = reserving;
        await turn();
        if (!final) return true;
        settled = true;
        if (answer === "reject") throw new Error("traffic unavailable");
        return answer === "approve" || answer === "demote";
      };
      const reserve = async (guard: () => void, refresh?: () => Promise<void>) => {
        // Preparation may already have approved, as in recovery before enqueue.
        if (answer !== "sync-only") await refresh?.();
        reserving = true;
        try {
          if (answer !== "sync-only") await refresh?.();
          if (answer === "demote") {
            fs.writeFileSync(target, JSON.stringify({ endpoint: "http://127.0.0.1:3102" }), { flag: "wx" });
            demoted = true;
            process.env.PORT = "3101";
          }
          guard();
          actuations.push(settled);
        } finally { reserving = false; }
      };
      const rig = harness({ state: boundary === "maintenance" ? RECENT : OVERDUE,
        turn: boundary === "maintenance" ? "busy" : "idle", pipelines: OPEN_LANE, deliverWith: async message => {
          await reserve(boundary === "wake" ? message.admissionGuard! : message.recoveryAuthorityGuard!, message.admissionGuardAsync);
          return { ok: true, target: "structured", outcome: "delivered", structured: true };
        } });
      const sources = rig.deps.sources!;
      let maintenance;
      if (boundary === "maintenance") {
        const { productionBoardMaintenanceController } = await import("@/lib/boardMaintenance/run");
        const registry = sources.registry, pipelines = sources.pipelines;
        sources.registry = () => Object.assign(registry(), { spawnReceiptForClientAttempt: () => null });
        sources.pipelines = () => pipelines().map(lane => ({ ...lane, project, repoDir: "/fixtures/repository" }));
        sources.activeSeats = () => [project];
        sources.settings = () => defaultSeatTickSettings(project);
        maintenance = productionBoardMaintenanceController(sources, {
          evidence: async () => [],
          launch: async (_, authorize) => {
            await reserve(authorize!, authorize?.refresh);
            return { status: 202, body: { launchId: "fixture-launch" } };
          },
        });
      }
      try {
        await reconcileSeatTick({ ...rig.deps, ...sweepPorts, maintenance: maintenance ?? null, ownsTraffic }, [project]);
        await turn();
      } finally {
        if (demoted) {
          if (port === undefined) delete process.env.PORT;
          else process.env.PORT = port;
          fs.rmSync(target, { force: true });
        }
      }
      expect(settled).toBe(true);
      const approved = answer === "approve";
      expect({ actuations, lastWakeAt: rig.deps.readState!(project).lastWakeAt }).toEqual({
        actuations: approved ? [true] : [],
        lastWakeAt: boundary === "maintenance" ? RECENT.lastWakeAt : approved ? new Date(NOW).toISOString() : OVERDUE.lastWakeAt,
      });
    });
  }
}

test.each(["throw", "response"])("expiry before maintenance reservation keeps the prepared key without charging cooldown (%s)", async failure => {
  const { productionBoardMaintenanceController } = await import("@/lib/boardMaintenance/run");
  const { claimMaintenanceRun, patchMaintenanceRun, readMaintenanceProject, readMaintenanceRun } = await import("@/lib/boardMaintenance/store");
  const project = `budget-maintenance-${failure}`;
  const clock = virtualClock();
  const rig = harness({ state: RECENT, turn: "busy", pipelines: OPEN_LANE });
  const sources = rig.deps.sources!, registry = sources.registry;
  sources.now = () => NOW + clock.now();
  sources.activeSeats = () => [project];
  sources.settings = () => defaultSeatTickSettings(project);
  sources.registry = () => Object.assign(registry(), { spawnReceiptForClientAttempt: () => null });
  const claim = claimMaintenanceRun({ project, now: NOW - 16 * 60_000, intervalHours: 3,
    seat: { seatEpoch: 1, conversationId: CONVERSATION }, repoDir: "/fixtures/repository" });
  if (!claim.claimed) throw new Error(claim.reason);
  const { run } = claim;
  const launchBody = { clientAttemptId: run.runId };
  patchMaintenanceRun(run.runId, { state: "launching", launchBody });
  const attempts: unknown[] = [], launches: unknown[] = [];
  let cooldown: string | null | undefined;
  const maintenance = productionBoardMaintenanceController(sources, {
    launch: async (body, authorize) => {
      attempts.push(body);
      if (attempts.length === 1) {
        clock.advance(75_000);
        cooldown = readMaintenanceProject(project)?.lastLaunchAt;
      }
      try {
        await authorize?.refresh?.();
        authorize?.();
      } catch (error) {
        if (failure === "throw") throw error;
        return { status: 500, body: { error: "reservation refused" } };
      }
      launches.push(body.clientAttemptId);
      return { status: 202, body: { launchId: "fixture-launch" } };
    },
  });
  await reconcileSeatTick({ ...rig.deps, ...sweepPorts, workClock: clock.now, workScheduler: clock.scheduler, maintenance }, [project]);
  expect({ cooldown, attempts, launches }).toEqual({ cooldown: null, attempts: [launchBody, launchBody], launches: [run.runId] });
  expect(readMaintenanceRun(run.runId)).toMatchObject({ state: "running", failure: null, launchId: "fixture-launch" });
  expect(readMaintenanceProject(project)?.lastLaunchAt).toBe(new Date(NOW + 75_000).toISOString());
});
