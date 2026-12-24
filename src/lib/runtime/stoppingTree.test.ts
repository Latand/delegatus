import { expect, test } from "bun:test";

import { StoppingTree, type StoppingTreeProbe } from "./stoppingTree";

const BOOT = "linux:fixture:pidns:pid:[1]";

/** A process table the test edits between walks. Every process starts as its
    own group leader unless it names a group. */
function table() {
  const rows = new Map<number, { parent: number; group: number; start: string; control: string }>();
  const probe: StoppingTreeProbe = {
    pidAlive: pid => rows.has(pid),
    processIdentity: pid => rows.get(pid)?.start ?? null,
    bootEpoch: () => BOOT,
    ppidMap: () => new Map([...rows].map(([pid, row]) => [pid, row.parent])),
    processGroupId: pid => rows.get(pid)?.group ?? null,
    controlGroup: pid => rows.get(pid)?.control ?? null,
    conclusive: true,
  };
  const start = (pid: number, parent: number, over: Partial<{ group: number; start: string; control: string }> = {}) => {
    rows.set(pid, { parent, group: pid, start: `${pid}:1`, control: "tree", ...over });
    return { pid, startIdentity: rows.get(pid)!.start, bootEpoch: BOOT };
  };
  const exit = (pid: number, adopter = 1) => {
    rows.delete(pid);
    for (const row of rows.values()) if (row.parent === pid) row.parent = adopter;
  };
  start(process.pid, 2, { control: "viewer" });
  start(2, 1, { control: "viewer" });
  return { probe, start, exit };
}

const pids = (tree: StoppingTree) => tree.identities().map(identity => identity.pid).sort((left, right) => left - right);

test("a tree is proven gone once every member was followed to its exit", () => {
  const t = table();
  const tree = new StoppingTree([t.start(10, 2), t.start(11, 10)], { probe: t.probe });
  expect(tree.proven()).toBe(false);
  t.start(12, 11);
  t.start(13, 12);
  tree.observe();
  expect(pids(tree)).toEqual([10, 11, 12, 13]);
  for (const pid of [10, 11, 12]) t.exit(pid);
  expect(tree.proven()).toBe(false);
  t.exit(13);
  expect(tree.proven()).toBe(true);
  // An unrelated process that later gets a member's pid changes nothing.
  t.start(11, 2, { start: "11:2" });
  expect(tree.proven()).toBe(true);
});

test("an orphan is named by the group its exited parent led", () => {
  const t = table();
  const tree = new StoppingTree([t.start(10, 2), t.start(11, 10)], { probe: t.probe });
  tree.observe();
  t.start(12, 11, { group: 11 });
  t.exit(11);
  t.exit(10);
  expect(tree.proven()).toBe(false);
  expect(pids(tree)).toEqual([10, 11, 12]);
  t.exit(12);
  expect(tree.proven()).toBe(true);
});

test("a group whose number went to another process names nothing", () => {
  const t = table();
  const tree = new StoppingTree([t.start(10, 2), t.start(11, 10)], { probe: t.probe });
  tree.observe();
  t.exit(11);
  t.start(11, 2, { start: "11:2", control: "other" });
  t.start(12, 11, { group: 11, control: "other" });
  t.exit(10);
  expect(tree.proven()).toBe(true);
  expect(pids(tree)).toEqual([10, 11]);
});

test("an orphan that left its group between two walks keeps the tree unproven", () => {
  for (const [control, proven] of [["tree", false], ["other", true]] as const) {
    const t = table();
    const tree = new StoppingTree([t.start(10, 2), t.start(11, 10)], { probe: t.probe });
    tree.observe();
    t.start(12, 11, { control });
    t.exit(11);
    t.exit(10);
    expect(tree.proven()).toBe(proven);
  }
});

test("a member that exited long after its last walk ran on unobserved", () => {
  for (const [ageMs, proven] of [[100, true], [5_000, false]] as const) {
    const t = table();
    const tree = new StoppingTree([t.start(10, 2)], { probe: t.probe, readAt: performance.now() - ageMs });
    t.exit(10);
    expect(tree.proven()).toBe(proven);
    tree.end();
  }
});

test("a recorded process that is already gone, a dead root and a stale process table prove nothing", () => {
  const recorded = table();
  const known = new StoppingTree([recorded.start(10, 2)], { probe: recorded.probe });
  const gone = recorded.start(11, 10);
  recorded.exit(11);
  known.include([gone]);
  recorded.exit(10);
  expect(known.proven()).toBe(false);

  const dead = table();
  const partial = new StoppingTree([dead.start(10, 2)], { probe: dead.probe, partial: true });
  dead.exit(10);
  expect(partial.proven()).toBe(false);

  const stale = table();
  const blind = new StoppingTree([stale.start(10, 2)], { probe: { ...stale.probe, conclusive: false } });
  stale.exit(10);
  expect(blind.proven()).toBe(false);
});

test("a watch nobody wants any more ends unproven", async () => {
  const t = table();
  let asked = 0;
  const tree = new StoppingTree([t.start(10, 2)], { probe: t.probe, wanted: () => { asked++; return false; } });
  for (let attempt = 0; attempt < 500 && asked === 0; attempt++) await Bun.sleep(5);
  expect(asked).toBe(1);
  t.exit(10);
  expect(tree.proven()).toBe(false);
});
