import { expect, spyOn, test, childFixture, childRig, runSeatTickCheck, MINUTE, SeatTickAccounting, FileRuntimeEventStore, statePath } from "./seatTickController.fixture";

/** One check over children whose ledgers each gained finished turns: how many
    commits moved the seat's poll queue, and what they recorded. */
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
  let queueCommits = 0;
  store.boundedPatch = function (...args: unknown[]) {
    const tickets = JSON.stringify(accounting.page("poll", 40));
    const result = Reflect.apply(patch, this, args);
    if (JSON.stringify(accounting.page("poll", 40)) !== tickets) queueCommits++;
    return result;
  };
  try { await check(childRig(f).deps, f.project); }
  finally { store.boundedPatch = patch; }
  const recorded = accounting.collection.snapshot().filter(row => row.kind === "outcome" && !known.has(row.key)).length;
  return { queueCommits, recorded };
}

test("one check that reads twenty moved ledgers commits the poll queue once", async () => {
  const { queueCommits, recorded } = await checkOverMovedLedgers("check-commits", (deps, project) => runSeatTickCheck(project, deps));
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
  const { queueCommits, recorded } = await checkOverMovedLedgers("check-commits-large", async (deps, project) => {
    // Age never makes this pass due, so only its size can.
    const now = spyOn(performance, "now").mockReturnValue(performance.now());
    try { await runSeatTickCheck(project, { ...deps, workClock: () => 0 }); }
    finally { now.mockRestore(); }
  }, 5, 256);
  expect(recorded).toBe(5 * 256);
  // Two pages fill a pass: two commits before the third and fifth child, one at the end.
  expect(queueCommits).toBe(3);
}, 30_000);
