import { expect, setSystemTime, test } from "bun:test";
import { fs, path, spawn, SANDBOX, NOW, MINUTE, OPEN_LANE, FINISHED_LANE, OVERDUE, harness, offSettings, defaultSeatTickSettings, runSeatTickCheck, readSeatTickState, writeSeatTickState, emptySeatTickState, standingGap } from "./seatTickController.fixture";
import type { DeliveryOutcome } from "./seatTickController.fixture";
import { randomUUID } from "node:crypto";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { updateRemoteProjects } from "@/lib/links/boardLinks";
import { linkedContext } from "@/lib/links/linked";
import { installPrefix } from "@/lib/links/stamp";
import { applyTaskRows } from "@/lib/links/taskApply";
import { readScanPage } from "@/lib/links/taskFeed";
import { monitorClientRequestId, taskMonitorRef } from "./cards";
import { taskShowsOnBoard } from "@/lib/tasks/boardVisibility";
import { taskRevision } from "@/lib/tasks/revision";
import type { SeatHolding } from "@/lib/tasks/commands";
import type { BoardTask } from "@/lib/tasks/types";
import { applySeatTickSettingsChange } from "./seatTickSettings";
import type { SeatTickSettings } from "./seatTickController.fixture";

test.skipIf(!process.env.LLV_CARD_RESTART_FILE)("closed card restart worker", async () => {
  process.env.LLV_STATE_DIR = path.dirname(process.env.LLV_CARD_RESTART_FILE!);
  const settings = JSON.parse(process.env.LLV_CARD_RESTART_SETTINGS!);
  const rig = harness({ pipelines: OPEN_LANE, settings });
  await runSeatTickCheck(settings.project, { ...rig.deps, ensureCard: undefined });
});

async function restartCheck(file: string, settings: ReturnType<typeof offSettings>) {
  const child = spawn(process.execPath, ["test", "--timeout=60000", import.meta.path, "--test-name-pattern", "^closed card restart worker$"], {
    env: { ...process.env, LLV_CARD_RESTART_FILE: file, LLV_CARD_RESTART_SETTINGS: JSON.stringify(settings) },
    stdio: ["ignore", "pipe", "pipe"], timeout: 45_000, killSignal: "SIGKILL",
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream!.on("data", chunk => { output = (output + chunk).slice(-8_000); });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`restart check exited ${code}: ${output}`)));
  });
}

async function boardCase(run: (file: string) => Promise<void>) {
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(SANDBOX, "closed-card-"));
  try { await run(path.join(process.env.LLV_STATE_DIR, "tasks.json")); }
  finally { process.env.LLV_STATE_DIR = previous; }
}

for (const legacy of [false, true]) for (const retainReceipt of [false, true]) test(`closed settings facts stay closed and a new revision opens (${legacy ? "legacy" : "current"}, receipt=${retainReceipt})`, async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "closed-settings";
    const settings = { ...offSettings(), project };
    const check = async () => {
      const rig = harness({ pipelines: OPEN_LANE, settings });
      await runSeatTickCheck(project, { ...rig.deps, ensureCard: undefined });
    };
    await check();
    const first = loadTasks(file).find(task => task.project === project)!;
    expect(first.status).toBe("inbox");
    const close = (id: string) => mutateTasksFile(({ tasks, recentCreates }) => {
      const result = patchTask(tasks, id, { status: "done", ...(legacy ? { details: "" } : {}) });
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks, recentCreates: retainReceipt ? recentCreates : [] }, result: true };
    }, file);
    close(first.id);
    await restartCheck(file, settings);
    await check();
    expect(loadTasks(file).filter(task => task.project === project && task.status !== "done")).toEqual([]);
    settings.updatedAt = new Date(NOW + MINUTE).toISOString();
    settings.wakeIntervalMinutes = 240;
    settings.enabled = true;
    await check();
    const next = loadTasks(file).filter(task => task.project === project && task.status !== "done");
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(first.id);
    close(next[0]!.id);
    await check();
    expect(loadTasks(file).filter(task => task.project === project && task.status !== "done")).toEqual([]);
  });
});

test("an actual legacy settings receipt dismisses only the settings revision in its card", async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "legacy-settings-receipt";
    const settings = { ...offSettings(), project };
    const check = async () => {
      const rig = harness({ pipelines: OPEN_LANE, settings });
      await runSeatTickCheck(project, { ...rig.deps, ensureCard: undefined });
    };
    await check();
    const first = loadTasks(file).find(task => task.project === project)!;
    expect(first.status).toBe("inbox");
    mutateTasksFile(({ tasks, recentCreates }) => {
      const closed = patchTask(tasks, first.id, { status: "done", details: "" });
      if (!closed.ok) throw new Error(closed.error);
      const legacyReceipt = recentCreates.map(row => row.taskId === first.id
        ? { ...row, clientRequestId: monitorClientRequestId(`seat-tick-settings:${project}`) } : row);
      return { state: { tasks: closed.tasks, recentCreates: legacyReceipt }, result: true };
    }, file);

    await check();
    expect(loadTasks(file).find(task => task.id === first.id)?.status).toBe("done");

    settings.updatedAt = new Date(NOW + MINUTE).toISOString();
    settings.wakeIntervalMinutes = 240;
    settings.enabled = true;
    await check();
    const revised = loadTasks(file).filter(task => task.project === project && task.status !== "done");
    expect(revised).toHaveLength(1);
    expect(revised[0]!.id).not.toBe(first.id);
  });
});

for (const legacy of [false, true]) test(`a closed source outage stays closed when reporting is retried (${legacy ? "legacy" : "current"})`, async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "closed-source";
    let gap = standingGap();
    const check = async () => {
      const rig = harness({ pipelines: [...OPEN_LANE, ...FINISHED_LANE].map(lane => ({ ...lane, project })),
        state: { ...OVERDUE, pullRequestGap: gap }, pullRequestsUnavailable: "command-failed", settings: defaultSeatTickSettings(project) });
      await runSeatTickCheck(project, { ...rig.deps, ensureCard: undefined });
      expect(rig.written.at(-1)!.pullRequestGap?.reported).toBe(true);
    };
    await check();
    const first = loadTasks(file).find(task => task.project === project)!;
    expect(first.status).toBe("inbox");
    mutateTasksFile(({ tasks }) => {
      const closed = patchTask(tasks, first.id, { status: "done", ...(legacy ? { details: "" } : {}) });
      if (!closed.ok) throw new Error(closed.error);
      return { state: { tasks: closed.tasks, recentCreates: [] }, result: true };
    }, file);
    gap = { ...gap, attempts: gap.attempts + 1 };
    await check();
    expect(loadTasks(file).filter(task => task.project === project && task.status !== "done")).toEqual([]);
    gap = { ...gap, since: new Date(NOW - 120 * MINUTE).toISOString() };
    await check();
    expect(loadTasks(file).filter(task => task.project === project && task.status !== "done")).toHaveLength(1);
  });
});

for (const legacy of [false, true]) test(`closed wake facts stay closed and a different wake opens (${legacy ? "legacy" : "current"})`, async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "closed-wake";
    const stateFile = path.join(path.dirname(file), "seat-tick.json");
    writeSeatTickState(project, { ...emptySeatTickState(), ...OVERDUE, seatEpoch: 7, accounting: undefined }, stateFile);
    const check = async (now: number) => {
      const rig = harness({ stateFile, now, pipelines: [{ ...OPEN_LANE[0]!, project }], settings: defaultSeatTickSettings(project),
        wakeState: "unknown", delivery: { ok: true, target: null, outcome: "queued", operationId: "closed-wake-op", receipt: {}, structured: true } as DeliveryOutcome });
      await runSeatTickCheck(project, { ...rig.deps, ensureCard: undefined });
    };
    const cards = () => loadTasks(file).filter(task => task.project === project && task.text.includes("monitor-ref: seat-tick-wake-unresolved"));
    const close = (id: string) => mutateTasksFile(({ tasks }) => {
      const result = patchTask(tasks, id, { status: "done", ...(legacy ? { details: "" } : {}) });
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks, recentCreates: [] }, result: true };
    }, file);
    await check(NOW);
    const firstKey = readSeatTickState(project, stateFile).outstandingWake!.clientMessageId;
    await check(NOW + 61 * MINUTE);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.text).toContain(firstKey);
    close(cards()[0]!.id);
    await check(NOW + 62 * MINUTE);
    expect(cards().filter(task => task.status !== "done")).toEqual([]);
    await check(NOW + 121 * MINUTE);
    const nextKey = readSeatTickState(project, stateFile).outstandingWake!.clientMessageId;
    expect(nextKey).not.toBe(firstKey);
    await check(NOW + 182 * MINUTE);
    const opened = cards().filter(task => task.status !== "done");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.text).toContain(nextKey);
    close(opened[0]!.id);
    await check(NOW + 183 * MINUTE);
    expect(cards().filter(task => task.status !== "done")).toEqual([]);
  });
});

test("dismissed MCP facts stay closed, while a new epoch or a recovered outage can reopen", async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "closed-mcp";
    const rig = harness({ pipelines: OPEN_LANE, state: OVERDUE });
    let healthy = false;
    const deps = { ...rig.deps, ensureCard: undefined, mcpHealth: () => ({
      status: healthy ? "healthy" as const : "dead" as const, detail: "fixture MCP health",
    }) };
    const check = () => runSeatTickCheck(project, deps);
    const cards = () => loadTasks(file).filter(task => task.project === project
      && task.text.includes("monitor-ref: seat-viewer-mcp-unavailable"));
    await check();
    expect(cards()).toHaveLength(1);
    const first = cards()[0]!;
    mutateTasksFile(({ tasks, recentCreates }) => {
      const closed = patchTask(tasks, first.id, { status: "done" });
      if (!closed.ok) throw new Error(closed.error);
      return { state: { tasks: closed.tasks, recentCreates }, result: true };
    }, file);
    await check();
    expect(cards()[0]!.status).toBe("done");
    rig.seat = { ...rig.seat!, seatEpoch: rig.seat!.seatEpoch + 1 };
    await check();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.status).toBe("inbox");
    healthy = true;
    await check();
    expect(cards()[0]!.status).toBe("done");
    healthy = false;
    await check();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.status).toBe("inbox");
    healthy = true;
    await check();
    const resolved = cards()[0]!;
    // An operator's later close wins even if it shares the resolution's clock.
    mutateTasksFile(({ tasks, recentCreates }) => {
      const opened = patchTask(tasks, resolved.id, { status: "inbox" }, resolved.updatedAt);
      if (!opened.ok) throw new Error(opened.error);
      const closed = patchTask(opened.tasks, resolved.id, { status: "done" }, resolved.updatedAt,
        { statusActor: { kind: "operator" } });
      if (!closed.ok) throw new Error(closed.error);
      return { state: { tasks: closed.tasks, recentCreates }, result: true };
    }, file);
    healthy = false;
    await check();
    expect(cards()[0]!.status).toBe("done");
  });
});

test("legacy closed MCP cards use their occurrence receipt when the seat epoch changes", async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "legacy-closed-mcp";
    const rig = harness({ pipelines: OPEN_LANE, state: OVERDUE });
    rig.seat = { ...rig.seat!, seatEpoch: 7 };
    const deps = { ...rig.deps, ensureCard: undefined, mcpHealth: () => ({ status: "dead" as const, detail: "fixture MCP health" }) };
    const cards = () => loadTasks(file).filter(task => task.project === project
      && task.text.includes("monitor-ref: seat-viewer-mcp-unavailable"));
    await runSeatTickCheck(project, deps);
    const first = cards()[0]!;
    expect(first).toBeDefined();
    mutateTasksFile(({ tasks, recentCreates }) => {
      const closed = patchTask(tasks, first.id, { status: "done", details: "" });
      if (!closed.ok) throw new Error(closed.error);
      const legacyRecentCreates = recentCreates.map(row => row.taskId === first.id
        ? { ...row, clientRequestId: monitorClientRequestId(`seat-viewer-mcp-unavailable:${project}:7`) } : row);
      return { state: { tasks: closed.tasks, recentCreates: legacyRecentCreates }, result: true };
    }, file);
    await runSeatTickCheck(project, deps);
    expect(cards()[0]!.status).toBe("done");
    rig.seat = { ...rig.seat!, seatEpoch: 8 };
    await runSeatTickCheck(project, deps);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({ id: first.id, status: "inbox" });
  });
});

/* Two linked installations share one project's board and run a tick each, on
   their own settings. Every state directory here is private to its case. */
const LINKED_REMOTE = "code.example.test/acme/widget";
const LINKED_PROJECT = projectIdentityFromRemote(`https://${LINKED_REMOTE}`, "/")!.project;
const INSTALLS = {
  a: ["0a0a0a0a", "1111", "4111", "8111", "111111111111"].join("-"),
  b: ["0b0b0b0b", "2222", "4222", "8222", "222222222222"].join("-"),
};
type Side = keyof typeof INSTALLS;
const other = (side: Side): Side => side === "a" ? "b" : "a";

async function linkedBoards(run: (boards: Awaited<ReturnType<typeof linkedPair>>) => Promise<void>) {
  const previous = process.env.LLV_STATE_DIR;
  try { await run(await linkedPair()); }
  finally { process.env.LLV_STATE_DIR = previous; }
}

async function linkedPair() {
  const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
  const { patchTask } = await import("@/lib/tasks/commands");
  const root = fs.mkdtempSync(path.join(SANDBOX, "linked-cards-"));
  const file = (side: Side) => path.join(root, side, "tasks.json");
  const on = <T>(side: Side, action: () => T): T => {
    process.env.LLV_STATE_DIR = path.join(root, side);
    return action();
  };
  for (const side of ["a", "b"] as const) on(side, () => {
    const peer = INSTALLS[other(side)];
    const write = (name: string, value: unknown) => fs.writeFileSync(path.join(root, side, name), JSON.stringify(value));
    fs.mkdirSync(path.join(root, side, "links"), { recursive: true });
    write("project-remotes.json", { schemaVersion: 1, remotes: { [LINKED_PROJECT]: LINKED_REMOTE } });
    write("links/self.json", { v: 1, installId: INSTALLS[side], label: side, publicUrl: null, check: null });
    write("links/shared.json", { v: 1, all: false, projects: [LINKED_PROJECT] });
    write("links/peers.json", { v: 1, peers: [{ id: peer, url: "https://peer.example.test", token: "t".repeat(43), grantId: randomUUID(),
      install: peer, label: other(side), store: randomUUID(), state: "active", lastCall: null, error: null }] });
    mutateTasksFile(() => ({ state: { tasks: [], recentCreates: [] }, result: null }), file(side));
    updateRemoteProjects(peer, [{ key: LINKED_PROJECT, name: "widget" }], randomUUID());
    expect(linkedContext().self?.id).toBe(INSTALLS[side]);
    expect([...linkedContext().all]).toEqual([LINKED_PROJECT]);
  });
  const send = (from: Side) => {
    const to = other(from);
    const { rows } = on(from, () => readScanPage("", { self: linkedContext().self!, projects: new Set([LINKED_PROJECT]), skipPrefix: null, filePath: file(from) }));
    on(to, () => applyTaskRows(rows, { key: `peer:${INSTALLS[from]}`, install: INSTALLS[from], prefix: installPrefix(INSTALLS[from]), projects: new Set([LINKED_PROJECT]) }, { filePath: file(to) }));
  };
  const cards = (side: Side) => on(side, () => loadTasks(file(side))).filter(task => taskMonitorRef(task) === "seat-tick-settings");
  return {
    file, send, cards,
    ownedBy: (side: Side, owner: Side = side) => cards(side).filter(task => task.machine === INSTALLS[owner]),
    check: async (side: Side, settings: SeatTickSettings, now = NOW) => {
      process.env.LLV_STATE_DIR = path.join(root, side);
      const rig = harness({ pipelines: OPEN_LANE, settings, now });
      await runSeatTickCheck(LINKED_PROJECT, { ...rig.deps, ensureCard: undefined });
    },
    /** What a person, or an older release's monitor, does to a card. */
    patch: (side: Side, id: string, input: Record<string, unknown>, at?: string, options?: Parameters<typeof patchTask>[4]) => on(side, () => mutateTasksFile(({ tasks, recentCreates }) => {
      const result = patchTask(tasks, id, input, at, options);
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks, recentCreates }, result: result.task };
    }, file(side))),
    evictReceipts: (side: Side) => on(side, () => mutateTasksFile(({ tasks }) => ({ state: { tasks, recentCreates: [] }, result: null }), file(side))),
  };
}

let revision = 0;
/** One settings write, through the function the tool and the route call. */
function write(settings: SeatTickSettings, change: Parameters<typeof applySeatTickSettingsChange>[1]): SeatTickSettings {
  const result = applySeatTickSettingsChange(settings, change, { at: new Date(NOW - 60 * MINUTE + ++revision * 1_000).toISOString(), actor: { kind: "gateway", project: null, conversationId: null, seatEpoch: null } });
  if (!result.ok) throw new Error(result.error);
  return result.settings;
}
const DEFAULT_SCHEDULE = () => write(defaultSeatTickSettings(LINKED_PROJECT), { monitorPrompt: "Standing instructions on the default schedule." });
const UNTIL = new Date(NOW + 180 * MINUTE).toISOString();
const slowed = (minutes: number, until: string | null = null) => write(defaultSeatTickSettings(LINKED_PROJECT),
  { wakeIntervalMinutes: minutes, reason: `Every ${minutes} minutes for this wave`, ...(until ? { until } : {}) });

for (const until of [null, UNTIL]) for (const peer of ["default", "lapsed"] as const) test(`one schedule card carries every instruction write beside a linked ${peer} schedule (until=${until !== null})`, async () => {
  await linkedBoards(async ({ file, send, ownedBy, cards, check, evictReceipts }) => {
    // Lapsed: its expiry passed before this check, so the peer resolves its schedule.
    const peerSettings = peer === "default" ? DEFAULT_SCHEDULE() : slowed(45, new Date(NOW - MINUTE).toISOString());
    let settings = slowed(30, until);
    await check("a", settings);
    const id = ownedBy("a")[0]!.id;
    const round = async () => {
      send("a");
      await check("b", peerSettings);
      send("b");
      await check("a", settings);
      expect(cards("a").map(task => [task.id, task.status])).toEqual([[id, "inbox"]]);
      expect(cards("b").map(task => [task.id, task.status])).toEqual([[id, "inbox"]]);
    };
    await round();
    for (const change of [{ reason: "First instruction" }, { reason: "Second instruction" }, { monitorPrompt: "First prompt" }, { monitorPrompt: "Second prompt" }]) {
      settings = write(settings, change);
      await check("a", settings);
      await round();
    }
    expect(settings.until).toBe(until);
    expect(cards("a")[0]!.text).toContain("Second instruction");
    await restartCheck(file("a"), settings);
    evictReceipts("a");
    await round();
    settings = write(settings, { reason: "After the restart" });
    await restartCheck(file("a"), settings);
    await round();
    expect(cards("a")[0]!.text).toContain("After the restart");
  });
});

test.each(["monitor", "manual", "hidden afterwards"] as const)("a linked close racing a schedule rewrite respects its status source (%s)", async source => {
  // Store preparation also timestamps its backups. Give each transaction
  // its own instant, including the first write after linking the boards.
  let time = NOW;
  const advance = () => setSystemTime(time += MINUTE);
  setSystemTime(time);
  try {
    await linkedBoards(async ({ send, ownedBy, check, patch, evictReceipts }) => {
      const settings = slowed(30, UNTIL);
      advance();
      await check("a", settings);
      const { id } = ownedBy("a")[0]!;
      advance();
      send("a");
      const remote = ownedBy("b", "a")[0]!;
      advance();
      const at = new Date().toISOString();
      if (source !== "manual") patch("b", id, { status: "done", details: `monitor-resolved-at: ${at}\n\n${remote.details}` }, at);
      else patch("b", id, { status: "done" }, at, { statusActor: { kind: "operator" } });
      advance();
      const revised = write(settings, { reason: "New local reason" });
      await check("a", revised);
      const local = ownedBy("a")[0]!;
      expect(local.sync!.s.text! > ownedBy("b", "a")[0]!.sync!.s.text!).toBe(true);
      advance();
      send("b");
      expect(ownedBy("a")).toMatchObject([{ id, status: "done", text: local.text, details: local.details }]);
      if (source === "hidden afterwards") {
        advance();
        patch("a", id, { board: "hidden" }, new Date().toISOString(), HIDE_OPTIONS);
      }
      advance();
      evictReceipts("a");
      advance();
      await check("a", revised);
      advance();
      send("b");
      advance();
      send("a");
      for (const side of ["a", "b"] as const) {
        expect(ownedBy(side, "a")).toMatchObject([{ id, status: source === "monitor" ? "inbox" : "done", text: local.text, details: local.details }]);
      }
    });
  } finally { setSystemTime(); }
});

test("two linked installations each keep their own schedule card", async () => {
  await linkedBoards(async ({ send, ownedBy, cards, check }) => {
    const settings = { a: slowed(30), b: slowed(90) };
    for (const side of ["a", "b"] as const) { await check(side, settings[side]); send(side); }
    // The first check on a board that already shows the peer's card still raises its own.
    await check("a", settings.a);
    const ids = { a: ownedBy("a")[0]!.id, b: ownedBy("b")[0]!.id };
    expect(ids.a).not.toBe(ids.b);
    for (let pass = 0; pass < 2; pass++) for (const side of ["a", "b"] as const) {
      settings[side] = write(settings[side], { reason: `Pass ${pass} on ${side}` });
      await check(side, settings[side]);
      send(side);
    }
    for (const side of ["a", "b"] as const) {
      expect(cards(side)).toHaveLength(2);
      for (const owner of ["a", "b"] as const) {
        const [card] = ownedBy(side, owner);
        expect(card).toMatchObject({ id: ids[owner], status: "inbox" });
        expect(card!.text).toContain(`Pass 1 on ${owner}`);
      }
    }
    // One side returns to its default: only its card closes, on both boards.
    await check("b", DEFAULT_SCHEDULE());
    send("b");
    await check("a", settings.a);
    expect(ownedBy("a", "b")[0]!.status).toBe("done");
    expect(ownedBy("a")).toMatchObject([{ id: ids.a, status: "inbox" }]);
  });
});

for (const end of ["default", "expiry"] as const) test(`a schedule card closes once when its own installation reaches the ${end}`, async () => {
  await linkedBoards(async ({ send, ownedBy, cards, check }) => {
    const settings = slowed(30, UNTIL);
    await check("a", settings);
    const { id } = ownedBy("a")[0]!;
    send("a");
    const ended = end === "default" ? write(settings, { wakeIntervalMinutes: null, until: null }) : settings;
    const at = end === "default" ? NOW : NOW + 181 * MINUTE;
    await check("a", ended, at);
    const closed = cards("a");
    expect(closed).toMatchObject([{ id, status: "done" }]);
    send("a");
    await check("b", slowed(90), at);
    send("b");
    await check("a", ended, at + MINUTE);
    expect(ownedBy("a")).toEqual(closed);
    expect(ownedBy("b", "a")).toMatchObject([{ id, status: "done" }]);
  });
});

for (const closer of ["a", "b"] as const) test(`a schedule card closed by hand on ${closer === "a" ? "its own" : "the linked"} installation stays closed`, async () => {
  await linkedBoards(async ({ send, ownedBy, cards, check, patch, evictReceipts }) => {
    const settings = slowed(30, UNTIL);
    await check("a", settings);
    const { id } = ownedBy("a")[0]!;
    send("a");
    patch(closer, id, { status: "done" }, undefined, { statusActor: { kind: "operator" } });
    send(closer);
    evictReceipts("a");
    for (let pass = 0; pass < 2; pass++) {
      await check("a", settings);
      send("a");
      await check("b", DEFAULT_SCHEDULE());
      send("b");
    }
    expect(cards("a")).toMatchObject([{ id, status: "done" }]);
    expect(cards("b")).toMatchObject([{ id, status: "done" }]);
    // A later write reports the new revision on a card of its own.
    await check("a", write(settings, { reason: "A new instruction" }));
    expect(cards("a").find(task => task.id === id)!.status).toBe("done");
  });
});

for (const receipt of [true, false]) for (const rewritten of [true, false]) test(`a card an older linked release closed returns under its own id (receipt=${receipt}, rewritten=${rewritten})`, async () => {
  await linkedBoards(async ({ send, ownedBy, cards, check, patch, evictReceipts }) => {
    let settings = slowed(30, UNTIL);
    await check("a", settings);
    const { id } = ownedBy("a")[0]!;
    send("a");
    const card = ownedBy("b", "a")[0]!;
    const at = new Date().toISOString();
    patch("b", id, { status: "done", details: `monitor-resolved-at: ${at}\n\n${card.details}` }, at);
    send("b");
    expect(ownedBy("a")).toMatchObject([{ id, status: "done" }]);
    if (!receipt) evictReceipts("a");
    if (rewritten) settings = write(settings, { reason: "Written after the close" });
    await check("a", settings);
    expect(cards("a")).toMatchObject([{ id, status: "inbox" }]);
    expect(cards("a")[0]!.details).not.toContain("monitor-resolved-at");
    if (rewritten) expect(cards("a")[0]!.text).toContain("Written after the close");
  });
});

/** The two ways a card leaves the board: the Hide control, and the board choice
    a task update carries. Both go through the same command. */
const HIDES = {
  "Hide": (task: BoardTask) => ({ hide: true, expectedProject: task.project, expectedRevision: taskRevision(task) }),
  "its board choice": () => ({ board: "hidden" }),
} as const;
const HIDE_WAYS = ["Hide", "its board choice"] as const;
const hiddenBy = (task: BoardTask) => ({ groupHidden: task.groupHidden, board: task.board });
const expectVisible = (task: BoardTask) => {
  expect(task.groupHidden).toBeUndefined();
  expect(taskShowsOnBoard(task, false, { now: NOW })).toBe(true);
};
const HIDE_OPTIONS = { actor: "operator", seatHolding: (): SeatHolding => "free" } as const;
const later = (stamp: string, ms = 1_000) => new Date(Date.parse(stamp) + ms).toISOString();

for (const way of HIDE_WAYS) for (const end of ["default", "expiry"] as const) for (const hidden of ["after the close", "while active"] as const) test(`the next schedule opens a visible card when the last one was hidden by ${way} ${hidden} (${end})`, async () => {
  await boardCase(async file => {
    const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
    const { patchTask } = await import("@/lib/tasks/commands");
    const project = "hidden-schedule-card";
    const cards = () => loadTasks(file).filter(task => task.project === project && taskMonitorRef(task) === "seat-tick-settings");
    const check = async (settings: SeatTickSettings, now = NOW) => {
      const rig = harness({ pipelines: OPEN_LANE, settings, now });
      await runSeatTickCheck(project, { ...rig.deps, ensureCard: undefined });
    };
    const hide = () => mutateTasksFile(({ tasks, recentCreates }) => {
      const card = cards()[0]!;
      const result = patchTask(tasks, card.id, HIDES[way](card), later(card.updatedAt, hidden === "while active" ? 0 : 1_000), HIDE_OPTIONS);
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks, recentCreates }, result: null };
    }, file);
    let settings = write(defaultSeatTickSettings(project), { wakeIntervalMinutes: 30, reason: "First schedule",
      ...(end === "expiry" ? { until: new Date(NOW - MINUTE).toISOString() } : {}) });
    await check(settings, NOW - 2 * MINUTE);
    const { id } = cards()[0]!;
    if (hidden === "while active") hide();
    if (end === "default") settings = write(settings, { wakeIntervalMinutes: null });
    await check(settings);
    if (hidden === "after the close") hide();
    const closed = cards();
    expect(closed).toMatchObject([{ id, status: "done", ...(way === "Hide" ? { groupHidden: { by: "operator" } } : { board: "hidden" }) }]);
    settings = write(settings, { wakeIntervalMinutes: 45, reason: "Second schedule", until: null });
    await check(settings);
    await restartCheck(file, settings);
    const open = cards().filter(task => task.status !== "done");
    expect(open).toHaveLength(1);
    expect(open[0]!.text).toContain("Second schedule");
    expectVisible(open[0]!);
    expect(cards().filter(task => task.id === id)).toEqual(closed);
  });
});

for (const way of HIDE_WAYS) for (const hidden of ["while active", "after the close"] as const) test(`a card hidden by ${way} ${hidden} answers an older linked release's close`, async () => {
  await linkedBoards(async ({ send, ownedBy, cards, check, patch, evictReceipts }) => {
    let settings = slowed(30, UNTIL);
    await check("a", settings);
    const { id, updatedAt } = ownedBy("a")[0]!;
    if (hidden === "while active") patch("a", id, HIDES[way](ownedBy("a")[0]!), updatedAt, HIDE_OPTIONS);
    send("a");
    const card = ownedBy("b", "a")[0]!;
    const at = later(updatedAt);
    patch("b", id, { status: "done", details: `monitor-resolved-at: ${at}\n\n${card.details}` }, at);
    send("b");
    expect(ownedBy("a")).toMatchObject([{ id, status: "done", updatedAt: at }]);
    if (hidden === "after the close") patch("a", id, HIDES[way](ownedBy("a")[0]!), later(at), HIDE_OPTIONS);
    const hide = hiddenBy(cards("a")[0]!);
    expect(way === "Hide" ? hide.groupHidden?.by : hide.board).toBe(way === "Hide" ? "operator" : "hidden");
    evictReceipts("a");
    await check("a", settings);
    // Hidden after the close is a dismissal of this schedule revision.
    expect(cards("a")).toMatchObject([{ id, status: hidden === "while active" ? "inbox" : "done" }]);
    expect(hiddenBy(cards("a")[0]!)).toEqual(hide);
    settings = write(settings, { reason: "Written after the close" });
    await check("a", settings);
    const open = cards("a").filter(task => task.status !== "done");
    expect(open).toHaveLength(1);
    expect(open[0]!.text).toContain("Written after the close");
    if (hidden === "while active") {
      expect(open[0]!.id).toBe(id);
      expect(hiddenBy(open[0]!)).toEqual(hide);
    } else {
      expect(open[0]!.id).not.toBe(id);
      expectVisible(open[0]!);
    }
  });
});
