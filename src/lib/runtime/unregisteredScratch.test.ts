import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import { scanProcesses, type ProcessScan, type ScannedProcess } from "@/lib/tempSweep";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { AttemptTempStore } from "./attemptTempRetention";
import { sweepMonotonicNow, withAttemptTempDeadline } from "./attemptTempDeadline";
import { removeTreeWithinAttemptBudget } from "./attemptTempRemoval";
import { reportMediaRoot } from "@/lib/reportMedia/lookup";
import { finishedLane, nameInReport } from "./attemptTempRetention.testSupport";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { runUnregisteredScratchPass, UNREGISTERED_LOW_FREE_BYTES, UNREGISTERED_ORDINARY_LIMITS, UNREGISTERED_PRESSURE_LIMITS,
  UNREGISTERED_CLAIM_PREFIX, unregisteredScratchTrigger, type UnregisteredScratchPorts } from "./unregisteredScratch";
import { UnregisteredScratchLedger } from "./unregisteredScratchLedger";

const NOW = Date.parse("2031-03-10T12:00:00Z");
const MINUTE = 60_000, HOUR = 3_600_000, MIB = 1024 ** 2;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A private state directory, its scratch root and a ledger, removed with the test. */
function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unregistered-scratch-")));
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const scratch = statePath("scratch");
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const held = { store: new AttemptTempStore() };
  cleanups.push(() => {
    held.store.close();
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, scratch, held, get store() { return held.store; },
    /** Closes and reopens the ledger, as a restarted helper would. */
    restart() { held.store.close(); held.store = new AttemptTempStore(); } };
}
type World = ReturnType<typeof world>;
/** Reads what the pass remembered, through its own connection. */
const remembered = <T>(w: World, read: (ledger: UnregisteredScratchLedger) => T): T => {
  const ledger = UnregisteredScratchLedger.open(w.store.filename);
  try { return read(ledger); } finally { ledger.close(); }
};

/** Gives every entry of a tree one modification time, deepest first. */
function setTimes(directory: string, at: number) {
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    // A link keeps the time it was made at, long before the fixture's clock.
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) setTimes(file, at); else if (!stat.isSymbolicLink()) fs.utimesSync(file, at / 1000, at / 1000);
  }
  fs.utimesSync(directory, at / 1000, at / 1000);
}
/** A stage-shaped scratch root whose whole tree was last written `age` ago. */
function make(w: World, name: string, options: { age?: number; bytes?: number } = {}) {
  const directory = path.join(w.scratch, name);
  fs.mkdirSync(path.join(directory, "cache"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, "cache", "data"), Buffer.alloc(options.bytes ?? 4096, 1));
  fs.chmodSync(directory, 0o700);
  setTimes(directory, NOW - (options.age ?? 30 * HOUR));
  return directory;
}
const allocated = (directory: string): number => {
  const stat = fs.lstatSync(directory);
  return stat.blocks * 512 + (stat.isDirectory() ? fs.readdirSync(directory).reduce((sum, name) => sum + allocated(path.join(directory, name)), 0) : 0);
};
const empty: ProcessScan = { ownNamespace: null, processes: [] };
const unreadableHolder: ProcessScan = { ownNamespace: null, processes: [
  { pid: 41, namespace: null, stamped: false, paths: [], uninspectable: "ssh-agent" },
] };
const holder = (paths: string[], references: string[] = []): ScannedProcess => ({ pid: process.pid, namespace: "fixture", stamped: false,
  ...(paths[0] ? { cwd: paths[0] } : {}), paths, references });
/** Real reference observer and admission; fixed container, lane and custody observations. */
const ports = (over: Partial<UnregisteredScratchPorts> = {}): UnregisteredScratchPorts => ({
  mode: "on", now: () => NOW, scan: () => empty, containers: async () => true, availableBytes: () => 400e9,
  lanes: () => () => false, attributable: () => false, ...over,
});
const journalRows = (day = "2031-03-10") => {
  const file = statePath("disk-cleaner", `ordinary-${day}.ndjson`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [];
};
const names = (w: World) => fs.readdirSync(w.scratch).sort();
/** A monotonic clock the test moves: it stands still until a port advances it. */
function manualClock() {
  let at = 1_000;
  return { monotonic: () => at, advance: (ms: number) => { at += ms; } };
}

test("an expired unregistered root with no live reference is deleted and journaled with its measured allocation", async () => {
  const w = world();
  const directory = make(w, "llv-stage-AAAAAA", { bytes: 32 * MIB });
  const sparse = path.join(directory, "cache", "sparse");
  fs.closeSync(fs.openSync(sparse, "w")); fs.truncateSync(sparse, 256 * MIB);
  setTimes(directory, NOW - 30 * HOUR);
  const sibling = make(w, "llv-stage-BBBBBB", { age: 2 * HOUR });
  const expected = allocated(directory);
  // The apparent size is 288 MiB; the allocation of a sparse file is its written blocks.
  const sparseSupported = fs.lstatSync(sparse).blocks * 512 < MIB;
  if (sparseSupported) { expect(expected).toBeGreaterThanOrEqual(32 * MIB); expect(expected).toBeLessThan(33 * MIB); }
  let free = 400e9;
  const report = (await runUnregisteredScratchPass(w.store, ports({ availableBytes: () => free,
    remove: async (...args) => { await removeTreeWithinAttemptBudget(...args); free += expected; } })))!;
  expect(fs.existsSync(directory)).toBeFalse();
  expect(fs.existsSync(sibling)).toBeTrue();
  expect(names(w)).toEqual(["llv-stage-BBBBBB"]);
  expect(report).toMatchObject({ found: 2, examined: 2, removed: 1, removedBytes: expected, observedFreedBytes: expected, errors: 0, trigger: null });
  expect(report.kept.young).toBe(1);
  const rows = journalRows().filter(row => row.phase !== "skipped");
  expect(rows.map(row => row.phase)).toEqual(["intent", "removed"]);
  for (const row of rows) expect(row).toMatchObject({ path: "scratch/llv-stage-AAAAAA", bytes: expected, class: "attempt-temp", kind: "scratch",
    scope: "unregistered", reason: "expired-24h-unreferenced", ageMs: 30 * HOUR });
  // A 4 KiB ledger value or the 288 MiB apparent size would both be wrong.
  expect(rows[1]!.bytes).not.toBe(4096); expect(rows[1]!.bytes as number).toBeLessThan(sparseSupported ? 40 * MIB : Infinity);
  expect(JSON.stringify(journalRows())).not.toContain(w.root);
  expect(report.totals).toEqual({ removedRoots: 1, removedBytes: expected });
});

test.each(["admission", "dispatch"] as const)("an incomplete process scan at %s retains an expired unregistered root until a clear pass", async boundary => {
  const w = world();
  const directory = make(w, "llv-stage-REFUSE");
  const payload = path.join(directory, "cache", "data"), before = fs.readFileSync(payload);
  const bytes = allocated(directory);
  let snapshot = boundary === "admission" ? unreadableHolder : empty;
  let referenceChecks = 0;
  const held = await runUnregisteredScratchPass(w.store, ports({ scan: () => snapshot,
    references: async () => { referenceChecks++; snapshot = unreadableHolder; return true; } }));
  expect(referenceChecks).toBe(boundary === "admission" ? 0 : 1);
  expect(held).toMatchObject({ examined: 1, removed: 0, removedBytes: 0, kept: { process_scan_unverified: 1 } });
  expect(fs.readFileSync(payload)).toEqual(before);
  expect(journalRows().map(row => row.phase)).toEqual(["skipped"]);
  const clear = await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 11 * MINUTE }));
  expect(clear).toMatchObject({ examined: 1, removed: 1, removedBytes: bytes });
  expect(fs.existsSync(directory)).toBeFalse();
});

test("a live process whose cwd, open file or command line is inside a root keeps it; the wait survives a restart", async () => {
  const w = world();
  const byCwd = make(w, "llv-stage-CWDCWD"), byFd = make(w, "llv-stage-FDFDFD"), byArgument = make(w, "llv-stage-ARGARG"), free = make(w, "llv-stage-FREEEE");
  const scan: ProcessScan = { ownNamespace: "fixture", processes: [
    holder([byCwd]), holder([w.root, path.join(byFd, "cache", "data")]), holder([w.root], [`--cache=${byArgument}/cache`])] };
  const first = (await runUnregisteredScratchPass(w.store, ports({ scan: () => scan })))!;
  expect(first).toMatchObject({ examined: 4, removed: 1, found: 4 });
  expect(first.kept.live_reference).toBe(3);
  expect(names(w)).toEqual(["llv-stage-ARGARG", "llv-stage-CWDCWD", "llv-stage-FDFDFD"]);
  expect(fs.existsSync(free)).toBeFalse();
  expect(journalRows().filter(row => row.phase === "skipped").map(row => [row.path, row.code]).sort())
    .toEqual([["scratch/llv-stage-ARGARG", "live_reference"], ["scratch/llv-stage-CWDCWD", "live_reference"], ["scratch/llv-stage-FDFDFD", "live_reference"]]);
  // The helper restarts one minute later: the kept roots wait, nothing is examined, nothing is journaled again.
  w.restart();
  const second = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + MINUTE })))!;
  expect(second).toMatchObject({ examined: 0, removed: 0, waiting: 3 });
  expect(journalRows().filter(row => row.phase === "skipped")).toHaveLength(3);
  // Eleven minutes on, the processes are gone: all three go.
  const third = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 11 * MINUTE })))!;
  expect(third).toMatchObject({ examined: 3, removed: 3 });
  expect(names(w)).toEqual([]);
  expect(third.totals.removedRoots).toBe(4);
  expect(third.keptByReason).toEqual([]);
});

test.skipIf(process.platform !== "linux")("a real process whose cwd is inside a root keeps it until the process exits", async () => {
  const w = world();
  const used = make(w, "llv-stage-REALPS"), free = make(w, "llv-stage-NOPROC");
  const child = Bun.spawn(["sleep", "300"], { cwd: used, stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => { child.kill(); });
  // The real /proc scan, narrowed to the one process this test started.
  const scan = (directories: readonly string[]): ProcessScan => {
    const all = scanProcesses("/proc", directories);
    return { ...all, processes: all.processes.filter(candidate => candidate.pid === child.pid) };
  };
  expect(scan([used]).processes).toHaveLength(1);
  const first = (await runUnregisteredScratchPass(w.store, ports({ scan })))!;
  expect(first).toMatchObject({ removed: 1 });
  expect(first.kept.live_reference).toBe(1);
  expect(fs.existsSync(used)).toBeTrue();
  expect(fs.existsSync(free)).toBeFalse();
  child.kill();
  await child.exited;
  const second = (await runUnregisteredScratchPass(w.store, ports({ scan, now: () => NOW + 11 * MINUTE })))!;
  expect(second).toMatchObject({ removed: 1, errors: 0 });
  expect(fs.existsSync(used)).toBeFalse();
});

test("a spent time budget stops a pass part-way and the next pass resumes", async () => {
  const w = world();
  for (let index = 0; index < 120; index++) make(w, `llv-stage-T${String(index).padStart(5, "0")}`, { bytes: 512 });
  // Low free space allows 35 s: each removal costs 400 ms on the pass's clock, so the 88th spends it.
  const slow = (clock: ReturnType<typeof manualClock>): UnregisteredScratchPorts["remove"] => async (directory) => { clock.advance(400); fs.rmSync(directory, { recursive: true }); };
  const firstClock = manualClock();
  const first = (await runUnregisteredScratchPass(w.store, ports({ remove: slow(firstClock), monotonic: firstClock.monotonic, availableBytes: () => 30e9 })))!;
  expect(first.removed).toBe(Math.ceil(UNREGISTERED_PRESSURE_LIMITS.budgetMs / 400));
  expect(first.elapsedMs).toBe(first.removed * 400);
  expect(first.deferred).toContain("time budget");
  expect(fs.readdirSync(w.scratch).length).toBe(120 - first.removed);
  const secondClock = manualClock();
  const rest = (await runUnregisteredScratchPass(w.store, ports({ remove: slow(secondClock), monotonic: secondClock.monotonic, availableBytes: () => 30e9, now: () => NOW + MINUTE })))!;
  expect(rest.deferred).toBeNull();
  expect(rest.removed).toBe(120 - first.removed);
  expect(fs.readdirSync(w.scratch)).toEqual([]);
}, 60000);

/** A bind mount as the runtime reports it; the container sees it at `destination`, by default the same path. */
const bind = (source: string, destination: string | null = source) => ({ source, destination });

test("a container that mounts an ancestor at the same path holds nothing; a mount of a root or of a subtree keeps that root", async () => {
  const w = world();
  const { containers: _observer, ...real } = ports();
  const mounted = (...mounts: ReturnType<typeof bind>[]) => ({ ...real, containerMounts: async () => mounts });
  const ancestors = [w.root, path.dirname(w.root), "/"].map(source => bind(source));
  const first = make(w, "llv-stage-ANCEST");
  const viaAncestor = (await runUnregisteredScratchPass(w.store, mounted(...ancestors, bind(w.scratch))))!;
  expect(viaAncestor).toMatchObject({ removed: 1, errors: 0 });
  expect(fs.existsSync(first)).toBeFalse();

  const whole = make(w, "llv-stage-MOUNTD"), sub = make(w, "llv-stage-SUBMNT"), sibling = make(w, "llv-stage-ALONE1");
  const kept = (await runUnregisteredScratchPass(w.store, { ...mounted(bind(whole), bind(path.join(sub, "cache"))), now: () => NOW + MINUTE }))!;
  expect(kept).toMatchObject({ removed: 1, examined: 3 });
  expect(fs.existsSync(whole)).toBeTrue();
  expect(fs.existsSync(sub)).toBeTrue();
  expect(fs.existsSync(sibling)).toBeFalse();
  expect(kept.kept.reference_container_reference_observer_hold).toBe(2);
  // An inventory that could not be read whole proves nothing: both stay.
  const unknown = (await runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => null, now: () => NOW + 12 * MINUTE }))!;
  expect(unknown).toMatchObject({ removed: 0, examined: 2 });
  expect(names(w)).toEqual(["llv-stage-MOUNTD", "llv-stage-SUBMNT"]);
});

test("a container that mounts an ancestor at another path holds the roots: a process in it works under the alias the scan cannot match", async () => {
  const w = world();
  const { containers: _observer, ...real } = ports();
  const aliased = [bind(w.root, "/workspace")];
  const used = make(w, "llv-stage-ALIASD"), idle = make(w, "llv-stage-ALIAS2");
  // The process reports its cwd in its own mount namespace, /workspace for this home.
  const inside: ProcessScan = { ownNamespace: "host-ns", processes: [{ pid: process.pid, namespace: "container-ns", stamped: false, cwd: "/workspace/state/scratch/llv-stage-ALIASD", paths: ["/workspace/state/scratch/llv-stage-ALIASD"], references: [] }] };
  const report = (await runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => aliased, scan: () => inside }))!;
  expect(report).toMatchObject({ removed: 0, examined: 2 });
  expect(report.kept.reference_container_reference_observer_hold).toBe(2);
  expect(names(w)).toEqual(["llv-stage-ALIAS2", "llv-stage-ALIASD"]);
  // An ancestor mount whose destination the runtime did not report holds as well.
  const unknown = (await runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => [bind(w.root, null)], now: () => NOW + 12 * MINUTE }))!;
  expect(unknown).toMatchObject({ removed: 0, examined: 2 });
  expect(fs.existsSync(used) && fs.existsSync(idle)).toBeTrue();
  // The same mount at the same path holds nothing, and the idle root goes while the used one stays through the scan.
  const samePath = { ...real, containerMounts: async () => [bind(w.root)] };
  const live: ProcessScan = { ownNamespace: "host-ns", processes: [{ pid: process.pid, namespace: "container-ns", stamped: false, cwd: used, paths: [used], references: [] }] };
  const same = (await runUnregisteredScratchPass(w.store, { ...samePath, scan: () => live, now: () => NOW + 24 * MINUTE }))!;
  expect(same).toMatchObject({ removed: 1, examined: 2 });
  expect(names(w)).toEqual(["llv-stage-ALIASD"]);
});

/** Two checkouts with a live process in each, and a reader that fails the second one's directory listing on request. */
function consumers(w: World) {
  const made = ["alpha", "beta"].map((name, index) => {
    const checkout = path.join(w.root, `checkout-${name}`), cwd = path.join(checkout, "work");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true }); fs.mkdirSync(cwd);
    return { checkout, cwd, process: { ...holder([cwd]), pid: process.pid + index } };
  });
  return { made, scan: { ownNamespace: "fixture", processes: made.map(consumer => consumer.process) } as ProcessScan };
}

test("a checkout whose link read cannot finish in a tick is finished on the next; reads that completed are not repeated", async () => {
  const w = world();
  const { made, scan } = consumers(w);
  const roots = [make(w, "llv-stage-LINKS1"), make(w, "llv-stage-LINKS2")];
  const { containers: _observer, ...real } = ports();
  const readdirApi = fs.promises as unknown as { readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]> };
  const readdir = readdirApi.readdir.bind(readdirApi);
  const listed: string[] = [];
  let slow = true;
  const observed = spyOn(readdirApi, "readdir").mockImplementation(async (target, options) => {
    if (String(target).startsWith(made[1]!.checkout)) { listed.push(String(target)); if (slow) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget"); }
    else if (String(target).startsWith(made[0]!.checkout)) listed.push(String(target));
    return readdir(target, options);
  });
  const checkoutReads = new Map();
  try {
    const run = (at: number) => runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => [], scan: () => scan, checkoutReads, now: () => NOW + at })
      .then(report => report!);
    const first = await run(0);
    // The inventory is incomplete: no root can be proven, none is touched, and the pass says why.
    expect(first).toMatchObject({ removed: 0, examined: 1, errors: 0 });
    expect(first.deferred).toContain("1 of 2 checkouts still unread");
    for (const root of roots) expect(fs.existsSync(root)).toBeTrue();
    const alphaReads = listed.filter(target => target.startsWith(made[0]!.checkout)).length;
    expect(alphaReads).toBeGreaterThan(0);
    slow = false;
    const second = await run(MINUTE);
    expect(second).toMatchObject({ removed: 2, errors: 0 });
    for (const root of roots) expect(fs.existsSync(root)).toBeFalse();
    // The first checkout's read of the first tick served the second.
    expect(listed.filter(target => target.startsWith(made[0]!.checkout)).length).toBe(alphaReads);
  } finally { observed.mockRestore(); }
});

test("a checkout link into a root still keeps that root once the inventory is complete", async () => {
  const w = world();
  const { made, scan } = consumers(w);
  const linked = make(w, "llv-stage-LINKED"), free = make(w, "llv-stage-NOLINK");
  fs.symlinkSync(path.join(linked, "cache"), path.join(made[0]!.cwd, "cache-link"), "dir");
  const { containers: _observer, ...real } = ports();
  const report = (await runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => [], scan: () => scan }))!;
  expect(report).toMatchObject({ removed: 1, examined: 2, errors: 0 });
  expect(fs.existsSync(linked)).toBeTrue();
  expect(fs.existsSync(free)).toBeFalse();
  expect(report.kept.reference_checkout_link_reference).toBe(1);
});

test("a live checkout whose directory changes on every read does not stop the pass; a link that existed still keeps its root", async () => {
  const w = world();
  const { made, scan } = consumers(w);
  const hot = path.join(made[0]!.checkout, "out");
  fs.mkdirSync(hot);
  const roots = [make(w, "llv-stage-HOT001"), make(w, "llv-stage-HOT002")];
  const linked = make(w, "llv-stage-HOTLNK");
  fs.symlinkSync(path.join(linked, "cache"), path.join(hot, "kept-link"), "dir");
  const { containers: _observer, ...real } = ports();
  const readdirApi = fs.promises as unknown as { readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]> };
  const readdir = readdirApi.readdir.bind(readdirApi);
  let reads = 0;
  // Every listing of the hot directory is followed by a write to it: the version before the read never matches the one after.
  const observed = spyOn(readdirApi, "readdir").mockImplementation(async (target, options) => {
    const listing = await readdir(target, options);
    if (String(target) === hot) { reads++; const at = Date.now() / 1000 - 3_600 + reads; fs.utimesSync(hot, at, at); }
    return listing;
  });
  const checkoutReads = new Map();
  try {
    const first = (await runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => [], scan: () => scan, checkoutReads, now: () => NOW }))!;
    expect(first).toMatchObject({ removed: 2, errors: 0 });
    expect(first.deferred ?? null).toBeNull();
    for (const root of roots) expect(fs.existsSync(root)).toBeFalse();
    expect(fs.existsSync(linked)).toBeTrue();
    expect(first.kept.reference_checkout_link_reference).toBe(1);
    // The hot directory was read again a bounded number of times, then its newest listing stood.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(3);
  } finally { observed.mockRestore(); }
});

test("a retained checkout read is trusted for ten minutes and read again after, so a later link into a root is seen", async () => {
  const w = world();
  const { made, scan } = consumers(w);
  const { containers: _observer, ...real } = ports();
  const checkoutReads = new Map();
  const run = (at: number) => runUnregisteredScratchPass(w.store, { ...real, containerMounts: async () => [], scan: () => scan, checkoutReads, now: () => NOW + at }).then(report => report!);
  make(w, "llv-stage-FIRST1");
  expect(await run(0)).toMatchObject({ removed: 1, errors: 0 });
  const later = make(w, "llv-stage-LATER1");
  fs.symlinkSync(path.join(later, "cache"), path.join(made[1]!.cwd, "late-link"), "dir");
  // Inside the ten minutes the first tick's reads stand; once they are older the link is read and holds the root.
  const afterAge = await run(11 * MINUTE);
  expect(afterAge).toMatchObject({ removed: 0, errors: 0 });
  expect(afterAge.kept.reference_checkout_link_reference).toBe(1);
  expect(fs.existsSync(later)).toBeTrue();
});

test("a process cwd on procfs does not hold an unrelated root, while its open file in another root still does", async () => {
  const w = world();
  const unrelated = make(w, "llv-stage-GONEGO"), used = make(w, "llv-stage-INUSE1");
  const scan: ProcessScan = { ownNamespace: "fixture", processes: [
    holder(["/proc/2147483646/fdinfo"]), holder(["/proc/2147483646/fdinfo", path.join(used, "cache", "data")])] };
  const report = (await runUnregisteredScratchPass(w.store, ports({ scan: () => scan })))!;
  expect(report).toMatchObject({ removed: 1, errors: 0 });
  expect(fs.existsSync(unrelated)).toBeFalse();
  expect(fs.existsSync(used)).toBeTrue();
  expect(report.kept.live_reference).toBe(1);
  expect(report.kept.checkout_unreadable).toBeUndefined();
});

test("activity is the newest entry of the tree: 24 h exactly expires, a nested write keeps an old root", async () => {
  const w = world();
  const exact = make(w, "llv-stage-EXACT1", { age: 24 * HOUR }), almost = make(w, "llv-stage-ALMOST", { age: 24 * HOUR - 1000 });
  const nested = make(w, "llv-stage-NESTED", { age: 40 * HOUR });
  fs.utimesSync(path.join(nested, "cache", "data"), (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
  const report = (await runUnregisteredScratchPass(w.store, ports()))!;
  expect(fs.existsSync(exact)).toBeFalse();
  expect(fs.existsSync(almost)).toBeTrue();
  expect(fs.existsSync(nested)).toBeTrue();
  expect(report.kept.young).toBe(2);
  // Each kept root waits until its own 24 hours end (at least a minute), not a fixed hour.
  const waiting = remembered(w, ledger => ledger.waiting(NOW));
  expect(waiting.get("llv-stage-ALMOST")!.retryAt).toBe(NOW + MINUTE);
  expect(waiting.get("llv-stage-NESTED")!.retryAt).toBe(NOW - 2 * HOUR + 24 * HOUR + 1);
  const later = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 2 * MINUTE })))!;
  expect(later.removed).toBe(1);
  expect(fs.existsSync(almost)).toBeFalse();
});

/** A stage-shaped root whose `cache` directory holds `count` files, every entry last written `age` ago. */
function makeBig(w: World, name: string, count: number, age = 72 * HOUR) {
  const directory = make(w, name, { age });
  for (let n = 0; n < count; n++) fs.writeFileSync(path.join(directory, "cache", `f${String(n).padStart(5, "0")}`), "x");
  setTimes(directory, NOW - age);
  return directory;
}

test("a tree larger than one pass's walk is proven across passes, across a restart, and removed", async () => {
  const w = world();
  const big = makeBig(w, "llv-stage-BIGTRE", 2100);
  const run = (at: number) => runUnregisteredScratchPass(w.store, ports({ now: () => NOW + at, walkEntryLimit: 1000 })).then(report => report!);
  const first = await run(0);
  expect(first).toMatchObject({ removed: 0, examined: 1 });
  expect(first.kept.walk_in_progress).toBe(1);
  expect(first.keptByReason.map(row => row.code)).toEqual(["walk_in_progress"]);
  expect(remembered(w, ledger => ledger.walk("llv-stage-BIGTRE"))).toMatchObject({ entries: 1000 });
  w.restart();
  // The in-progress root is looked at again a minute later, not an hour.
  expect(await run(MINUTE / 2)).toMatchObject({ examined: 0, waiting: 1 });
  const second = await run(MINUTE);
  expect(second).toMatchObject({ removed: 0, examined: 1 });
  expect(remembered(w, ledger => ledger.walk("llv-stage-BIGTRE"))!.entries).toBeGreaterThan(1000);
  const third = await run(2 * MINUTE);
  expect(third).toMatchObject({ removed: 1, examined: 1, errors: 0 });
  expect(fs.existsSync(big)).toBeFalse();
  expect(remembered(w, ledger => ledger.walk("llv-stage-BIGTRE"))).toBeNull();
  expect(journalRows().filter(row => row.phase === "removed")).toHaveLength(1);
  expect(third.keptByReason).toEqual([]);
});

test("a recent write deep inside a tree that needs several passes keeps it, whether the write lands in a part not yet read or changes a directory already being read", async () => {
  const w = world();
  const later = makeBig(w, "llv-stage-LATERW", 2100), midway = makeBig(w, "llv-stage-MIDWAY", 2100);
  const run = (at: number) => runUnregisteredScratchPass(w.store, ports({ now: () => NOW + at, walkEntryLimit: 1000 })).then(report => report!);
  await run(0);
  expect(remembered(w, ledger => [ledger.walk("llv-stage-LATERW"), ledger.walk("llv-stage-MIDWAY")]).every(Boolean)).toBeTrue();
  // A file in the part the walk has not reached is modified, and another root gains a new entry in the directory under way.
  fs.utimesSync(path.join(later, "cache", "f02090"), (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  fs.writeFileSync(path.join(midway, "cache", "newcomer"), "x"); fs.utimesSync(path.join(midway, "cache"), (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
  let report = await run(MINUTE);
  report = await run(2 * MINUTE);
  report = await run(3 * MINUTE);
  expect(fs.existsSync(later) && fs.existsSync(midway)).toBeTrue();
  expect(report.removed).toBe(0);
  expect(remembered(w, ledger => ledger.waiting(NOW + 3 * MINUTE).get("llv-stage-LATERW"))!.code).toBe("young");
  expect(remembered(w, ledger => ledger.waiting(NOW + 3 * MINUTE).get("llv-stage-MIDWAY"))!.code).toBe("young");
  expect(remembered(w, ledger => ledger.walk("llv-stage-LATERW"))).toBeNull();
});

test("a rename inside a directory still waiting to be read keeps the root young and drops the saved walk", async () => {
  const w = world();
  const root = make(w, "llv-stage-RENAME", { age: 72 * HOUR });
  // `b` sorts before `big`, so the walk reads `big` first and saves `b` as pending.
  fs.mkdirSync(path.join(root, "cache", "b"));
  fs.writeFileSync(path.join(root, "cache", "b", "old"), "x");
  fs.mkdirSync(path.join(root, "cache", "big"));
  for (let n = 0; n < 2100; n++) fs.writeFileSync(path.join(root, "cache", "big", `f${String(n).padStart(5, "0")}`), "x");
  setTimes(root, NOW - 72 * HOUR);
  const run = (at: number) => runUnregisteredScratchPass(w.store, ports({ now: () => NOW + at, walkEntryLimit: 1000 })).then(report => report!);
  const first = await run(0);
  expect(first.kept.walk_in_progress).toBe(1);
  expect(remembered(w, ledger => ledger.walk("llv-stage-RENAME"))).not.toBeNull();
  // A rename inside the pending directory changes only that directory's own time.
  fs.renameSync(path.join(root, "cache", "b", "old"), path.join(root, "cache", "b", "new"));
  fs.utimesSync(path.join(root, "cache", "b"), (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  for (const at of [MINUTE, 2 * MINUTE, 3 * MINUTE, 4 * MINUTE]) expect((await run(at)).removed).toBe(0);
  expect(fs.existsSync(root)).toBeTrue();
  expect(remembered(w, ledger => ledger.walk("llv-stage-RENAME"))).toBeNull();
  expect(remembered(w, ledger => ledger.waiting(NOW + 4 * MINUTE).get("llv-stage-RENAME"))!.code).toBe("young");
});

test("a process that references a root while its walk is under way keeps it and ends the walk; a walk older than its span starts over", async () => {
  const w = world();
  const used = makeBig(w, "llv-stage-USEDBG", 2100), slow = makeBig(w, "llv-stage-SLOWBG", 2100);
  const run = (at: number, scan: ProcessScan = empty) => runUnregisteredScratchPass(w.store, ports({ now: () => NOW + at, walkEntryLimit: 1000, scan: () => scan })).then(report => report!);
  await run(0);
  const first = remembered(w, ledger => ledger.walk("llv-stage-SLOWBG"))!;
  const live = (await run(MINUTE, { ownNamespace: "fixture", processes: [holder([path.join(used, "cache")])] }));
  expect(live.kept.live_reference).toBe(1);
  expect(remembered(w, ledger => ledger.walk("llv-stage-USEDBG"))).toBeNull();
  expect(fs.existsSync(used)).toBeTrue();
  // Thirteen hours later the walk of the other root is older than its span: it starts over.
  await run(13 * HOUR);
  const again = remembered(w, ledger => ledger.walk("llv-stage-SLOWBG"))!;
  expect(again.startedAt).toBe(NOW + 13 * HOUR);
  expect(again.startedAt).toBeGreaterThan(first.startedAt);
  expect(again.entries).toBe(1000);
  expect(fs.existsSync(slow)).toBeTrue();
});

test("a redirected scratch parent or a linked root never reaches backups, and a valid sibling is still removed", async () => {
  const w = world();
  const backups = statePath("backups");
  fs.mkdirSync(path.join(backups, "payload", "cache"), { recursive: true });
  fs.writeFileSync(path.join(backups, "payload", "cache", "keep-me"), "backup");
  setTimes(path.join(backups, "payload"), NOW - 90 * HOUR);
  // A root name that is a link into backups, beside a valid expired root and names this pass never owns.
  fs.symlinkSync(path.join(backups, "payload"), path.join(w.scratch, "llv-stage-LINKED"));
  const valid = make(w, "llv-stage-VALID1");
  const foreign = ["llv-stage-config-AbCdEf", "backups", "notes"].map(name => make(w, name));
  const linked = (await runUnregisteredScratchPass(w.store, ports()))!;
  expect(linked).toMatchObject({ removed: 1, scratch: "present" });
  expect(fs.existsSync(valid)).toBeFalse();
  expect(fs.lstatSync(path.join(w.scratch, "llv-stage-LINKED")).isSymbolicLink()).toBeTrue();
  expect(fs.readFileSync(path.join(backups, "payload", "cache", "keep-me"), "utf8")).toBe("backup");
  expect(linked.kept.not_directory).toBe(1);
  for (const directory of foreign) expect(fs.existsSync(directory)).toBeTrue();
  // The scratch parent itself moved into backups with a link left behind: the whole pass refuses.
  const moved = path.join(backups, "moved-scratch");
  fs.renameSync(w.scratch, moved);
  fs.symlinkSync(moved, w.scratch);
  const old = make({ ...w, scratch: moved } as World, "llv-stage-OLDONE");
  const refused = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 5 * MINUTE })))!;
  expect(refused).toMatchObject({ scratch: "refused", removed: 0, errors: 1 });
  expect(fs.existsSync(old)).toBeTrue();
  expect(fs.readFileSync(path.join(backups, "payload", "cache", "keep-me"), "utf8")).toBe("backup");
});

test("evidence, keep markers, Git checkouts, open lanes and recorded owners hold a root; a clean sibling goes", async () => {
  const w = world();
  const keepTop = make(w, "llv-stage-KEEPTP"), keepDeep = make(w, "llv-stage-KEEPDP"), git = make(w, "llv-stage-GITGIT");
  const evidence = make(w, "llv-stage-EVIDNC"), lane = make(w, "llv-stage-LANE01"), owned = make(w, "llv-stage-OWNED1"), clean = make(w, "llv-stage-CLEAN1");
  fs.writeFileSync(path.join(keepTop, ".delegatus-keep"), "");
  fs.writeFileSync(path.join(keepDeep, "cache", ".delegatus-keep"), "");
  fs.mkdirSync(path.join(git, "cache", ".git"));
  for (const directory of [keepTop, keepDeep, git]) setTimes(directory, NOW - 30 * HOUR);
  fs.writeFileSync(path.join(evidence, "cache", "shot.png"), "png");
  setTimes(evidence, NOW - 30 * HOUR);
  nameInReport(path.join(evidence, "cache", "shot.png"));
  // The picture index lives in the cache directory, outside the per-test state.
  cleanups.push(() => fs.rmSync(reportMediaRoot(), { recursive: true, force: true }));
  const report = (await runUnregisteredScratchPass(w.store, ports({
    lanes: () => directory => directory === lane, attributable: directory => directory === owned })))!;
  expect(report.removed).toBe(1);
  expect(names(w)).toEqual(["llv-stage-EVIDNC", "llv-stage-GITGIT", "llv-stage-KEEPDP", "llv-stage-KEEPTP", "llv-stage-LANE01", "llv-stage-OWNED1"]);
  expect(fs.existsSync(clean)).toBeFalse();
  expect(report.kept).toEqual({ keep_marker: 1, tree_keep_marker: 1, tree_git_boundary: 1, linked_evidence: 1, open_lane: 1, attributable_owner: 1 });
});

test("the shared lane predicate keeps a root an open lane works in", async () => {
  const w = world();
  const inside = make(w, "llv-stage-WORKER"), other = make(w, "llv-stage-IDLE01");
  closeAgentRegistryForTests();
  // The lane's repository and its derived worktree both sit inside the scratch root.
  const repo = path.join(inside, "repo");
  fs.mkdirSync(repo);
  setTimes(inside, NOW - 30 * HOUR);
  const closed = finishedLane(repo, "2031-03-01T00:00:00Z");
  closed.runs = [{ stageId: "build", attempts: [{
    n: 1, state: "passed", launchId: "fixture-launch", effectiveRole: closed.stages[0]!.effectiveRole,
    conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: "2031-03-01T00:00:00Z", completedAt: "2031-03-01T00:00:00Z",
    input: null, activatedBy: null, output: null, verdict: null, error: null,
  }] }];
  const lane = { ...closed, ...pipelineIdentity("open-lane", closed.task, repo), id: "open-lane", state: "paused", pausedState: "running",
    closedAt: null } as const;
  savePipelines([lane]);
  cleanups.push(() => { savePipelines([]); closeAgentRegistryForTests(); });
  const report = (await runUnregisteredScratchPass(w.store, { ...ports(), lanes: undefined }))!;
  expect(report).toMatchObject({ removed: 1 });
  expect(fs.existsSync(inside)).toBeTrue();
  expect(fs.existsSync(other)).toBeFalse();
  expect(report.kept.open_lane).toBe(1);
});

test("roots the ledger owns stay with the ledger, while a root adopted without an owner is deleted and forgotten", async () => {
  const w = world();
  const adopted = make(w, "llv-stage-ADOPTD"), owned = path.join(w.scratch, "llv-stage-STAND1");
  fs.mkdirSync(owned, { mode: 0o700 });
  w.store.register({ directory: owned, pipelineId: null, launchId: "standalone-1", retainUntilClose: false, createdAt: NOW - 40 * HOUR });
  expect(w.store.adopt(NOW, w.scratch, 32).adopted).toBe(1);
  expect(w.store.owner(adopted)).toMatchObject({ pipelineId: null, launchId: "adopted" });
  setTimes(owned, NOW - 40 * HOUR); setTimes(adopted, NOW - 40 * HOUR);
  const report = (await runUnregisteredScratchPass(w.store, ports()))!;
  expect(report).toMatchObject({ found: 1, registered: 1, removed: 1 });
  expect(fs.existsSync(owned)).toBeTrue();
  expect(fs.existsSync(adopted)).toBeFalse();
  expect(w.store.owner(adopted)).toBeNull();
  expect(w.store.owner(owned)).not.toBeNull();
});

test.each(["owner", "custody"] as const)("a root acquiring %s during reference inspection is retained at dispatch", async kind => {
  const w = world(), directory = make(w, "llv-stage-LATE01");
  const payload = path.join(directory, "cache", "data"), before = fs.readFileSync(payload);
  const owner = { directory, pipelineId: "active-lane", launchId: "active-launch", retainUntilClose: true, createdAt: NOW };
  let inspected = false;
  const report = await runUnregisteredScratchPass(w.store, ports({
    references: async () => {
      if (kind === "owner") w.store.register(owner);
      inspected = true;
      return true;
    },
    attributable: candidate => kind === "custody" && inspected && candidate === directory,
  }));
  expect(inspected).toBeTrue();
  expect(report).toMatchObject({ examined: 1, removed: 0, removedBytes: 0, kept: { attributable_owner: 1 } });
  expect(fs.readFileSync(payload)).toEqual(before);
  if (kind === "owner") expect(w.store.owner(directory)).toMatchObject({ launchId: owner.launchId, pipelineId: owner.pipelineId });
});

test("finishing removal leaves a newly registered replacement at the original path", async () => {
  const w = world(), directory = make(w, "llv-stage-REUSED");
  const bytes = allocated(directory);
  const report = await runUnregisteredScratchPass(w.store, ports({ remove: async (...args) => {
    await removeTreeWithinAttemptBudget(...args);
    fs.mkdirSync(directory);
    w.store.register({ directory, pipelineId: null, launchId: "replacement-launch", retainUntilClose: false, createdAt: NOW });
    fs.writeFileSync(path.join(directory, "new-payload"), "replacement");
  } }));
  expect(report).toMatchObject({ removed: 1, removedBytes: bytes });
  expect(fs.readFileSync(path.join(directory, "new-payload"), "utf8")).toBe("replacement");
  expect(w.store.owner(directory)?.launchId).toBe("replacement-launch");
});

test("the ordinary pass removes a bounded number of roots, the low-space pass many, oldest first", async () => {
  const w = world();
  // Index 0 is the oldest: its tree was last written 30 h + 59 min ago, the last one 30 h ago.
  const clock = manualClock();
  const fast: UnregisteredScratchPorts["remove"] = async (directory) => { clock.advance(5); fs.rmSync(directory, { recursive: true }); };
  const roots = Array.from({ length: 200 }, (_, index) => make(w, `llv-stage-R${String(index).padStart(5, "0")}`, { age: 30 * HOUR + (199 - index) * MINUTE }));
  expect(UNREGISTERED_ORDINARY_LIMITS.remove).toBe(16);
  const ordinary = (await runUnregisteredScratchPass(w.store, ports({ remove: fast, monotonic: clock.monotonic })))!;
  expect(ordinary).toMatchObject({ removed: 16, trigger: null, limits: UNREGISTERED_ORDINARY_LIMITS });
  expect(roots.slice(0, 16).every(directory => !fs.existsSync(directory))).toBeTrue();
  expect(fs.existsSync(roots[16]!)).toBeTrue();
  expect(ordinary.deferred).toContain("per-pass bound");
  const pressure = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + MINUTE, availableBytes: () => UNREGISTERED_LOW_FREE_BYTES - 1, remove: fast, monotonic: clock.monotonic })))!;
  expect(pressure).toMatchObject({ removed: UNREGISTERED_PRESSURE_LIMITS.remove, trigger: "free-space", limits: UNREGISTERED_PRESSURE_LIMITS });
  expect(roots.slice(0, 16 + 128).every(directory => !fs.existsSync(directory))).toBeTrue();
  expect(fs.existsSync(roots[16 + 128]!)).toBeTrue();
  expect(pressure.elapsedMs).toBe(UNREGISTERED_PRESSURE_LIMITS.remove * 5);
}, 60000);

test("a thousand expired roots are all removed across low-space passes within their bounds", async () => {
  const w = world();
  for (let index = 0; index < 1000; index++) make(w, `llv-stage-M${String(index).padStart(5, "0")}`, { age: 25 * HOUR + index * MINUTE, bytes: 512 });
  const clock = manualClock();
  const fast: UnregisteredScratchPorts["remove"] = async (directory) => { clock.advance(5); fs.rmSync(directory, { recursive: true }); };
  const passes: number[] = [];
  for (let pass = 0; pass < 40 && fs.readdirSync(w.scratch).length; pass++) {
    const report = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + pass * MINUTE, availableBytes: () => 30e9, remove: fast, monotonic: clock.monotonic })))!;
    expect(report.trigger).toBe("free-space");
    expect(report.examined).toBeLessThanOrEqual(UNREGISTERED_PRESSURE_LIMITS.examine);
    expect(report.removed).toBeLessThanOrEqual(UNREGISTERED_PRESSURE_LIMITS.remove);
    expect(report.elapsedMs).toBe(report.removed * 5);
    expect(report.errors).toBe(0);
    passes.push(report.removed);
  }
  expect(fs.readdirSync(w.scratch)).toEqual([]);
  expect(passes).toEqual([128, 128, 128, 128, 128, 128, 128, 104]);
  expect(remembered(w, ledger => ledger.totals().removedRoots)).toBe(1000);
}, 120_000);

test("the free-space trigger fires below 50 GB and on a 10 GB loss in 20 minutes, from persisted readings", async () => {
  const decide = unregisteredScratchTrigger;
  expect(decide([], NOW, 60e9).trigger).toBeNull();
  expect(decide([], NOW, 50e9).trigger).toBeNull();
  expect(decide([], NOW, 49.9e9).trigger).toBe("free-space");
  expect(decide([], NOW, null)).toEqual({ trigger: null, lossBytes: 0 });
  const readings = [{ at: NOW - 15 * MINUTE, freeBytes: 200e9 }];
  expect(decide(readings, NOW, 189e9)).toEqual({ trigger: "loss-rate", lossBytes: 11e9 });
  expect(decide(readings, NOW, 190e9).trigger).toBeNull();
  expect(decide(readings, NOW, 191e9).trigger).toBeNull();
  expect(decide([{ at: NOW - 21 * MINUTE, freeBytes: 200e9 }], NOW, 150e9).trigger).toBeNull();

  const w = world();
  make(w, "llv-stage-WATCH1");
  const reports = [];
  for (const [minute, free] of [[0, 200e9], [10, 189e9], [11, 191e9], [40, 150e9]] as const) {
    w.restart();
    reports.push((await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + minute * MINUTE, availableBytes: () => free })))!);
  }
  expect(reports.map(report => report.trigger)).toEqual([null, "loss-rate", null, null]);
  expect(reports[1]).toMatchObject({ lossBytes: 11e9, limits: UNREGISTERED_PRESSURE_LIMITS });
  expect(reports[3]!.limits).toEqual(UNREGISTERED_ORDINARY_LIMITS);
  expect(remembered(w, ledger => ledger.samples().length)).toBeLessThanOrEqual(41);
  // An unreadable free-space observation never starts the larger pass and is reported.
  const failing = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 50 * MINUTE, availableBytes: () => { throw new Error("statfs failed"); } })))!;
  expect(failing).toMatchObject({ trigger: null, limits: UNREGISTERED_ORDINARY_LIMITS });
  expect(failing.spaceError).toContain("statfs failed");
});

test("a crash mid-delete leaves a tombstone and the next pass finishes it, journaling it as an interrupted removal", async () => {
  const w = world();
  const directory = make(w, "llv-stage-CRASH1");
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "unregisteredScratch.fixture.ts"), "--crash-mid-delete", String(NOW)],
    { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(137);
  const left = names(w);
  expect(fs.existsSync(directory)).toBeFalse();
  expect(left).toHaveLength(1);
  expect(left[0]).toStartWith(`${UNREGISTERED_CLAIM_PREFIX}-`);
  expect(fs.existsSync(path.join(w.scratch, left[0]!, "cache", "data"))).toBeTrue();
  // The crashed pass journaled its intent and never an outcome.
  expect(journalRows().map(row => row.phase)).toEqual(["intent"]);
  const payload = path.join(w.scratch, left[0]!, "cache", "data"), before = fs.readFileSync(payload);
  const held = await runUnregisteredScratchPass(w.store, ports({ scan: () => unreadableHolder, now: () => NOW + MINUTE }));
  expect(held).toMatchObject({ finishedInterrupted: 0, removedBytes: 0, kept: { process_scan_unverified: 1 } });
  expect(fs.readFileSync(payload)).toEqual(before);
  const next = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 12 * MINUTE })))!;
  expect(next).toMatchObject({ finishedInterrupted: 1, errors: 0 });
  expect(next.totals.removedRoots).toBe(1);
  expect(names(w)).toEqual([]);
  const rows = journalRows();
  expect(rows.map(row => row.phase)).toEqual(["intent", "skipped", "intent", "removed"]);
  expect(rows[3]).toMatchObject({ reason: "interrupted-removal-finished", class: "attempt-temp", identity: rows[0]!.identity });
  // Idempotent: a further pass finds nothing to do.
  const again = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 13 * MINUTE })))!;
  expect(again).toMatchObject({ found: 0, finishedInterrupted: 0, removed: 0 });
  // A claim tombstone this pass never recorded is the attempt ledger's, and is left alone. One it recorded
  // that is not the inode its name says is kept, never deleted.
  const uuid = "00000000-0000-0000-0000-000000000000";
  fs.mkdirSync(path.join(w.scratch, `${UNREGISTERED_CLAIM_PREFIX}-3-4-${uuid}`));
  fs.mkdirSync(path.join(w.scratch, `${UNREGISTERED_CLAIM_PREFIX}-1-2-${uuid}`));
  remembered(w, ledger => ledger.beginRemoval("1:2", "llv-stage-GONE01", NOW));
  const forged = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 14 * MINUTE })))!;
  expect(forged.finishedInterrupted).toBe(0);
  expect(forged.kept.path_not_admitted).toBe(1);
  expect(names(w)).toHaveLength(2);
});

test("a failed outcome write while finishing a tombstone neither stops the pass nor loses the removal", async () => {
  const w = world();
  make(w, "llv-stage-CRASH2");
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "unregisteredScratch.fixture.ts"), "--crash-mid-delete", String(NOW)],
    { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(137);
  expect(names(w)).toHaveLength(1);
  const later = make(w, "llv-stage-CRASH3");
  // The disk is too full for the outcome row; the intent rows were written.
  const journal = (phase: string) => { if (phase === "removed") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); };
  const next = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + MINUTE, journal })))!;
  expect(next).toMatchObject({ finishedInterrupted: 1, removed: 1, errors: 0 });
  expect(next.totals.removedRoots).toBe(2);
  expect(names(w)).toEqual([]);
  expect(fs.existsSync(later)).toBeFalse();
});

test("repeated interrupted removals retain the first name and a legacy intent missing it keeps the payload", async () => {
  const w = world(), directory = make(w, "llv-stage-REPEAT");
  const stat = fs.lstatSync(directory), identity = `${stat.dev}:${stat.ino}`;
  const before = fs.readFileSync(path.join(directory, "cache", "data"));
  for (const at of [NOW, NOW + MINUTE]) {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "unregisteredScratch.fixture.ts"), "--crash-mid-delete", String(at)],
      { stdout: "ignore", stderr: "inherit" });
    expect(await child.exited).toBe(137);
    expect(remembered(w, ledger => ledger.removals())).toEqual([{ identity, name: path.basename(directory) }]);
  }
  const [claim] = names(w);
  expect(claim).toStartWith(UNREGISTERED_CLAIM_PREFIX);
  // Older helpers overwrote the original name when resuming a removal.
  remembered(w, ledger => ledger.beginRemoval(identity, claim!, NOW + MINUTE));
  const report = await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 2 * MINUTE }));
  expect(report).toMatchObject({ finishedInterrupted: 0, removedBytes: 0, kept: { path_not_admitted: 1 } });
  expect(fs.readFileSync(path.join(w.scratch, claim!, "cache", "data"))).toEqual(before);
});

test("an unknown holder during a permission retry keeps the claimed tree until a clear pass", async () => {
  const w = world(), directory = make(w, "llv-stage-REPAIR");
  const before = fs.readFileSync(path.join(directory, "cache", "data"));
  let snapshot = empty;
  const held = await runUnregisteredScratchPass(w.store, ports({ scan: () => snapshot,
    remove: (target, started, _run, identity, cpu) => removeTreeWithinAttemptBudget(target, started,
      (async () => {
        snapshot = { ...empty, unverified: true };
        throw Object.assign(new Error("permission denied"), { stderr: "DELEGATUS_RM_CODE:EACCES" });
      }) as never, identity, cpu) }));
  expect(held).toMatchObject({ removed: 0, removedBytes: 0, kept: { process_scan_unverified: 1 } });
  const leftovers = names(w);
  expect(leftovers).toHaveLength(1);
  expect(leftovers[0]).toStartWith(UNREGISTERED_CLAIM_PREFIX);
  expect(fs.readFileSync(path.join(w.scratch, leftovers[0]!, "cache", "data"))).toEqual(before);
  const clear = await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 11 * MINUTE }));
  expect(clear).toMatchObject({ finishedInterrupted: 1, errors: 0 });
  expect(names(w)).toEqual([]);
});

async function interruptUnregisteredRemoval(w: World, original: string) {
  const stat = fs.lstatSync(original), identity = `${stat.dev}:${stat.ino}`;
  const suffix = [8, 4, 4, 4, 12].map(length => "0".repeat(length)).join("-");
  const claim = path.join(w.scratch, `${UNREGISTERED_CLAIM_PREFIX}-${stat.dev}-${stat.ino}-${suffix}`);
  const report = await runUnregisteredScratchPass(w.store, ports({ remove: async target => {
    if (target === original) fs.renameSync(original, claim);
    throw Object.assign(new Error("permission denied"), { code: "EACCES", claimedDirectory: claim });
  } }));
  expect(report).toMatchObject({ removed: 0, errors: 1, kept: { unremovable_permissions: 1 } });
  expect(names(w)).toEqual([path.basename(claim)]);
  w.restart();
  expect(remembered(w, ledger => ledger.removals())).toEqual([{ identity, name: path.basename(original) }]);
  return claim;
}

test.skipIf(process.platform !== "linux").each([
  ["fresh", "open descriptor", "live_reference"],
  ["fresh", "redirected parent", "changed_before_removal"],
  ["replay", "open descriptor", "live_reference"],
  ["replay", "redirected parent", "changed_before_removal"],
] as const)("%s scratch retains its payload when a checkout read races with a %s", async (phase, change, reason) => {
  const w = world(), original = make(w, "llv-stage-RACE01");
  const target = phase === "replay" ? await interruptUnregisteredRemoval(w, original) : original;
  const relative = path.join("cache", "data"), payload = path.join(target, relative), before = fs.readFileSync(payload);
  const checkout = path.join(w.root, "checkout"), backups = statePath("backups");
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  fs.mkdirSync(backups);
  const movedScratch = path.join(backups, "scratch");
  let fd: number | undefined, injected = false, claims = 0;
  const readdirApi = fs.promises as unknown as { readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]> };
  const readdir = readdirApi.readdir.bind(readdirApi);
  const observed = spyOn(readdirApi, "readdir").mockImplementation(async (directory, options) => {
    const listing = await readdir(directory, options);
    if (!injected && directory === checkout) {
      injected = true;
      if (change === "open descriptor") fd = fs.openSync(payload, "r");
      else {
        fs.renameSync(w.scratch, movedScratch);
        fs.symlinkSync(movedScratch, w.scratch, "dir");
      }
    }
    return listing;
  });
  try {
    const report = await runUnregisteredScratchPass(w.store, ports({
      now: () => NOW + (phase === "replay" ? 7 * HOUR : 0),
      scan: () => ({ ...empty, processes: [holder([checkout, ...(fd === undefined ? [] : [fs.readlinkSync(`/proc/self/fd/${fd}`)])])] }),
      references: async () => true,
      remove: async (...args) => { claims++; await removeTreeWithinAttemptBudget(...args); },
    }));
    expect(injected).toBeTrue();
    expect(report).toMatchObject({ removed: 0, finishedInterrupted: 0, errors: 0, kept: { [reason]: 1 } });
    expect(claims).toBe(0);
    const physicalRoot = change === "redirected parent" ? path.join(movedScratch, path.basename(target)) : target;
    expect(fs.readFileSync(path.join(physicalRoot, relative))).toEqual(before);
  } finally {
    observed.mockRestore();
    if (fd !== undefined) fs.closeSync(fd);
  }
});

test.each(["original", "tombstone"] as const)("quarantine replay keeps a report image indexed by its %s name", async indexed => {
  const w = world(), original = make(w, "llv-stage-MEDIA1");
  const relative = path.join("cache", "shot.png");
  fs.writeFileSync(path.join(original, relative), "report image");
  setTimes(original, NOW - 30 * HOUR);
  const claim = await interruptUnregisteredRemoval(w, original);
  nameInReport(path.join(indexed === "original" ? original : claim, relative));
  cleanups.push(() => fs.rmSync(reportMediaRoot(), { recursive: true, force: true }));

  const kept = await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 7 * HOUR }));
  expect(kept).toMatchObject({ finishedInterrupted: 0, removedBytes: 0, errors: 0, kept: { linked_evidence: 1 } });
  expect(fs.readFileSync(path.join(claim, relative), "utf8")).toBe("report image");
  fs.rmSync(path.join(reportMediaRoot(), "index.json"));
  const released = await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 9 * HOUR }));
  expect(released).toMatchObject({ finishedInterrupted: 1, errors: 0 });
  expect(fs.existsSync(claim)).toBeFalse();
});

test.each([["checkout link", "checkout_changed"], ["open lane", "open_lane"], ["custody", "attributable_owner"]] as const)(
  "a %s gained during the final awaited observer prevents a scratch claim", async (change, reason) => {
    const w = world(), original = make(w, "llv-stage-OBSERV"), checkout = path.join(w.root, "checkout");
    const payload = path.join(original, "cache", "data"), before = fs.readFileSync(payload);
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    let observations = 0, changed = false;
    const report = await runUnregisteredScratchPass(w.store, ports({
      scan: () => ({ ...empty, processes: [holder([checkout])] }),
      references: async () => {
        if (++observations === 2) {
          if (change === "checkout link") fs.symlinkSync(original, path.join(checkout, "late-link"), "dir");
          changed = true;
        }
        return true;
      },
      lanes: () => directory => changed && change === "open lane" && directory === original,
      attributable: directory => changed && change === "custody" && directory === original,
    }));
    expect(changed).toBeTrue();
    expect(report).toMatchObject({ removed: 0, errors: 0, kept: { [reason]: 1 } });
    expect(fs.readFileSync(payload)).toEqual(before);
  },
);

test.skipIf(process.platform !== "linux")("the same original-path argument holds a permission retry across a helper restart", async () => {
  const w = world(), directory = make(w, "llv-stage-ORIGIN");
  const before = fs.readFileSync(path.join(directory, "cache", "data")), bytes = allocated(directory);
  const proc = path.join(w.root, "proc");
  fs.mkdirSync(proc);
  fs.symlinkSync("/proc/self", path.join(proc, "self"));
  const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume(); console.log('ready')", "--", directory],
    { cwd: w.root, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  try {
    const reader = child.stdout.getReader();
    try { expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n"); }
    finally { reader.releaseLock(); }
    fs.symlinkSync(`/proc/${child.pid}`, path.join(proc, String(child.pid)));
    const scan = () => scanProcesses(proc);
    expect(scan().processes[0]?.references).toContain(directory);
    // Supply the first helper the argv observation made by the holder's
    // parent. Linux may refuse a sibling helper access to its /proc links.
    const helper = Bun.spawn([process.execPath, path.join(import.meta.dir, "unregisteredScratch.fixture.ts"),
      "--hold-at-permission-retry", String(NOW)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    helper.stdin.write(JSON.stringify({ ...empty, processes: [{ pid: child.pid, namespace: null, stamped: false, paths: [], references: [directory] }] }));
    await helper.stdin.end();
    const first = await new Response(helper.stdout).json();
    expect(await helper.exited).toBe(0);
    expect(first).toMatchObject({ removed: 0, removedBytes: 0, kept: { live_reference: 1 } });
    const [claim] = names(w);
    expect(claim).toStartWith(UNREGISTERED_CLAIM_PREFIX);
    const payload = path.join(w.scratch, claim!, "cache", "data");
    expect(fs.readFileSync(payload)).toEqual(before);
    const held = await runUnregisteredScratchPass(w.store, ports({ scan, now: () => NOW + 11 * MINUTE }));
    expect(held).toMatchObject({ finishedInterrupted: 0, removedBytes: 0, kept: { live_reference: 1 } });
    expect(fs.readFileSync(payload)).toEqual(before);
    expect(remembered(w, ledger => ledger.removals().map(row => row.name))).toEqual([path.basename(directory)]);
  } finally {
    child.kill();
    await child.exited;
  }
  const clear = await runUnregisteredScratchPass(w.store, ports({ scan: () => scanProcesses(proc), now: () => NOW + 22 * MINUTE }));
  expect(clear).toMatchObject({ finishedInterrupted: 1, removedBytes: bytes, totals: { removedRoots: 1, removedBytes: bytes } });
  expect(names(w)).toEqual([]);
});

test("a tree this user cannot remove is kept and counted, and finished when the block lifts", async () => {
  const w = world();
  const blocked = make(w, "llv-stage-LOCKED"), readOnly = make(w, "llv-stage-READON");
  // A read-only directory holding a file stops rm; the owner-write repair clears it.
  fs.chmodSync(path.join(readOnly, "cache"), 0o555);
  cleanups.push(() => { try { fs.chmodSync(path.join(readOnly, "cache"), 0o755); } catch { /* Already removed. */ } });
  const lockedStat = fs.lstatSync(blocked), lockedIdentity = `${lockedStat.dev}:${lockedStat.ino}`;
  let refusals = 0;
  // The first two removals of this one tree are refused after it moved to a tombstone.
  const refusing: UnregisteredScratchPorts["remove"] = async (directory, started, run, identity, cpu) => {
    if (identity !== lockedIdentity || refusals >= 2) return removeTreeWithinAttemptBudget(directory, started, run, identity, cpu);
    refusals++;
    const tombstone = path.join(w.scratch, `${UNREGISTERED_CLAIM_PREFIX}-${identity.replace(":", "-")}-00000000-0000-0000-0000-00000000000${refusals}`);
    fs.renameSync(directory, tombstone);
    throw Object.assign(new Error("permission denied"), { code: "EACCES", claimedDirectory: tombstone });
  };
  const first = (await runUnregisteredScratchPass(w.store, ports({ remove: refusing })))!;
  expect(first.removed).toBe(1);
  expect(fs.existsSync(readOnly)).toBeFalse();
  expect(first.kept.unremovable_permissions).toBe(1);
  expect(fs.existsSync(blocked)).toBeFalse();
  expect(names(w)).toHaveLength(1);
  expect(journalRows().some(row => row.phase === "refused" && row.code === "unremovable_permissions")).toBeTrue();
  // Within six hours the tombstone waits; afterwards its removal is retried and finishes.
  expect((await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + HOUR, remove: refusing })))!).toMatchObject({ waiting: 1, finishedInterrupted: 0 });
  const later = (await runUnregisteredScratchPass(w.store, ports({ now: () => NOW + 7 * HOUR, remove: refusing })))!;
  expect(later.finishedInterrupted).toBe(1);
  expect(names(w)).toEqual([]);
});

test("a failed intent write leaves the tree in place, and a dry run removes and journals nothing", async () => {
  const w = world();
  const directory = make(w, "llv-stage-JRNL01");
  fs.mkdirSync(statePath("disk-cleaner", "ordinary-2031-03-10.ndjson"), { recursive: true });
  const blocked = (await runUnregisteredScratchPass(w.store, ports()))!;
  expect(blocked).toMatchObject({ removed: 0, errors: 1 });
  expect(blocked.kept.journal_unavailable).toBe(1);
  expect(fs.existsSync(path.join(directory, "cache", "data"))).toBeTrue();
  fs.rmSync(statePath("disk-cleaner", "ordinary-2031-03-10.ndjson"), { recursive: true });
  const dry = (await runUnregisteredScratchPass(w.store, ports({ mode: "dry-run", now: () => NOW + 2 * HOUR })))!;
  expect(dry).toMatchObject({ mode: "dry-run", wouldRemove: 1, removed: 0, journal: null });
  expect(fs.existsSync(directory)).toBeTrue();
  expect(journalRows()).toEqual([]);
  expect(remembered(w, ledger => ledger.totals())).toEqual({ removedRoots: 0, removedBytes: 0, last: expect.anything() });
});

test("a new day's journal prunes the writer's own files older than thirty days", async () => {
  const w = world();
  const dir = statePath("disk-cleaner");
  fs.mkdirSync(dir, { recursive: true });
  // A Cleaner pass journal is named by its id; it is not this writer's file and must stay.
  const passJournal = `${["11111111", "2222", "4333", "8444", "555555555555"].join("-")}.ndjson`;
  for (const name of ["ordinary-2031-01-01.ndjson", "ordinary-2031-02-20.ndjson", "latest.json", passJournal]) fs.writeFileSync(path.join(dir, name), "{}\n");
  make(w, "llv-stage-PRUNE1");
  await runUnregisteredScratchPass(w.store, ports());
  expect(fs.readdirSync(dir).sort()).toEqual([passJournal, "latest.json", "ordinary-2031-02-20.ndjson", "ordinary-2031-03-10.ndjson"]);
});

test("the production tick runs the pass first, reports unregistered totals and the last pass, and survives a restart", async () => {
  const w = world();
  const real = Date.now();
  const roots = ["llv-stage-PROD01", "llv-stage-PROD02", "llv-stage-PROD03"].map(name => {
    const directory = make(w, name);
    setTimes(directory, real - 30 * HOUR);
    return directory;
  });
  const young = make(w, "llv-stage-YOUNG1");
  setTimes(young, real - HOUR);
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" };
  const report = (await runAttemptTempSweep({ scan: () => empty, references: async () => true, availableBytes: () => 40e9 }, env))!;
  expect(report.unregistered).toMatchObject({ removed: 3, trigger: "free-space", errors: 0, found: 4, scratch: "present" });
  for (const directory of roots) expect(fs.existsSync(directory)).toBeFalse();
  expect(fs.existsSync(young)).toBeTrue();
  const written = JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8"));
  expect(written.unregistered.totals.removedRoots).toBe(3);
  expect(written.unregistered.last).toMatchObject({ removed: 3, trigger: "free-space", examined: 4 });
  expect(written.unregistered.keptByReason).toEqual([expect.objectContaining({ code: "young", count: 1 })]);
  expect(written.summary).toContain("Unregistered scratch: 4 roots without an owner");
  expect(written.summary).toContain("free space is below 50 GB");
  expect(written.summary).toContain("Removed in total 3 roots");
  expect(written.summary).toContain("Journal: disk-cleaner/ordinary-");
  // The next tick, in a fresh ledger connection, still reports the totals and the waiting root.
  w.restart();
  const next = (await runAttemptTempSweep({ scan: () => empty, references: async () => true, availableBytes: () => 400e9 }, env))!;
  expect(next.unregistered).toMatchObject({ removed: 0, examined: 0, waiting: 1, trigger: null });
  expect(next.unregistered!.totals.removedRoots).toBe(3);
  expect(next.unregistered!.last).toMatchObject({ removed: 3 });
});
