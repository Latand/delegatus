import { expect, test, runSeatTickCheck, harness, defaultSeatTickSettings, offSettings, NOW, PROJECT, OPEN_LANE, OVERDUE, RECENT, reconcileSeatTick, startSeatTick, stopSeatTick, DEFAULT_SEAT_TICK_POLICY, spawn } from "./seatTickController.fixture";
import type { DeadlineScheduler } from "@/lib/deadline";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { seatTickList } from "./seatTickSources";
import { seatTickWorkDetail } from "./seatTickWork";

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

test.each(["off", "empty"])("an inactive check keeps settings and housekeeping without the board or registry (%s)", async kind => {
  const rig = harness({ state: { ...RECENT, eventsThrough: 12, stalledSeen: ["held"] },
    seat: kind === "empty" ? null : undefined, settings: offSettings() });
  const calls: string[] = [];
  const unexpected = () => { calls.push("evidence"); throw new Error("unexpected evidence"); };
  Object.assign(rig.deps.sources!, { prepareRead: unexpected, registry: unexpected, liveness: unexpected,
    pipelines: unexpected, tasks: unexpected, lifecycleJournal: unexpected, openPullRequests: unexpected });
  const controller = (name: string) => ({
    reconcile: async () => { calls.push(name); return null; },
    launchIfDue: async () => { calls.push(name + "-due"); return null; },
  });
  const row = await runSeatTickCheck(PROJECT, { ...rig.deps, maintenance: controller("board"), curation: controller("curation") });
  expect(row?.verdict).toBe(kind === "off" ? "quiet" : "no-seat");
  expect(calls).toEqual(["curation", "board", "curation-due", "board-due"]);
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

test("nine enabled seats on a mixed 24-project clock stay within their interval through cuts", async () => {
  const rig = harness({ state: RECENT, turn: "busy" });
  const clock = virtualClock();
  const projects = Array.from({ length: 24 }, (_, i) => `board-${String(i).padStart(2, "0")}`);
  const enabled = projects.filter((_, i) => i % 3 === 1 || i === 23);
  const completed = new Map(enabled.map(project => [project, [] as number[]]));
  const empty = (project: string) => !completed.has(project) && projects.indexOf(project) % 3 === 2;
  const s = rig.deps.sources!, seat = s.seatFor;
  let current = "", round = 0, first = false;
  const cold = new Set<string>();
  s.activeSeats = () => projects.filter(project => !empty(project));
  s.seatFor = project => empty(project) ? { active: null, pending: null, history: [] } : seat(project);
  s.settings = project => empty(project) || completed.has(project) ? defaultSeatTickSettings(project) : offSettings({ project });
  s.now = () => NOW + clock.now();
  rig.deps.workStarted = work => { first = true; current = work.project; clock.advance(100); };
  // Charge the first read of each attempt, including 22 s for a retry.
  // One live seat alternates a normal read, an overrun and a moved snapshot.
  s.prepareRead = async () => {
    if (!first) return;
    first = false;
    const i = projects.indexOf(current);
    const seconds = !cold.delete(current) ? 22 : i === 4 ? [22, 85, 53][round % 3]!
      : completed.has(current) ? 22 : empty(current) ? 53 : i < 19 ? 85 : 36;
    clock.advance(seconds * 1000 - 100);
    if (seconds === 53) throw new StateSnapshotChangedError();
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
      if (round) { clock.advance(interval - clock.now() % interval); poll(); }
      await sweep;
      await turn();
      expect(cold.size).toBe(15);
    }
    for (const times of completed.values()) {
      expect(times).toHaveLength(6);
      const intervals = times.slice(1).map((at, i) => at - times[i]!).sort((a, b) => a - b);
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
  expect(rig.journal.find(row => row.verdict === "landed")?.delivery?.clientMessageId).toBe(rig.sent[0]!.clientMessageId);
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
    expect(readTasks).toHaveBeenCalledTimes(1);
    expect(readLanes).toHaveBeenCalledTimes(1);
    tasks.mutateTasksFile(({ tasks, recentCreates }) => {
      const row = createTask(tasks, { project: PROJECT, text: "Check the queue", placement: "unplaced" },
        recentCreates, { id: () => "task_queue", now: () => new Date(NOW).toISOString() });
      if (!row.ok) throw new Error(row.error);
      return { state: { tasks: row.tasks, recentCreates: row.recentCreates }, result: true };
    });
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
