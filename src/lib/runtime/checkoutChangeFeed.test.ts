import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import type { ProcessScan } from "@/lib/tempSweep";
import { SWEEP_RECYCLE_RSS_BYTES } from "@/lib/maintenance/limits";
import { attemptProcessReferencesClear, checkoutMemoryCheckpoint, RepositoryLinkInventory } from "./attemptTempFilesystem";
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

linux("ordinary writes leave a fed checkout valid without another walk", async () => {
  const f = fixture();
  await f.inventory.targets(f.checkout);
  for (let index = 0; index < 50; index++) {
    fs.writeFileSync(path.join(f.checkout, "src", `file-${index}`), "");
    expect(f.inventory.unchangedAll()).toBeTrue();
  }
  fs.rmSync(path.join(f.checkout, "src/file-3"));
  fs.mkdirSync(path.join(f.checkout, "build/nested"), { recursive: true });
  expect(f.inventory.unchangedAll()).toBeTrue();
  await f.inventory.targets(f.checkout);
  expect(f.inventory.walks).toEqual([f.checkout]);
});

linux.each(["new link", "link in a new directory", "link in a moved directory", "replaced file"] as const)(
  "a %s into a root refuses it and clears another", async kind => {
    const f = fixture(), held = path.join(f.scratch, "held"), other = path.join(f.scratch, "other");
    fs.mkdirSync(held); fs.mkdirSync(other);
    fs.writeFileSync(path.join(f.checkout, "src/entry"), "");
    await f.inventory.targets(f.checkout);
    if (kind === "new link") fs.symlinkSync(held, path.join(f.checkout, "src/cache"));
    else if (kind === "link in a new directory") {
      fs.mkdirSync(path.join(f.checkout, "deep/er"), { recursive: true });
      fs.symlinkSync(held, path.join(f.checkout, "deep/er/cache"));
    } else if (kind === "link in a moved directory") {
      fs.mkdirSync(path.join(f.root, "staged/inner"), { recursive: true });
      fs.symlinkSync(held, path.join(f.root, "staged/inner/cache"));
      fs.renameSync(path.join(f.root, "staged"), path.join(f.checkout, "installed"));
    } else {
      fs.symlinkSync(held, path.join(f.root, "next")); fs.renameSync(path.join(f.root, "next"), path.join(f.checkout, "src/entry"));
    }
    expect(f.inventory.unchangedAll(undefined, [held])).toBeFalse();
    expect(f.inventory.unchangedAll(undefined, [other])).toBeTrue();
    // Without a named root any place nobody has compared yet refuses.
    expect(f.inventory.unchangedAll()).toBeFalse();
    expect(await f.inventory.targets(f.checkout)).toContain(held);
    expect(f.inventory.unchangedAll()).toBeTrue();
    expect(f.inventory.walks).toHaveLength(1);
  });

linux("links that went away hold nothing", async () => {
  const f = fixture(), held = path.join(f.scratch, "held");
  fs.mkdirSync(path.join(f.checkout, "gone/below"), { recursive: true });
  for (const link of ["src/removed", "gone/below/moved"]) fs.symlinkSync(held, path.join(f.checkout, link));
  expect(await f.inventory.targets(f.checkout)).toContain(held);
  fs.rmSync(path.join(f.checkout, "src/removed"));
  expect(f.inventory.unchangedAll(undefined, [held])).toBeFalse();
  fs.renameSync(path.join(f.checkout, "gone"), path.join(f.root, "elsewhere"));
  expect(f.inventory.unchangedAll(undefined, [held])).toBeTrue();
  // The moved tree is outside the checkout, and so are later links in it.
  fs.symlinkSync(held, path.join(f.root, "elsewhere/below/later"));
  expect(f.inventory.unchangedAll(undefined, [held])).toBeTrue();
  expect(await f.inventory.targets(f.checkout)).toEqual([]);
});

linux("a fed inventory agrees with a fresh walk after every kind of change", async () => {
  const f = fixture(), nested = path.join(f.checkout, "worktrees/inner");
  fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
  await f.inventory.targets(f.checkout); await f.inventory.targets(nested);
  // A fixed sequence of pseudo-random changes over a small name space, so
  // names are reused as files, links and directories at every depth.
  let state = 20_261;
  const pick = (size: number) => { state = (state * 48_271) % 2_147_483_647; return state % size; };
  const bases = ["", "src", "src/a", "a", "a/b", "worktrees/inner", "worktrees/inner/a", ".git", ".git/a", "worktrees/inner/.git"];
  const place = () => path.join(f.checkout, bases[pick(bases.length)]!, ["a", "b", "c"][pick(3)]!);
  const step = () => {
    const file = place(), kind = pick(7);
    if (kind === 0) fs.writeFileSync(file, "");
    else if (kind === 1) fs.mkdirSync(file);
    else if (kind === 2) fs.symlinkSync(path.join(f.scratch, String(pick(5))), file);
    else if (kind === 3) fs.symlinkSync(`../../${pick(5)}`, file);
    else if (kind === 4) fs.rmSync(file, { recursive: true, force: true });
    else fs.renameSync(file, place());
  };
  for (let round = 0; round < 120; round++) {
    for (let changes = pick(6) + 1; changes > 0; changes--) { try { step(); } catch { /* The name was absent or taken. */ } }
    for (const checkout of [f.checkout, nested]) expect((await f.inventory.targets(checkout)).sort()).toEqual(await walked(checkout));
  }
  expect(f.inventory.walks).toEqual([f.checkout, nested]);
});

linux("proving a checkout unchanged costs the same whatever its size", async () => {
  const cost = async (directories: number) => {
    const f = fixture(directories);
    await f.inventory.targets(f.checkout);
    expect(f.feed.size).toBeGreaterThan(directories);
    fs.writeFileSync(path.join(f.checkout, "src/file"), "");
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

linux.each(["new link", "replaced checkout", "ordinary file"] as const)("a %s in an earlier checkout while a later one is read reaches the last check", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held"), later = path.join(f.root, "later");
  fs.mkdirSync(held); fs.mkdirSync(path.join(later, ".git"), { recursive: true });
  await f.inventory.targets(f.checkout); await f.inventory.targets(later);
  f.inventory.mutationDirectories();
  expect(f.inventory.unchangedAll(undefined, [held])).toBeTrue();
  fs.mkdirSync(path.join(later, "installed"));
  // The earlier checkout was already checked when the later one lists its new directory.
  let changed = false;
  const list = fs.readdirSync, spy = spyOn(fs, "readdirSync").mockImplementation(((directory: string, options: never) => {
    if (!changed && directory === path.join(later, "installed")) {
      changed = true;
      if (kind === "ordinary file") fs.writeFileSync(path.join(f.checkout, "src/file"), "");
      else {
        if (kind === "replaced checkout") { fs.renameSync(f.checkout, path.join(f.root, "old")); fs.mkdirSync(f.checkout); }
        fs.symlinkSync(held, path.join(f.checkout, "cache"));
      }
    }
    return list(directory, options);
  }) as never);
  try { expect(f.inventory.feedCurrent([held])).toBe(kind === "ordinary file"); }
  finally { spy.mockRestore(); }
  expect(changed).toBeTrue();
});

linux("a link made after the fence chose its watches is resolved again at the last check", async () => {
  const f = fixture(), held = path.join(f.scratch, "held"), alias = path.join(f.root, "alias");
  fs.mkdirSync(held); fs.symlinkSync(f.root, alias);
  await f.inventory.targets(f.checkout);
  f.inventory.mutationDirectories();
  fs.symlinkSync(alias, path.join(f.checkout, "cache"));
  expect(f.inventory.unchangedAll(undefined, [held])).toBeTrue();
  expect(f.inventory.feedCurrent([held])).toBeTrue();
  // The alias is outside every checkout, and the fence was never told of it.
  fs.rmSync(alias); fs.symlinkSync(held, alias);
  expect(f.inventory.feedCurrent([held])).toBeFalse();
});

linux("an existing alias pointed elsewhere after the fence chose its watches refuses", async () => {
  const f = fixture(), held = path.join(f.scratch, "held");
  const [first, second, end] = ["first/alias", "second/alias", "end"].map(name => path.join(f.root, name)) as [string, string, string];
  for (const directory of [held, path.dirname(first), path.dirname(second), end]) fs.mkdirSync(directory);
  fs.symlinkSync(end, first); fs.symlinkSync(end, second);
  fs.symlinkSync(first, path.join(f.checkout, "cache"));
  await f.inventory.targets(f.checkout);
  f.inventory.mutationDirectories();
  expect(f.inventory.feedCurrent([held])).toBeTrue();
  // The chain now passes a second alias the fence was never told of.
  fs.rmSync(first); fs.symlinkSync(second, first);
  expect(f.inventory.unchangedAll(undefined, [held])).toBeTrue();
  expect(f.inventory.feedCurrent([held])).toBeFalse();
  // The next fence watches every hop of the new chain.
  const watches = f.inventory.mutationDirectories();
  for (const alias of [first, second]) expect(watches.some(watch => typeof watch !== "string" && "entries" in watch
    && watch.directory === path.dirname(alias) && watch.entries?.includes(path.basename(alias)))).toBeTrue();
  expect(f.inventory.feedCurrent([held])).toBeTrue();
  fs.symlinkSync(end, path.join(f.checkout, "ordinary"));
  expect(f.inventory.feedCurrent([held])).toBeTrue();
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

linux.each(["link", "directory", "link in a new directory", "link target", "file"] as const)("a %s that is not valid UTF-8, made after the walk", async kind => {
  const f = fixture(), held = path.join(f.scratch, "held");
  await f.inventory.targets(f.checkout);
  if (kind === "file") fs.writeFileSync(lostName(f.checkout), "");
  else if (kind === "link") fs.symlinkSync(held, lostName(f.checkout));
  else if (kind === "link target") fs.symlinkSync(lostName(f.root), path.join(f.checkout, "cache"));
  else {
    const directory = kind === "directory" ? f.checkout : path.join(f.checkout, "new");
    if (kind !== "directory") fs.mkdirSync(directory);
    fs.mkdirSync(lostName(directory)); fs.symlinkSync(held, Buffer.concat([lostName(directory), Buffer.from("/cache")]));
  }
  expect(f.inventory.unchangedAll(undefined, [held])).toBe(kind === "file");
  if (kind === "file") expect(f.inventory.walks).toHaveLength(1);
  else await expect(f.inventory.targets(f.checkout)).rejects.toMatchObject({ code: "EILSEQ" });
});

linux.each([true, false])("a directory missing from the walk is skipped only when its removal was reported (%p)", async reported => {
  const f = fixture(2), one = path.join(f.checkout, "src/package-1"), watch = f.feed.watch.bind(f.feed);
  const spy = spyOn(f.feed, "watch").mockImplementation((checkout, directory) => {
    if (directory !== one) return watch(checkout, directory);
    if (reported) fs.rmSync(one, { recursive: true, force: true });
    return false;
  });
  cleanup.push(() => spy.mockRestore());
  if (reported) expect(await f.inventory.targets(f.checkout)).toEqual([]);
  else await expect(f.inventory.targets(f.checkout)).rejects.toThrow("missing without a change");
});

linux("a new link is read whatever device it reports, and a mounted directory is not entered", async () => {
  const f = fixture(), held = path.join(f.scratch, "held"), other = path.join(f.scratch, "other"), mounted = path.join(f.checkout, "mounted");
  await f.inventory.targets(f.checkout);
  // An overlay whose layers are on two file systems reports links under
  // another device than its directories.
  const lstat = fs.lstatSync, elsewhere = [path.join(f.checkout, "cache"), mounted];
  const spy = spyOn(fs, "lstatSync").mockImplementation(((file: string, options: never) => {
    const stat = lstat(file, options) as fs.Stats | undefined;
    if (stat && elsewhere.includes(String(file))) stat.dev += 1;
    return stat;
  }) as never);
  cleanup.push(() => spy.mockRestore());
  fs.mkdirSync(mounted); fs.symlinkSync(other, path.join(mounted, "inside"));
  expect(f.inventory.unchangedAll(undefined, [held, other])).toBeTrue();
  fs.symlinkSync(held, elsewhere[0]!);
  expect(f.inventory.unchangedAll(undefined, [other])).toBeTrue();
  expect(f.inventory.unchangedAll(undefined, [held])).toBeFalse();
});

linux("lost events repeat the walk", async () => {
  const f = fixture(), held = path.join(f.scratch, "held");
  await f.inventory.targets(f.checkout);
  const limit = Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8"));
  for (let index = 0; index <= limit; index++) fs.closeSync(fs.openSync(path.join(f.checkout, "src", `f${index}`), "w"));
  // This one falls off the end of the full queue.
  fs.symlinkSync(held, path.join(f.checkout, "cache"));
  expect(f.inventory.unchangedAll()).toBeFalse();
  expect(await f.inventory.targets(f.checkout)).toEqual([held]);
  expect(f.inventory.walks).toHaveLength(2);
}, 60_000);

linux("a replaced checkout is read again", async () => {
  const f = fixture(), held = path.join(f.scratch, "held");
  await f.inventory.targets(f.checkout);
  fs.renameSync(f.checkout, path.join(f.root, "old"));
  fs.mkdirSync(path.join(f.checkout, ".git"), { recursive: true }); fs.symlinkSync(held, path.join(f.checkout, "cache"));
  expect(f.inventory.unchangedAll()).toBeFalse();
  expect(await f.inventory.targets(f.checkout)).toEqual([held]);
});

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

linux.skipIf(process.getuid?.() === 0)("an argument below a directory nobody here may search holds no root", () => {
  const f = fixture(), root = path.join(f.scratch, "llv-stage-one"), locked = path.join(f.root, "locked");
  fs.mkdirSync(root); fs.mkdirSync(locked); fs.symlinkSync(locked, path.join(root, "out"));
  fs.chmodSync(locked, 0); cleanup.push(() => fs.chmodSync(locked, 0o700));
  const scan = (argument: string, uninspectable?: string): ProcessScan => ({ ownNamespace: null, processes: [{ pid: 2_000_000_001,
    namespace: null, stamped: false, cwd: f.root, paths: [f.root], references: ["ssh", "-F", argument], ...(uninspectable && { uninspectable }) }] });
  expect(attemptProcessReferencesClear(root, root, scan(path.join(locked, "config")))).toBeTrue();
  // The same path through the root itself is a use of the root, and a process
  // that denies inspection may hold rights this user lacks.
  expect(attemptProcessReferencesClear(root, root, scan(path.join(root, "out/config")))).toBeFalse();
  expect(attemptProcessReferencesClear(root, root, scan(path.join(locked, "config"), "agent"))).toBeFalse();
});
