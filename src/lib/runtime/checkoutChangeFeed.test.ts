import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { scanProcesses, type ProcessScan } from "@/lib/tempSweep";
import { SWEEP_RECYCLE_RSS_BYTES } from "@/lib/maintenance/limits";
import { attemptProcessReferencesClear, attemptReferencesClear, checkoutMemoryCheckpoint, RepositoryLinkInventory, type RetainedCheckoutReads } from "./attemptTempFilesystem";
import { CheckoutChangeFeed, CheckoutFeedUnavailable } from "./checkoutChangeFeed";

const linux = test.skipIf(process.platform !== "linux");
const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function fixture(directories = 0) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-change-feed-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout"), scratch = path.join(root, "scratch");
  for (const directory of [path.join(checkout, ".git/objects"), path.join(checkout, "src"), scratch]) fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < directories; index++) fs.mkdirSync(path.join(checkout, "src", `package-${index}`));
  const feed = CheckoutChangeFeed.open()!;
  cleanup.push(() => feed.close());
  return { root, checkout, scratch, feed, inventory: new RepositoryLinkInventory({ feed }) };
}
const walked = async (checkout: string) => (await new RepositoryLinkInventory().targets(checkout)).sort();

linux("a quiet checkout answers every proof from one read", async () => {
  const f = fixture(2), other = path.join(f.scratch, "other");
  fs.symlinkSync(other, path.join(f.checkout, "src/cache")); fs.writeFileSync(path.join(f.checkout, "src/file"), "one");
  expect(await f.inventory.targets(f.checkout)).toEqual([other]);
  for (let proof = 0; proof < 3; proof++) {
    f.inventory.beginProof();
    // What a file holds names nothing, so writing one is no change of the checkout.
    fs.writeFileSync(path.join(f.checkout, "src/file"), `again ${proof}`);
    expect(await f.inventory.targets(f.checkout)).toEqual([other]);
    expect(f.inventory.unchangedAll()).toBeTrue();
    expect(f.inventory.feedCurrent()).toBeTrue();
  }
  // Another sweep of the same tick takes the read over.
  const second = new RepositoryLinkInventory({ feed: f.feed });
  expect(await second.targets(f.checkout)).toEqual([other]);
  expect([f.inventory.walks, second.walks]).toEqual([[f.checkout], []]);
});

const CHANGES = {
  "directory mode change": f => fs.chmodSync(path.join(f.checkout, "src"), 0o750),
  "new file": f => fs.writeFileSync(path.join(f.checkout, "src/new"), ""),
  "removed file": f => fs.rmSync(path.join(f.checkout, "src/entry")),
  "new link": f => fs.symlinkSync(path.join(f.scratch, "held"), path.join(f.checkout, "src/cache")),
  "link put over a file": f => { fs.symlinkSync(path.join(f.scratch, "held"), path.join(f.root, "next")); fs.renameSync(path.join(f.root, "next"), path.join(f.checkout, "src/entry")); },
  "directory moved in": f => { fs.mkdirSync(path.join(f.root, "staged")); fs.symlinkSync(path.join(f.scratch, "held"), path.join(f.root, "staged/cache")); fs.renameSync(path.join(f.root, "staged"), path.join(f.checkout, "installed")); },
  "directory moved away and back": f => { fs.renameSync(path.join(f.checkout, "src"), path.join(f.root, "away")); fs.renameSync(path.join(f.root, "away"), path.join(f.checkout, "src")); },
  "replaced checkout": f => { fs.renameSync(f.checkout, path.join(f.root, "old")); fs.mkdirSync(path.join(f.checkout, ".git"), { recursive: true }); fs.mkdirSync(path.join(f.checkout, "src")); fs.symlinkSync(path.join(f.scratch, "held"), path.join(f.checkout, "cache")); },
  "directory above moved away and back": f => { fs.renameSync(f.root, `${f.root}-away`); fs.renameSync(`${f.root}-away`, f.root); },
  "name text cannot carry": f => fs.mkdirSync(lostName(f.checkout)),
} satisfies Record<string, (f: ReturnType<typeof fixture>) => void>;
linux.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])("a %s during a proof refuses it, and only a later proof reads again", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held");
  fs.mkdirSync(held); fs.writeFileSync(path.join(f.checkout, "src/entry"), "");
  f.inventory.beginProof();
  await f.inventory.targets(f.checkout);
  CHANGES[kind](f);
  expect(f.inventory.unchangedAll()).toBeFalse();
  expect(f.inventory.feedCurrent()).toBeFalse();
  await expect(f.inventory.targets(f.checkout)).rejects.toThrow("checkout changed during the removal proof");
  expect(f.inventory.walks).toHaveLength(1);
  f.inventory.beginProof();
  if (kind === "name text cannot carry") { await expect(f.inventory.targets(f.checkout)).rejects.toMatchObject({ code: "EILSEQ" }); return; }
  const linked = ["new link", "link put over a file", "directory moved in", "replaced checkout"].includes(kind);
  expect(await f.inventory.targets(f.checkout)).toEqual(linked ? [held] : []);
  expect(f.inventory.unchangedAll()).toBeTrue();
});

linux("changes inside .git and beside the checkout void nothing", async () => {
  const f = fixture();
  await f.inventory.targets(f.checkout);
  fs.writeFileSync(path.join(f.checkout, ".git/objects/pack"), "");
  fs.writeFileSync(path.join(f.root, "beside"), "");
  expect(f.inventory.unchangedAll()).toBeTrue();
});

linux.each(["inner", "outer"] as const)("nested checkouts share watches, and a change in the inner one voids both (%s read again)", async again => {
  const f = fixture(), inner = path.join(f.checkout, "worktrees/inner"), held = path.join(f.scratch, "held");
  fs.mkdirSync(path.join(inner, ".git"), { recursive: true }); fs.mkdirSync(path.join(inner, "node_modules"));
  for (const checkout of [f.checkout, inner]) await f.inventory.targets(checkout);
  fs.renameSync(path.join(inner, "node_modules"), path.join(inner, "old")); fs.mkdirSync(path.join(inner, "node_modules"));
  // One of them is read again while the other's void read still holds the shared watches.
  const first = again === "inner" ? inner : f.checkout, second = again === "inner" ? f.checkout : inner;
  expect(await f.inventory.targets(first)).toEqual([]);
  fs.symlinkSync(held, path.join(inner, "node_modules/cache"));
  expect(f.inventory.unchangedAll()).toBeFalse();
  for (const checkout of [second, first]) expect(await f.inventory.targets(checkout)).toEqual([held]);
  expect(f.inventory.unchangedAll()).toBeTrue();
  // A change of the outer checkout alone leaves the inner one's read.
  fs.writeFileSync(path.join(f.checkout, "src/file"), "");
  expect(await new RepositoryLinkInventory({ feed: f.feed }).targets(inner)).toEqual([held]);
  const walks = f.inventory.walks.length;
  await f.inventory.targets(inner);
  expect(f.inventory.walks).toHaveLength(walks);
  expect(f.inventory.unchangedAll()).toBeFalse();
});

linux("proving a checkout unchanged costs the same whatever its size", async () => {
  const cost = async (directories: number) => {
    const f = fixture(directories);
    await f.inventory.targets(f.checkout);
    expect(f.feed.size).toBeGreaterThan(directories);
    const reads = spyOn(fs, "lstatSync");
    try {
      expect(f.inventory.unchangedAll()).toBeTrue();
      const watches = f.inventory.mutationDirectories().length;
      expect(f.inventory.feedCurrent()).toBeTrue();
      return { reads: reads.mock.calls.length, watches };
    } finally { reads.mockRestore(); }
  };
  expect(await cost(600)).toEqual(await cost(6));
});

linux("an alias pointed elsewhere outside every checkout refuses, and each hop is watched", async () => {
  const f = fixture(), held = path.join(f.scratch, "held");
  const [first, second, end] = ["first/alias", "second/alias", "end"].map(name => path.join(f.root, name)) as [string, string, string];
  for (const directory of [held, path.dirname(first), path.dirname(second), end]) fs.mkdirSync(directory);
  fs.symlinkSync(end, second); fs.symlinkSync(second, first);
  fs.symlinkSync(first, path.join(f.checkout, "cache"));
  await f.inventory.targets(f.checkout);
  const watches = f.inventory.mutationDirectories();
  for (const alias of [first, second]) expect(watches.some(watch => typeof watch !== "string" && "entries" in watch
    && watch.directory === path.dirname(alias) && watch.entries?.includes(path.basename(alias)))).toBeTrue();
  expect(f.inventory.unchangedAll()).toBeTrue();
  fs.rmSync(second); fs.symlinkSync(held, second);
  expect(f.inventory.unchangedAll()).toBeFalse();
  expect(await f.inventory.targets(f.checkout)).toContain(held);
});

/** A name that is not valid UTF-8, which text cannot carry. */
const lostName = (directory: string, name = "d") => Buffer.concat([Buffer.from(`${directory}/${name}`), Buffer.from([0xff])]);

linux.each(["first walk", "resumed walk", "unfed walk"] as const)("a directory whose name is not valid UTF-8 refuses the %s", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held"), lost = lostName(path.join(f.checkout, "src"));
  fs.mkdirSync(lost);
  fs.symlinkSync(held, Buffer.concat([lost, Buffer.from("/cache")]));
  // What a walk before this check saved: the parent lists the lost name.
  const saved = new Map([f.checkout, path.join(f.checkout, "src")].map((directory, index) => {
    const stat = fs.lstatSync(directory);
    return [directory, { version: { path: directory, identity: `${stat.dev}:${stat.ino}`, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
      birthtimeMs: stat.birthtimeMs, children: index ? [lost.toString()] : [path.join(f.checkout, "src")], links: [] }];
  }));
  const inventory = kind === "first walk" ? f.inventory : new RepositoryLinkInventory(kind === "unfed walk" ? {}
    : { feed: f.feed, progress: { loadCheckoutLinks: () => saved, saveCheckoutLinks: () => {} } });
  await expect(inventory.targets(f.checkout)).rejects.toMatchObject({ code: "EILSEQ" });
  // The same directory with a name that can be read back is walked.
  fs.renameSync(lost, path.join(f.checkout, "src/d\uFFFD"));
  expect(await new RepositoryLinkInventory({ feed: f.feed }).targets(f.checkout)).toEqual([held]);
});

linux.each(["not valid UTF-8", "ASCII"] as const)("a link target that is %s", async kind => {
  const f = fixture();
  fs.symlinkSync(kind === "ASCII" ? path.join(f.root, "d") : lostName(f.root), path.join(f.checkout, "cache"));
  if (kind === "ASCII") expect(await f.inventory.targets(f.checkout)).toEqual([path.join(f.root, "d")]);
  else await expect(f.inventory.targets(f.checkout)).rejects.toMatchObject({ code: "EILSEQ" });
});

/** Runs one call with the directory above the checkout moved away. */
function awayDuring(f: ReturnType<typeof fixture>, method: "lstatSync" | "readlinkSync", at: string) {
  const real = fs[method] as (...input: unknown[]) => unknown, state = { fired: false };
  const spy = spyOn(fs, method).mockImplementation(((...input: unknown[]) => {
    if (state.fired || input[0] !== at) return real(...input);
    state.fired = true;
    fs.renameSync(f.root, `${f.root}-away`);
    try { return real(...input); } finally { fs.renameSync(`${f.root}-away`, f.root); }
  }) as never);
  cleanup.push(() => spy.mockRestore());
  return state;
}

linux.each([["fed", "lstatSync"], ["fed", "readlinkSync"], ["unfed", "lstatSync"], ["unfed", "readlinkSync"]] as const)(
  "a %s walk whose %s falls while a directory above the checkout is away refuses", async (kind, method) => {
    const f = fixture(1), held = path.join(f.scratch, "held"), one = path.join(f.checkout, "src/package-0"), link = path.join(one, "cache");
    fs.symlinkSync(held, link);
    const inventory = kind === "fed" ? f.inventory : new RepositoryLinkInventory();
    const away = awayDuring(f, method, method === "lstatSync" ? one : link);
    await expect(inventory.targets(f.checkout)).rejects.toThrow("checkout changed");
    expect(away.fired).toBeTrue();
    expect(await inventory.targets(f.checkout)).toEqual([held]);
  });

linux.each(["fed", "unfed"] as const)("an entry made while the %s walk runs refuses it", async kind => {
  const f = fixture(3), inventory = kind === "fed" ? f.inventory : new RepositoryLinkInventory();
  const lstat = fs.lstatSync;
  let made = false;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((file: string, options: never) => {
    // The checkout's own listing was read before any package is visited.
    if (!made && file === path.join(f.checkout, "src/package-1")) { made = true; fs.symlinkSync(f.scratch, path.join(f.checkout, "cache")); }
    return lstat(file, options);
  }) as never);
  cleanup.push(() => spy.mockRestore());
  await expect(inventory.targets(f.checkout)).rejects.toThrow("checkout changed");
  expect(made).toBeTrue();
  expect(await inventory.targets(f.checkout)).toEqual([f.scratch]);
});

linux("a read a later tick resumes is void when anything changed between them", async () => {
  const f = fixture(2), retained: RetainedCheckoutReads = new Map(), held = path.join(f.scratch, "held");
  const tick = () => { const feed = CheckoutChangeFeed.open()!; cleanup.push(() => feed.close()); return new RepositoryLinkInventory({ feed, retained }); };
  const first = tick(), second = tick(), third = tick();
  expect(await first.targets(f.checkout)).toEqual([]);
  expect(await second.targets(f.checkout)).toEqual([]);
  expect(second.walks).toEqual([]);
  // The resumed read is watched like one this tick made.
  fs.symlinkSync(held, path.join(f.checkout, "src/package-1/cache"));
  expect(second.unchangedAll()).toBeFalse();
  expect(await third.targets(f.checkout)).toEqual([held]);
  expect(third.walks).toEqual([f.checkout]);
});

linux.each(["not valid UTF-8", "ASCII"] as const)("an outside link through a directory whose name is %s", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held"), out = path.join(f.root, "out"), alias = path.join(out, "alias"), readable = kind === "ASCII";
  const directory = readable ? Buffer.from(path.join(out, "d")) : lostName(out), hop = Buffer.concat([directory, Buffer.from("/x")]);
  fs.mkdirSync(out); fs.mkdirSync(directory); fs.symlinkSync(path.join(held, "later"), hop); fs.symlinkSync(hop, alias);
  const uses = (argument: string): ProcessScan => ({ ownNamespace: null, processes: [{ pid: 2_000_000_001, namespace: null, stamped: false,
    cwd: f.scratch, paths: [f.scratch], references: ["tool", argument] }] });
  // A process may name the alias, or the directory itself in text that lost it.
  expect(attemptProcessReferencesClear(held, held, uses(alias))).toBeFalse();
  expect(attemptProcessReferencesClear(held, held, uses(hop.toString()))).toBeFalse();
  expect(attemptProcessReferencesClear(held, held, uses(path.join(out, "other\uFFFD")))).toBe(readable);
  fs.symlinkSync(alias, path.join(f.checkout, "src/cache"));
  if (readable) expect(await f.inventory.targets(f.checkout)).toContain(path.join(held, "later"));
  else await expect(f.inventory.targets(f.checkout)).rejects.toMatchObject({ code: "EILSEQ" });
});

linux.each(["live", "removed"] as const)("a process in a %s directory whose name is not valid UTF-8", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held"), proc = path.join(f.root, "proc"), lost = lostName(f.checkout);
  fs.mkdirSync(held); fs.mkdirSync(lost); fs.symlinkSync(held, path.join(f.checkout, "cache"));
  const child = spawn("sh", ["-c", 'cd "$1"/d* && echo up && exec sleep 60', "fixture", f.checkout], { cwd: f.root, stdio: ["ignore", "pipe", "ignore"], env: { NODE_ENV: "test", PATH: process.env.PATH } });
  cleanup.push(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");
  if (kind === "removed") fs.rmdirSync(lost);
  fs.mkdirSync(proc); fs.symlinkSync(`/proc/${child.pid}`, path.join(proc, String(child.pid)));
  const clear = attemptReferencesClear(held, held, scanProcesses(proc), async () => true, f.inventory);
  if (kind === "removed") expect(await clear).toBeTrue();
  else await expect(clear).rejects.toMatchObject({ code: "EILSEQ", message: `process working directory is not valid UTF-8: ${lost}` });
});

linux("a full queue voids every read", async () => {
  const f = fixture(), held = path.join(f.scratch, "held"), quiet = path.join(f.root, "quiet");
  fs.mkdirSync(path.join(quiet, ".git"), { recursive: true });
  await f.inventory.targets(f.checkout); await f.inventory.targets(quiet);
  const limit = Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8"));
  for (let index = 0; index <= limit; index++) fs.closeSync(fs.openSync(path.join(f.checkout, "src", `f${index}`), "w"));
  // This one falls off the end of the full queue.
  fs.symlinkSync(held, path.join(f.checkout, "cache"));
  // A checkout nothing happened in lost its events with the others.
  expect(f.inventory.feedCurrent()).toBeFalse();
  expect(await new RepositoryLinkInventory({ feed: f.feed }).targets(quiet)).toEqual([]);
  expect(await f.inventory.targets(f.checkout)).toEqual([held]);
}, 60_000);

linux("a checkout the kernel refuses to watch keeps the directory validation", async () => {
  const f = fixture(3);
  const watch = spyOn(f.feed, "watch").mockImplementation((_checkout, directory) => {
    if (directory.endsWith("package-1")) throw new CheckoutFeedUnavailable("checkout directory watch unavailable");
    return true;
  });
  cleanup.push(() => watch.mockRestore());
  expect(await f.inventory.targets(f.checkout)).toEqual([]);
  expect(f.inventory.mutationDirectories()).toContainEqual({ directory: path.join(f.checkout, "src/package-1"), content: false });
  expect(f.inventory.unchangedAll()).toBeTrue();
  // Timestamps cannot tell a link from a file, so any new entry refuses.
  fs.writeFileSync(path.join(f.checkout, "src/package-1/file"), "");
  expect(f.inventory.unchangedAll()).toBeFalse();
});

test("memory checkpoints add up across small checkouts", () => {
  const rss = spyOn(process.memoryUsage, "rss").mockReturnValue(SWEEP_RECYCLE_RSS_BYTES), gc = spyOn(Bun, "gc").mockImplementation(() => 0);
  try {
    for (let step = 0; step < 100 * 2_000; step++) checkoutMemoryCheckpoint();
    expect(gc.mock.calls.length).toBeGreaterThanOrEqual(3);
    gc.mockClear(); rss.mockReturnValue(SWEEP_RECYCLE_RSS_BYTES - 1);
    checkoutMemoryCheckpoint(200_000);
    expect(gc).not.toHaveBeenCalled();
  } finally { rss.mockRestore(); gc.mockRestore(); }
});

linux("an event drained while checking a later checkout still revokes the first", async () => {
  const f = fixture(), other = path.join(f.root, "other");
  fs.mkdirSync(other);
  await f.inventory.targets(f.checkout);
  await f.inventory.targets(other);
  const last = f.feed.begin(other);
  const current = last.current.bind(last);
  const change = spyOn(last, "current").mockImplementation(() => {
    fs.symlinkSync(f.scratch, path.join(f.checkout, "late"));
    return current();
  });
  try { expect(f.inventory.feedCurrent()).toBeFalse(); }
  finally { change.mockRestore(); }
});

linux("a replaced working directory leaves other process inputs visible", async () => {
  const f = fixture(), gone = path.join(f.root, "gone");
  fs.writeFileSync(gone, "reused name");
  const clear = (paths: string[]) => attemptReferencesClear(f.scratch, f.scratch,
    { ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, cwd: gone, paths: [gone, ...paths] }] },
    async () => true, f.inventory);
  expect(await clear([])).toBeTrue();
  expect(await clear([f.scratch])).toBeFalse();
});

linux("rewritten browser arguments keep embedded aliases and paths with spaces", () => {
  const f = fixture(), browser = path.join(f.root, "browser"), alias = path.join(f.root, "profile cache");
  fs.writeFileSync(browser, "");
  fs.symlinkSync(f.scratch, alias);
  const clear = (args: string) => {
    const line = browser + " --type=renderer --features=" + "a".repeat(512) + args;
    return attemptProcessReferencesClear(f.scratch, f.scratch, { ownNamespace: null, processes: [
      { pid: 41, namespace: null, stamped: false, paths: [line], references: [line] },
    ] });
  };
  const stat = spyOn(fs, "lstatSync");
  try {
    expect(clear("")).toBeTrue();
    expect(clear(' --profile="' + alias + '/next"')).toBeFalse();
    expect(clear(" --profile=" + alias + "/next --other")).toBeFalse();
    expect(clear(" --profile=" + f.scratch)).toBeFalse();
    expect(stat.mock.calls.some(([file]) => String(file).includes("--features="))).toBeFalse();
  } finally { stat.mockRestore(); }
});

linux("flag-like text in a valid path still protects the destination", () => {
  const f = fixture(), alias = path.join(f.root, "cache --profile=active");
  fs.symlinkSync(f.scratch, alias);
  expect(attemptProcessReferencesClear(f.scratch, f.scratch, { ownNamespace: null, processes: [
    { pid: 41, namespace: null, stamped: false, paths: [], references: [alias] },
  ] })).toBeFalse();
});
