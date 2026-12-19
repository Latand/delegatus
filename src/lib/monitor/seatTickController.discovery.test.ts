import { afterEach, beforeEach, setSystemTime, test, expect, spyOn } from "bun:test";
import {
  AgentRegistry, childFixture, childRig, emptySeatTickState, fs, HELD, MINUTE, NOW, path, runSeatTickCheck,
  SANDBOX, SeatTickAccounting, spawn, statePath,
} from "./seatTickController.fixture";
import type { ChildFixture } from "./seatTickController.fixture";
import { importLegacyOrchestratorSeats, mutateOrchestratorSeatStore, orchestratorSeatStoreSignature, seatRevocationVersion } from "@/lib/orchestrator/seatStore";
import { orchestratorSeatRevocationSource } from "@/lib/orchestrator/seats";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { seatTickMutation } from "./seatTickWork";
import type { SeatChildrenPage } from "@/lib/agent/registry";

const previous = process.env.LLV_STATE_DIR;
beforeEach(() => {
  setSystemTime(NOW);
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(SANDBOX, "discovery-"));
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
});

function lineage(project: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    project, seatEpoch: i + 1, conversationId: `conversation_retired_${i + 1}`,
    revokedAt: new Date(NOW - MINUTE).toISOString(), successorConversationId: null,
  }));
}

function seedSeats(revocations: ReturnType<typeof lineage>) {
  fs.writeFileSync(statePath("orchestrator-seats.json"), JSON.stringify({
    schemaVersion: 1, nextSeatEpoch: Math.max(0, ...revocations.map(entry => entry.seatEpoch)) + 2, seats: {}, pending: {}, history: [], revocations,
  }));
}

/** A check clock that moves only when a case moves it, so every discovery
    bound below is exact rather than a race with the machine's speed. */
function frozenClock() {
  const clock = { now: 1_000, read: () => clock.now };
  return clock;
}

const checkErrorsOpened = (cards: { card: { kind: string; state?: string } }[]) =>
  cards.some(({ card }) => card.kind === "check-errors" && card.state === "open");

/** One unrelated seat-store write: a new revision that touches no revocation. */
function unrelatedWrite() {
  mutateOrchestratorSeatStore(file => { file.nextSeatEpoch += 1; return { write: true, result: undefined }; });
}

test("a long lineage under a frozen check clock reads exact pages, fails one check, never opens the alarm and credits once", async () => {
  const f = childFixture("long-lineage");
  const child = f.spawn({ title: "late predecessor result", turn: "terminal" });
  const successor = f.registry.ensureConversation("claude", path.join(f.dir, "successor.jsonl"), null);
  const revocations = lineage(f.project, 350);
  revocations[349]!.conversationId = f.seat.conversationId;
  seedSeats(revocations);
  importLegacyOrchestratorSeats();
  expect(orchestratorSeatStoreSignature()).toStartWith("sqlite:");
  f.seed({ seatEpoch: 351 });
  const rig = childRig(f, { seat: { conversationId: successor.id, seatEpoch: 351, path: null }, delivery: HELD });
  const clock = frozenClock();
  rig.deps.workClock = clock.read;
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  // An old installation already has tail tickets without a completed visit.
  const prior = accounting.owner(revocations[0]!.conversationId, 1);
  const pages = spyOn(f.registry, "pageSeatChildren");
  let tick = 0;
  let receipt: string | null = null;
  rig.deps.sources!.now = () => f.now + tick * MINUTE;
  rig.deps.sources!.workerAsks = async () => accounting.pendingOwners(1).length ? null
    : [{ id: "worker", key: "choice", label: "Choose the export format", sinceMs: NOW }];
  rig.deps.sources!.wakeState = async wake => wake.clientMessageId === receipt ? "landed" : "retained";
  const lineagePages: number[] = [];
  const check = async () => {
    tick++;
    pages.mockClear();
    const record = await runSeatTickCheck(f.project, rig.deps);
    lineagePages.push(pages.mock.calls.filter(call => !call[3]).length);
    return record;
  };
  const first = await check();
  expect(first?.verdict).toBe("error");
  expect(first?.detail).toContain("discovery-incomplete");
  expect(first?.detail).toContain("revocations");
  expect(accounting.row()?.ownerScan?.after).toBeTruthy();
  expect(accounting.get(prior.key)).toMatchObject({ discovered: true });
  // One revocation page of 200 per check; the prior owner is among them.
  expect(accounting.page("owner", 400)).toHaveLength(201);
  // The active seat's page, then 100 owner tickets: the reserved ordinary
  // visit finds only the active seat's own ticket and skips it, and the
  // priority FIFO fills the rest of the cap.
  expect(lineagePages[0]).toBe(100);
  let wake = await check();
  // The standing gap no longer fails the check, so three errors never line up.
  expect(wake?.verdict).toBe("quiet");
  expect(wake?.detail).toContain("discovery-incomplete");
  expect(accounting.page("owner", 400)).toHaveLength(351);
  while (tick < 8 && wake?.verdict !== "wake") wake = await check();
  expect(lineagePages).toEqual([100, 101, 101, 58]);
  expect(checkErrorsOpened(rig.cards)).toBe(false);
  expect(wake?.verdict).toBe("wake");
  expect(wake?.delivery?.outcome).toBe("held");
  expect(rig.sent[0]!.text).toContain(child.id);
  expect(rig.sent[0]!.text).toContain("Choose the export format");
  expect(rig.sent[0]!.text).not.toContain("discovery-incomplete");
  expect(f.row().childrenGap).toBeNull();
  await check();
  expect(f.acknowledged()).toEqual([]);
  receipt = wake!.delivery!.clientMessageId;
  await check();
  const shown = f.row().itemsShown;
  expect(shown?.length).toBeGreaterThan(0);
  await check();
  expect(f.row().itemsShown).toEqual(shown);
  expect(rig.sent).toHaveLength(1);
  expect(f.acknowledged()).toEqual([child.id]);
  expect(checkErrorsOpened(rig.cards)).toBe(false);
  pages.mockRestore();
}, 30_000);

test("a short damaged history page keeps its anchor until the missing edge can be read", async () => {
  const f = childFixture("history-gap");
  const workers = Array.from({ length: 21 }, (_, i) => f.spawn({ title: `worker ${i}`, turn: "terminal" }));
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const owner = () => accounting.owner(f.seat.conversationId, f.seat.seatEpoch);
  const clock = frozenClock();
  const check = (n: number) => {
    const rig = childRig(f, { now: f.now + n * MINUTE });
    rig.deps.workClock = clock.read;
    return runSeatTickCheck(f.project, rig.deps);
  };
  await check(0);
  const anchor = owner().bootstrap!.after!;
  const read = f.registry.pageSeatChildren.bind(f.registry);
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    const result = read(parent, after, limit, keys)!;
    if (after?.key === anchor.key) {
      expect(result.complete).toBe(true);
      expect(result.keys).toHaveLength(1);
      delete result.file.lineageEdges[result.keys[0]!];
      result.evidenceGap = true;
    }
    return result;
  });
  await check(1);
  expect(f.row().childrenGap?.gap).toBe("discovery-incomplete");
  expect(owner().bootstrap?.after).toEqual(anchor);
  expect(accounting.page("child", 30)).toHaveLength(20);
  page.mockRestore();
  await check(2);
  expect(owner().bootstrap).toBeUndefined();
  expect(f.row().childrenGap).toBeNull();
  expect(accounting.page("child", 30)).toHaveLength(workers.length);
}, 20_000);

/* The deadline is checked before every projection (#5096 review): a cut inside
   a page commits the covered edges and the anchor after the last of them, and
   the next check classifies exactly the rest. */
test("a deadline cut inside a lineage page commits the covered prefix and the next check finds every remaining child", async () => {
  const f = childFixture("cut-page");
  const workers = Array.from({ length: 12 }, (_, i) => f.spawn({ title: `cut worker ${i}`, turn: "terminal" }));
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const clock = frozenClock();
  const read = f.registry.pageSeatChildren.bind(f.registry);
  let cutAt: string | null = null;
  const projected: string[] = [];
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    const result = read(parent, after, limit, keys)!;
    if (keys || parent !== f.seat.conversationId) return result;
    const edges = result.file.lineageEdges;
    // The sixth projection outlives the discovery share of the check budget.
    result.file.lineageEdges = new Proxy(edges, { get(target, key, receiver) {
      if (typeof key === "string" && result.keys.includes(key) && !projected.includes(key)) {
        projected.push(key);
        if (cutAt === null && projected.length === 6) { cutAt = key; clock.now += 1_000; }
      }
      return Reflect.get(target, key, receiver);
    } }) as SeatChildrenPage["file"]["lineageEdges"];
    return result;
  });
  const check = async (n: number) => {
    const rig = childRig(f, { now: f.now + n * MINUTE });
    rig.deps.workClock = clock.read;
    return runSeatTickCheck(f.project, rig.deps);
  };
  const rig = childRig(f);
  rig.deps.workClock = clock.read;
  const first = await runSeatTickCheck(f.project, rig.deps);
  // The six covered workers are known work: they go out with the cut named.
  expect(first?.verdict).toBe("wake");
  expect(rig.sent[0]!.text).toContain("the discovery deadline cut a lineage page");
  expect(f.row().childrenGap?.gap).toBe("discovery-incomplete");
  expect(projected).toHaveLength(6);
  expect(accounting.page("child", 30)).toHaveLength(6);
  const owner = accounting.owner(f.seat.conversationId, f.seat.seatEpoch);
  expect(owner.after?.key).toBe(cutAt!);
  expect(owner.bootstrap).toBeUndefined();
  const second = await check(1);
  expect(second?.detail ?? "").not.toContain("discovery-incomplete");
  expect(f.row().childrenGap).toBeNull();
  // Each edge was projected once: none was skipped and none read twice.
  expect(projected).toHaveLength(12);
  const children = accounting.page("child", 30).flatMap(row => row.kind === "child" ? [row.input.conversationId] : []);
  expect(children.sort()).toEqual(workers.map(worker => worker.id).sort());
  page.mockRestore();
}, 20_000);

/* The shared check deadline, not a test predicate, cuts the revocation
   commit; a fresh process resumes from the persisted cursor (#5096 review). */
test("the check deadline cuts a revocation page and a restarted process resumes after it", async () => {
  const f = childFixture("revocation-restart");
  // Retired epochs stay clear of the fixture's active seat epoch.
  seedSeats(lineage(f.project, 210).map(entry => ({ ...entry, seatEpoch: entry.seatEpoch + 100 })));
  importLegacyOrchestratorSeats();
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const clock = frozenClock();
  let armed = false;
  const commit = SeatTickAccounting.prototype.commitRevokedOwners;
  const spy = spyOn(SeatTickAccounting.prototype, "commitRevokedOwners").mockImplementation(function (this: InstanceType<typeof SeatTickAccounting>, ...args) {
    armed = true;
    try { return commit.apply(this, args); } finally { armed = false; }
  });
  const rig = childRig(f);
  // Inside the commit each deadline check costs 100 ms of the 500 ms share.
  rig.deps.workClock = () => armed ? (clock.now += 100) : clock.now;
  const first = await runSeatTickCheck(f.project, rig.deps);
  spy.mockRestore();
  expect(first?.detail).toContain("revocations have not been verified");
  const cursor = accounting.row()!.ownerScan!.after!;
  expect(accounting.page("owner", 300)).toHaveLength(1 + 4);
  expect(accounting.row()!.ownerScan).toMatchObject({ gap: true, revision: seatRevocationVersion()!.revision });

  // A fresh process runs the next check against the same state.
  const script = path.join(f.dir, "restart.test.ts");
  fs.writeFileSync(script, `import { test } from "bun:test";
    const fixture = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickController.fixture.ts"))});
    process.env.LLV_STATE_DIR = ${JSON.stringify(process.env.LLV_STATE_DIR)};
    process.env.OPENCLAW_STATE_DIR = ${JSON.stringify(path.join(SANDBOX, "openclaw"))};
    test("restart", async () => {
      const registry = new fixture.AgentRegistry(${JSON.stringify(path.join(f.dir, "agent-registry.json"))}, () => false, undefined, { sqliteMode: "sqlite" });
      const rig = fixture.harness({ seat: ${JSON.stringify(f.seat)}, registry, stateFile: ${JSON.stringify(f.stateFile)}, now: ${f.now + MINUTE} });
      rig.deps.workClock = () => 1_000;
      const record = await fixture.runSeatTickCheck(${JSON.stringify(f.project)}, rig.deps);
      const accounting = new fixture.SeatTickAccounting(${JSON.stringify(`${f.stateFile}.sqlite`)}, ${JSON.stringify(f.project)});
      await Bun.write(${JSON.stringify(path.join(f.dir, "restart.json"))}, JSON.stringify({ detail: record?.detail ?? null, scan: accounting.row()?.ownerScan ?? null }));
    });`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["test", "--timeout=60000", script], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; }); child.stderr!.on("data", chunk => { output += chunk; });
    child.on("error", reject); child.on("close", code => code === 0 ? resolve() : reject(new Error(output)));
  });
  const restarted = JSON.parse(fs.readFileSync(path.join(f.dir, "restart.json"), "utf8"));
  expect(restarted.detail).toContain("revocations have not been verified");
  expect(restarted.scan).toEqual(accounting.row()!.ownerScan);
  expect(accounting.row()!.ownerScan!.after! > cursor).toBe(true);
  expect(accounting.page("owner", 300)).toHaveLength(1 + 204);
  const rest = childRig(f, { now: f.now + 2 * MINUTE });
  rest.deps.workClock = clock.read;
  const third = await runSeatTickCheck(f.project, rest.deps);
  expect(third?.detail ?? "").not.toContain("revocations have not been verified");
  expect(accounting.page("owner", 300)).toHaveLength(1 + 210);
  expect(accounting.page("owner-poll", 300)).toHaveLength(1 + 210);
}, 60_000);

test("alias changes invalidate partial and completed scans", () => {
  const revocations = lineage("viewer", 210);
  revocations[0]!.project = "former";
  revocations[1]!.project = "earlier";
  seedSeats(revocations);
  const filename = statePath("accounting.sqlite");
  const accounting = new SeatTickAccounting(filename, "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = () => orchestratorSeatRevocationSource("viewer");
  const scan = () => accounting.discoverRevokedOwners(source(), () => false);
  expect(scan()).toBe(true);
  expect(scan()).toBe(false);
  const signature = orchestratorSeatStoreSignature();
  for (const [index, alias] of ["former", "earlier"].entries()) {
    expect(persistProjectAliases([{ source: alias, target: "viewer", displayName: "Project" }])).toBe(true);
    expect(orchestratorSeatStoreSignature()).toBe(signature);
    expect(scan()).toBe(true);
    expect(accounting.page("owner", 1)[0]).toMatchObject({ epoch: 1 });
    expect(scan()).toBe(false);
    expect(scan()).toBe(false);
    expect(accounting.page("owner", 300)).toHaveLength(209 + index);
    expect(accounting.page("owner-poll", 300)).toHaveLength(209 + index);
  }
});

test("SQLite continuation crosses an append and revisits a changed prefix", () => {
  const revocations = lineage("viewer", 210);
  revocations[0]!.project = "other";
  seedSeats(revocations);
  importLegacyOrchestratorSeats();
  const accounting = new SeatTickAccounting(statePath("accounting.sqlite"), "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const scan = () => accounting.discoverRevokedOwners(orchestratorSeatRevocationSource("viewer"), () => false);
  expect(scan()).toBe(true);
  expect(accounting.page("owner", 300)).toHaveLength(199);
  mutateOrchestratorSeatStore(file => {
    file.revocations.push(lineage("viewer", 211)[210]!);
    return { write: true, result: undefined };
  });
  expect(scan()).toBe(false);
  expect(accounting.page("owner", 300)).toHaveLength(210);
  mutateOrchestratorSeatStore(file => {
    file.revocations[0]!.project = "viewer";
    return { write: true, result: undefined };
  });
  expect(scan()).toBe(true);
  expect(accounting.page("owner", 1)[0]).toMatchObject({ epoch: 1 });
  expect(scan()).toBe(false);
  expect(accounting.page("owner-poll", 300)).toHaveLength(211);
});

/* Unrelated slot writes used to reset the cursor once more than a page of
   them landed between checks, so the last 150 owners never entered (#5096
   review). Only a revocation edit at or before the cursor restarts it. */
test("the revocation cursor converges under continuous unrelated writes and restarts only for an edit before it", () => {
  const revocations = lineage("viewer", 350);
  revocations[0]!.project = "other";
  seedSeats(revocations);
  importLegacyOrchestratorSeats();
  const accounting = new SeatTickAccounting(statePath("accounting.sqlite"), "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = orchestratorSeatRevocationSource("viewer");
  const reads: (string | undefined)[] = [];
  const counted = { ...source, page: (...args: Parameters<typeof source.page>) => { reads.push(args[0]); return source.page(...args); } };
  const scan = () => accounting.discoverRevokedOwners(counted, () => false);
  const owners = () => accounting.page("owner", 400).length;
  expect(scan()).toBe(true);
  expect(owners()).toBe(199);
  for (let i = 0; i < 201; i++) unrelatedWrite();
  expect(scan()).toBe(false);
  expect(owners()).toBe(349);
  for (let i = 0; i < 201; i++) unrelatedWrite();
  expect(scan()).toBe(false);
  expect(owners()).toBe(349);
  // Every read continued from the cursor; none started the record over.
  expect(reads.slice(1).every(after => after !== undefined)).toBe(true);
  expect(accounting.row()!.ownerScan!.revision).toBe(seatRevocationVersion()!.revision);
  // A write wider than one validation batch keeps its progress and still
  // leaves the cursor where it was.
  const cursor = accounting.row()!.ownerScan!.after!;
  for (let batch = 0; batch < 2; batch++) {
    mutateOrchestratorSeatStore(file => {
      file.revocations.push(...lineage("elsewhere", 3_000).map(entry => ({ ...entry, conversationId: `${entry.conversationId}_${batch}` })));
      return { write: true, result: undefined };
    });
  }
  const before = seatRevocationVersion()!.revision;
  expect(scan()).toBe(true);
  expect(accounting.row()!.ownerScan).toMatchObject({ revision: before - 1, gap: true });
  expect(accounting.row()!.ownerScan!.after! > cursor).toBe(true);
  for (let n = 0; n < 40 && scan(); n++) unrelatedWrite();
  expect(scan()).toBe(false);
  expect(owners()).toBe(349);
  // An edit at or before the cursor is the one change that restarts it.
  mutateOrchestratorSeatStore(file => { file.revocations[0]!.project = "viewer"; return { write: true, result: undefined }; });
  reads.length = 0;
  expect(scan()).toBe(true);
  expect(reads).toEqual([expect.any(String)]);
  expect(accounting.row()!.ownerScan!.after! <= cursor).toBe(true);
  expect(accounting.page("owner", 1)[0]).toMatchObject({ epoch: 1 });
  expect(owners()).toBe(350);
}, 30_000);

test("finishing discovery leaves an unplaced worker unknown", async () => {
  const f = childFixture("discovery-unplaced");
  f.spawn({ title: "waiting for placement", engine: "copilot", unreconciled: true, completedReceipt: true });
  f.seed();
  const rig = childRig(f);
  const result = await runSeatTickCheck(f.project, rig.deps);
  expect(result?.detail).toContain("child-unplaced");
  expect(rig.sent).toEqual([]);
  expect(f.acknowledged()).toEqual([]);
});

test("a revocation revision race cannot certify or import a stale page", () => {
  seedSeats(lineage("viewer", 4));
  importLegacyOrchestratorSeats();
  const accounting = new SeatTickAccounting(statePath("accounting.sqlite"), "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = orchestratorSeatRevocationSource("viewer");
  const raced = { ...source, page: (...args: Parameters<typeof source.page>) => {
    const page = source.page(...args);
    mutateOrchestratorSeatStore(file => {
      file.revocations[0]!.project = "other";
      return { write: true, result: undefined };
    });
    return page;
  } };
  expect(accounting.discoverRevokedOwners(raced, () => false)).toBe(true);
  expect(accounting.row()?.ownerScan).toBeUndefined();
  expect(accounting.page("owner", 10)).toEqual([]);
  expect(accounting.discoverRevokedOwners(source, () => false)).toBe(false);
  expect(accounting.page("owner", 10)).toHaveLength(3);
});

/** A second process holding the accounting database's write lock until told
    to let go, or committing a discovery of its own (#5096 review). */
function peer(script: string) {
  const child = spawn(process.execPath, ["-e", script], {
    env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"], cwd: path.resolve(import.meta.dir, "../../.."),
  });
  let output = "";
  const lines: string[] = [];
  const waiters: (() => void)[] = [];
  child.stdout!.on("data", chunk => {
    output += chunk;
    lines.push(...String(chunk).split("\n").filter(Boolean));
    waiters.splice(0).forEach(wake => wake());
  });
  child.stderr!.on("data", chunk => { output += chunk; });
  const exited = new Promise<void>((resolve, reject) => child.on("close", code => code === 0 ? resolve() : reject(new Error(output))));
  const line = async (text: string) => {
    while (!lines.includes(text)) await new Promise<void>(resolve => waiters.push(resolve));
  };
  return { child, line, exited };
}

test("a revocation page is read once while its commit waits on another process, and a peer's progress defers it", async () => {
  seedSeats(lineage("viewer", 450));
  importLegacyOrchestratorSeats();
  const filename = statePath("accounting.sqlite");
  const accounting = new SeatTickAccounting(filename, "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = orchestratorSeatRevocationSource("viewer");
  let reads = 0;
  const counted = { ...source, page: (...args: Parameters<typeof source.page>) => { reads++; return source.page(...args); } };
  const holder = peer(`
    const { Database } = await import("bun:sqlite");
    const db = new Database(${JSON.stringify(filename)});
    db.exec("BEGIN IMMEDIATE");
    console.log("locked");
    for await (const _ of console) break;
    db.exec("ROLLBACK");
    db.close();
  `);
  await holder.line("locked");
  const plan = accounting.planRevokedOwners(counted, () => false);
  let attempts = 0;
  const committed = seatTickMutation("discoverRevokedOwners", () => {
    attempts++;
    if (attempts === 3) holder.child.stdin!.end("release\n");
    return accounting.commitRevokedOwners(plan, () => false);
  }, 30_000);
  expect(await committed).toBe(true);
  await holder.exited;
  expect(attempts).toBeGreaterThanOrEqual(3);
  expect(reads).toBe(1);
  const first = accounting.row()!.ownerScan!;
  expect(accounting.page("owner", 500)).toHaveLength(200);
  expect(accounting.page("owner-poll", 500)).toHaveLength(200);

  // A plan read here goes stale when another process commits the same scan.
  const stale = accounting.planRevokedOwners(counted, () => false);
  const runner = peer(`
    const { SeatTickAccounting } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickAccounting.ts"))});
    const { orchestratorSeatRevocationSource } = await import("./src/lib/orchestrator/seats.ts");
    process.env.LLV_STATE_DIR = ${JSON.stringify(process.env.LLV_STATE_DIR)};
    new SeatTickAccounting(${JSON.stringify(filename)}, "viewer").discoverRevokedOwners(orchestratorSeatRevocationSource("viewer"), () => false);
    console.log("done");
  `);
  await runner.exited;
  const progressed = accounting.row()!.ownerScan!;
  expect(progressed.after! > first.after!).toBe(true);
  expect(await seatTickMutation("discoverRevokedOwners", () => accounting.commitRevokedOwners(stale, () => false))).toBe(true);
  expect(accounting.row()!.ownerScan).toEqual(progressed);
  expect(reads).toBe(2);
  // Cursor and tickets moved together: one ticket per recorded owner.
  expect(accounting.page("owner", 500)).toHaveLength(400);
  expect(accounting.page("owner-poll", 500)).toHaveLength(400);
  expect(accounting.discoverRevokedOwners(counted, () => false)).toBe(false);
  expect(accounting.page("owner-poll", 500)).toHaveLength(450);
}, 60_000);

test("a failed predecessor read preserves earlier pages and rotates behind a healthy peer", async () => {
  const f = childFixture("predecessor-retry");
  const retired = lineage(f.project, 3);
  seedSeats(retired);
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const read = f.registry.pageSeatChildren.bind(f.registry);
  const visited: string[] = [];
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    if (parent !== f.seat.conversationId) visited.push(parent);
    if (parent === retired[1]!.conversationId) throw new Error("unavailable lineage");
    return read(parent, after, limit, keys);
  });
  const clock = frozenClock();
  const check = (n: number) => {
    const rig = childRig(f, { now: f.now + n * MINUTE });
    rig.deps.workClock = clock.read;
    return runSeatTickCheck(f.project, rig.deps);
  };
  const first = await check(0);
  expect(first?.detail).toContain("registry-unreadable");
  expect(accounting.pendingOwners(5)).toHaveLength(2);
  const second = await check(1);
  expect(second?.detail).toContain("registry-unreadable");
  // The finished first owner keeps its reserved ordinary visit beside the
  // priority owners; the failed one rotates behind its healthy peer.
  expect(visited).toEqual([0, 1, 0, 2, 1].map(i => retired[i]!.conversationId));
  page.mockRestore();
  const third = await check(2);
  expect(third?.verdict).toBe("quiet");
  expect(accounting.pendingOwners(5)).toHaveLength(0);
});

/** Spawn a finished worker under a retired seat's conversation. */
function retiredChild(f: ChildFixture, parent: string, title: string) {
  return f.spawn({ title, turn: "terminal", parent });
}

/* A damaged predecessor page held every completed predecessor out of its
   ordinary turn (#5096 review): the ordinary visit is reserved beside the
   priority backlog under the same cap. */
test("a late child of a healthy retired seat is found and credited once beside a damaged predecessor page", async () => {
  const f = childFixture("late-child");
  const healthy = f.registry.ensureConversation("claude", path.join(f.dir, "healthy.jsonl"), null);
  const damaged = f.registry.ensureConversation("claude", path.join(f.dir, "damaged.jsonl"), null);
  seedSeats([
    { ...lineage(f.project, 1)[0]!, conversationId: healthy.id, seatEpoch: 1 },
    { ...lineage(f.project, 2)[1]!, conversationId: damaged.id, seatEpoch: 2 },
  ]);
  importLegacyOrchestratorSeats();
  const lost = retiredChild(f, damaged.id, "worker behind a damaged page");
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const read = f.registry.pageSeatChildren.bind(f.registry);
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    const result = read(parent, after, limit, keys)!;
    if (parent === damaged.id && !keys) {
      for (const key of result.keys) delete result.file.lineageEdges[key];
      result.evidenceGap = true;
    }
    return result;
  });
  const clock = frozenClock();
  let receipt: string | null = null;
  let tick = 0;
  const rig = childRig(f, { delivery: HELD });
  rig.deps.workClock = clock.read;
  rig.deps.sources!.now = () => f.now + tick * MINUTE;
  rig.deps.sources!.wakeState = async wake => wake.clientMessageId === receipt ? "landed" : "retained";
  const check = async () => { tick++; return runSeatTickCheck(f.project, rig.deps); };
  for (let n = 0; n < 3; n++) await check();
  const ownerOf = (conversationId: string) => accounting.page("owner", 10)
    .find(row => row.kind === "owner" && row.conversationId === conversationId) as { key: string; after: unknown; discovered?: boolean; pollKey: string };
  expect(ownerOf(healthy.id)).toMatchObject({ discovered: true });
  expect(ownerOf(healthy.id).pollKey).not.toContain("/!");
  expect(accounting.pendingOwners(5).map(ticket => ticket.target)).toEqual([ownerOf(damaged.id).key]);
  expect(rig.sent).toHaveLength(0);

  const late = retiredChild(f, healthy.id, "late worker of a retired seat");
  let wake = await check();
  for (let n = 0; n < 4 && wake?.verdict !== "wake"; n++) wake = await check();
  expect(wake?.verdict).toBe("wake");
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]!.text).toContain(late.id);
  expect(rig.sent[0]!.text).not.toContain(lost.id);
  // The damaged page keeps its anchor and its gap.
  expect(ownerOf(damaged.id).after).toBeNull();
  expect(f.row().childrenGap?.gap).toBe("discovery-incomplete");
  expect(checkErrorsOpened(rig.cards)).toBe(false);
  receipt = wake!.delivery!.clientMessageId;
  for (let n = 0; n < 3; n++) await check();
  expect(f.acknowledged()).toEqual([late.id]);
  expect(rig.sent).toHaveLength(1);
  page.mockRestore();
}, 30_000);

/* A persistent discovery gap used to fail every check: a due worker ask
   during catch-up was never delivered and the third error reopened the check
   alarm (#5096 review). The streak is bounded, known work goes out naming
   the gap, and the repaired page's worker is credited exactly once. */
test("a persistent discovery gap delivers a due ask past the alarm threshold and the repaired page is credited once", async () => {
  const f = childFixture("standing-gap");
  const hidden = f.spawn({ title: "worker behind a damaged page", turn: "terminal" });
  f.seed({ unreachableSince: new Date(f.now - 3 * 60 * MINUTE).toISOString() });
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const read = f.registry.pageSeatChildren.bind(f.registry);
  let repaired = false;
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    const result = read(parent, after, limit, keys)!;
    if (!repaired && !keys && parent === f.seat.conversationId) {
      for (const key of result.keys) delete result.file.lineageEdges[key];
      result.evidenceGap = true;
    }
    return result;
  });
  const clock = frozenClock();
  let receipt: string | null = null;
  let tick = 0;
  const rig = childRig(f, { delivery: HELD });
  rig.deps.workClock = clock.read;
  rig.deps.sources!.now = () => f.now + tick * MINUTE;
  rig.deps.sources!.workerAsks = async () => [{ id: "worker", key: "choice", label: "Choose the export format", sinceMs: NOW }];
  rig.deps.sources!.wakeState = async wake => wake.clientMessageId === receipt ? "landed" : "retained";
  const check = async () => { tick++; return runSeatTickCheck(f.project, rig.deps); };
  const verdicts: string[] = [];
  for (let n = 0; n < 5; n++) verdicts.push((await check())!.verdict);
  // One failed check opens the run; the ask goes out on the next one.
  expect(verdicts).toEqual(["error", "wake", "wake", "wake", "wake"]);
  expect(checkErrorsOpened(rig.cards)).toBe(false);
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]!.text).toContain("Choose the export format");
  expect(rig.sent[0]!.text).toContain("discovery-incomplete");
  expect(rig.sent[0]!.text).not.toContain(hidden.id);
  expect(f.row().catchUpProgress ?? f.row().unreachableSince).toBeTruthy();
  expect(accounting.owner(f.seat.conversationId, f.seat.seatEpoch).after).toBeNull();
  receipt = rig.sent[0]!.clientMessageId!;
  await check();
  expect(f.row().unreachableSince).toBeTruthy();

  repaired = true;
  let wake = await check();
  for (let n = 0; n < 4 && rig.sent.length < 2; n++) wake = await check();
  expect(rig.sent).toHaveLength(2);
  expect(rig.sent[1]!.text).toContain(hidden.id);
  expect(f.row().childrenGap).toBeNull();
  receipt = rig.sent[1]!.clientMessageId!;
  for (let n = 0; n < 3; n++) wake = await check();
  expect(f.acknowledged()).toEqual([hidden.id]);
  expect(rig.sent).toHaveLength(2);
  expect(wake?.verdict).not.toBe("error");
  expect(checkErrorsOpened(rig.cards)).toBe(false);
  page.mockRestore();
}, 30_000);
