import { expect, spyOn, test, childFixture, childRig, runSeatTickCheck, MINUTE, SeatTickAccounting, FileRuntimeEventStore, statePath, emptyLaunchProfile } from "./seatTickController.fixture";
import { PASS_ROWS, type AccountingRow } from "./seatTickAccounting";
import { peer } from "./seatTickPeer.fixture";

/** One check over children whose ledgers each gained finished turns: how many
    commits moved the seat's poll queue, how many rows the busiest one read and
    wrote while every other writer waited, and what they recorded. */
async function checkOverMovedLedgers(name: string, check: (deps: ReturnType<typeof childRig>["deps"], project: string) => Promise<unknown>, count = 20, turns = 1) {
  const f = childFixture(name);
  const children = Array.from({ length: count }, (_, index) => f.spawn({ title: `moved worker ${index}`, turn: "terminal", terminalAt: new Date(f.now - 30 * MINUTE).toISOString() }));
  f.seed({ lastWakeAt: new Date(f.now).toISOString() });
  const accounting = new SeatTickAccounting(f.row().accounting!.filename, f.project);
  // Discovery takes several checks; the measured one finds every child known.
  for (let pass = 0; pass < 4; pass++) await runSeatTickCheck(f.project, childRig(f).deps);
  expect(accounting.page("poll", 40)).toHaveLength(count);
  const known = new Set(accounting.collection.snapshot().map(row => row.key));
  // The fixture wrote each child's first turn; these come after it.
  const ledger = new FileRuntimeEventStore(statePath("structured-host-events"));
  for (const child of children) {
    const generation = f.registry.conversation(child.id as never)!.generations[0]!.id;
    ledger.loadPinned(generation);
    ledger.appendPinnedBatch(generation, Array.from({ length: turns }, (_, index) => index + 2).flatMap(turn => [
      { kind: "turn-started" as const, turnId: `turn-${turn}`, seq: turn * 2 - 1 },
      { kind: "turn-ended" as const, turnId: `turn-${turn}`, status: "completed" as const, seq: turn * 2 }]));
  }
  // Counted where every write of the collection ends, whoever makes it.
  const store = accounting.collection as unknown as { boundedPatch(...args: unknown[]): unknown };
  const patch = store.boundedPatch;
  let queueCommits = 0, widest = 0;
  store.boundedPatch = function (limit: unknown, operation: unknown, ...rest: unknown[]) {
    const tickets = JSON.stringify(accounting.page("poll", 40));
    let touched = 0;
    const counted = (tx: Record<string, (...args: unknown[]) => unknown>) => (operation as (tx: unknown) => unknown)(
      Object.fromEntries(["get", "put", "delete"].map(name => [name, (...args: unknown[]) => { touched++; return tx[name]!(...args); }])));
    const result = Reflect.apply(patch, this, [limit, counted, ...rest]);
    if (JSON.stringify(accounting.page("poll", 40)) !== tickets) { queueCommits++; widest = Math.max(widest, touched); }
    return result;
  };
  try { await check(childRig(f).deps, f.project); }
  finally { store.boundedPatch = patch; }
  const recorded = accounting.collection.snapshot().filter(row => row.kind === "outcome" && !known.has(row.key)).length;
  return { queueCommits, recorded, widest };
}
/** A check during which no time passes, so age never makes its pass due. */
async function checkAtOneInstant(deps: ReturnType<typeof childRig>["deps"], project: string) {
  const now = spyOn(performance, "now").mockReturnValue(performance.now());
  try { await runSeatTickCheck(project, { ...deps, workClock: () => 0 }); }
  finally { now.mockRestore(); }
}

test("one check that reads twenty moved ledgers commits the poll queue once", async () => {
  const { queueCommits, recorded } = await checkOverMovedLedgers("check-commits", checkAtOneInstant);
  expect(recorded).toBe(20);
  expect(queueCommits).toBe(1);
}, 30_000);

test("a slow check commits what it holds as it goes, so a cut one keeps its earlier polls", async () => {
  const { queueCommits, recorded } = await checkOverMovedLedgers("check-commits-slow", async (deps, project) => {
    let clock = performance.now();
    const now = spyOn(performance, "now").mockImplementation(() => clock += 150);
    // The check's own deadline keeps still; only the age of the held moves runs.
    try { await runSeatTickCheck(project, { ...deps, workClock: () => 0 }); }
    finally { now.mockRestore(); }
  });
  expect(recorded).toBe(20);
  expect(queueCommits).toBeGreaterThan(1);
}, 30_000);

test("a check with more to record than one transaction may carry still records all of it", async () => {
  // Five children with a full ledger page each: 1,280 outcomes and their tickets.
  const { queueCommits, recorded } = await checkOverMovedLedgers("check-commits-large", checkAtOneInstant, 5, 256);
  expect(recorded).toBe(5 * 256);
  // One page already fills a pass, and a child's page is never split.
  expect(queueCommits).toBe(5);
}, 30_000);

test("a long catch-up holds the writer lock for a bounded number of rows at a time", async () => {
  const { queueCommits, recorded, widest } = await checkOverMovedLedgers("check-commits-bound", checkAtOneInstant, 20, 26);
  expect(recorded).toBe(20 * 26);
  // The visit that crosses the line adds its outcomes, their tickets, and the child, its cursor and its ticket's move;
  // the project row is read once and written once.
  expect(widest).toBeLessThanOrEqual(PASS_ROWS + 26 * 2 + 4 + 2);
  expect(queueCommits).toBeGreaterThan(1);
  expect(queueCommits).toBeLessThan(20);
}, 30_000);

test("a check whose pass another process overtook stops there and leaves every child its ticket", async () => {
  const f = childFixture("check-overtaken");
  const [mine, theirs] = ["mine", "theirs"].map(title => f.spawn({ title, turn: "busy", host: "idle" })) as [ReturnType<typeof f.spawn>, ReturnType<typeof f.spawn>];
  f.seed({ lastWakeAt: new Date(f.now).toISOString() });
  const filename = f.row().accounting!.filename;
  const accounting = new SeatTickAccounting(filename, f.project);
  for (let pass = 0; pass < 3; pass++) await runSeatTickCheck(f.project, childRig(f).deps);
  type Child = Extract<AccountingRow, { kind: "child" }>;
  const child = (id: string) => accounting.page("child", 10).find(row => row.kind === "child" && row.input.conversationId === id) as Child;
  expect([mine, theirs].map(({ id }) => typeof child(id).runningKey)).toEqual(["string", "string"]);
  const generation = f.registry.conversation(mine.id as never)!.generations[0]!.id;
  const ledger = new FileRuntimeEventStore(statePath("structured-host-events"));
  ledger.append(generation, { kind: "turn-started", turnId: "turn-one", seq: 1 });
  ledger.append(generation, { kind: "turn-ended", turnId: "turn-one", status: "completed", seq: 2 });
  f.registry.reconcileConversations([{ engine: "claude", path: mine.path, accountId: null, launchProfile: emptyLaunchProfile({ cwd: f.cwd, title: "mine" }),
    turn: { state: "idle", source: "assistant", terminalAt: new Date(f.now).toISOString() }, observedAt: new Date(f.now).toISOString() }]);

  // The check polls "mine" and reads its page; then the peer polls "theirs" and takes the same ticket number.
  const { pollPage, adoptPoll } = SeatTickAccounting.prototype;
  let skew = 0, held = "", taken = "", visits = 0;
  const clock = performance.now.bind(performance);
  const now = spyOn(performance, "now").mockImplementation(() => clock() + skew);
  SeatTickAccounting.prototype.pollPage = function (limit) {
    const page = pollPage.call(this, limit);
    held = page.flatMap(row => row.kind === "poll" && row.target === child(mine.id).key ? [row.key] : [])[0]!;
    taken = peer<string>(f.dir, filename, f.project, `
      const child = accounting.get(${JSON.stringify(child(theirs.id).key)});
      accounting.discovery(accounting.owner(${JSON.stringify(f.seat.conversationId)}, ${f.seat.seatEpoch}), []);
      child.input = { ...child.input, status: "terminal", outcome: "finished" };
      accounting.ingest(child, null, [], true);
      return accounting.get(child.key).pollKey;`);
    skew = 1_200;
    return page;
  };
  SeatTickAccounting.prototype.adoptPoll = function (...args) { visits++; return adoptPoll.apply(this, args); };
  try { await runSeatTickCheck(f.project, { ...childRig(f).deps, workClock: () => 0 }); }
  finally { now.mockRestore(); Object.assign(SeatTickAccounting.prototype, { pollPage, adoptPoll }); }
  expect(taken).toBe(held);
  expect(visits).toBe(0);
  const whole = () => {
    const rows = accounting.collection.snapshot();
    const children = rows.filter((row): row is Child => row.kind === "child");
    expect(children).toHaveLength(2);
    expect(rows.flatMap(row => row.kind === "poll" ? [[row.key, row.target]] : []).sort()).toEqual(children.map(row => [row.pollKey!, row.key]).sort());
  };
  whole();
  // The refused poll is read again: the outcome is recorded once.
  await runSeatTickCheck(f.project, childRig(f).deps);
  whole();
  expect(accounting.collection.snapshot().filter(row => row.kind === "outcome" && row.child === child(mine.id).key)).toHaveLength(1);
}, 30_000);
