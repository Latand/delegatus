import { attemptTempRemaining, checkAttemptTempDeadline, sweepMonotonicNow } from "./attemptTempDeadline";
import { removeTreeWithinAttemptBudget, restoreAttemptTempClaim } from "./attemptTempRemoval";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { measureTempBytes, processPathWithinLimits, resolvePhysicalPath, type ProcessScan, isUvCacheMarker } from "@/lib/tempSweep";
import { reportMediaIndex } from "@/lib/reportMedia/lookup";
import { recordedRootHeld } from "@/lib/recordedChecks/store";
import { AttemptTempBudgetDeferred, attemptTempFailureDetail } from "./attemptTempDiagnostics";
import { attemptPathWatches, type AttemptMutationWatch } from "./attemptMutationFence";
import { AttemptProtectionInventory } from "./attemptProtectionInventory";
import { assertReadableNames, CheckoutChangeFeed, CheckoutFeedUnavailable, maybeLossy, readCheckoutLink, type FedCheckout } from "./checkoutChangeFeed";
import { SWEEP_RECYCLE_RSS_BYTES } from "@/lib/maintenance/limits";
import type { AttemptAllocationSample } from "./attemptTempAllocationWorker";

const exec = promisify(execFile);
const inside = (file: string, root: string) => file === root || file.startsWith(root + path.sep);
const run = async (command: string, args: string[], timeout = 15_000) => {
  checkAttemptTempDeadline();
  try {
    const result = await exec(command, args, { timeout: Math.max(1, Math.floor(attemptTempRemaining(timeout))),
      killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    if (attemptTempRemaining() <= 0) throw Object.assign(new AttemptTempBudgetDeferred("tick deadline exhausted; retry next tick"),
      { stdout: result.stdout });
    return result;
  } catch (error) {
    const stopped = error as { killed?: boolean; signal?: string; code?: unknown };
    if (attemptTempRemaining() <= 0 && !(error instanceof AttemptTempBudgetDeferred)
      && (stopped.killed && stopped.signal === "SIGKILL" && stopped.code == null))
      throw Object.assign(new AttemptTempBudgetDeferred("tick deadline exhausted; retry next tick"),
        { cause: error, stdout: (error as { stdout?: unknown }).stdout });
    throw error;
  }
};
/** `mount` marks a directory on another device. The walk never enters it, so
 * its own timestamps say nothing about the checkout; its identity does: an
 * unmount or a new mount there changes the device and uncovers other entries. */
type RepositoryDirectoryVersion = { path: string; identity: string; mtimeMs: number; ctimeMs: number; mount?: true };
const directoryVersionHolds = (directory: RepositoryDirectoryVersion, current: fs.Stats | undefined) =>
  !!current?.isDirectory() && !current.isSymbolicLink()
  && `${current.dev}:${current.ino}` === directory.identity
  && (directory.mount || current.mtimeMs === directory.mtimeMs && current.ctimeMs === directory.ctimeMs);
type CheckoutDirectoryRead = { version: RepositoryDirectoryVersion; birthtimeMs: number; children: string[]; links: string[] };
const MEMORY_CHECKPOINT_STEPS = 65536;
let memorySteps = 0;
/** A large synchronous replay can allocate several generations of stat
 * objects before the runtime collects them. Let the dedicated Bun helper
 * recycle that storage between batches, before its RSS checkpoint yields.
 * The steps add up across checkouts: a machine with a hundred checkouts of a
 * few thousand directories each fills the same memory as one large tree, and
 * a count that restarts with every checkout never reaches the batch size. */
export function checkoutMemoryCheckpoint(steps = 1) {
  memorySteps += steps;
  if (memorySteps < MEMORY_CHECKPOINT_STEPS) return;
  memorySteps = 0;
  if (typeof Bun !== "undefined" && process.memoryUsage.rss() >= SWEEP_RECYCLE_RSS_BYTES) Bun.gc(true);
}

/** A checkpoint stores directory listings, including the edges that let the
 * reader reconstruct the walk. Every reused listing is checked against disk. */
export type CheckoutLinkProgress = {
  loadCheckoutLinks(repository: string, now: number): Map<string, CheckoutDirectoryRead>;
  saveCheckoutLinks(repository: string, now: number, reads: ReadonlyMap<string, CheckoutDirectoryRead>): void;
};
type RepositoryLinkSnapshot = { lexicalTargets: string[]; directories: RepositoryDirectoryVersion[];
  /** The links themselves, for a read a later tick's change feed can resume. */
  links?: string[] };
type RepositoryLinkRead = { at: number; targets: Promise<string[]>; directories?: RepositoryDirectoryVersion[]; physicalTargets?: string[]; validatedAt?: number;
  /** Set for a read the change feed keeps current. It lists no directories. */
  fed?: FedCheckout;
  /** What the current mutation fence watches of a fed read: its link targets,
   * and every place they led to when the fence chose its watches. */
  watched?: { lexical: ReadonlySet<string>; places: ReadonlySet<string> } };
type RepositoryDiscovery = { repository: string | null; signature: string };
/** Completed checkout reads that outlive one tick, keyed by checkout. Each is
 * used again only while every directory it lists still validates. */
export type RetainedCheckoutReads = Map<string, RepositoryLinkSnapshot & { at: number; weight: number }>;
export const RETAINED_CHECKOUT_BYTES_LIMIT = 16 * 1024 ** 2;

function retainCheckoutRead(retained: RetainedCheckoutReads, repository: string, snapshot: RepositoryLinkSnapshot, at: number) {
  // Charge strings and per-row object/array overhead against one worker-wide
  // cache budget. Each checkout's active retirement proof stays independent.
  let weight = repository.length * 2 + 128;
  for (const directory of snapshot.directories) weight += (directory.path.length + directory.identity.length) * 2 + 128;
  for (const target of snapshot.lexicalTargets) weight += target.length * 2 + 32;
  for (const link of snapshot.links ?? []) weight += link.length * 2 + 32;
  if (weight > RETAINED_CHECKOUT_BYTES_LIMIT) return;
  retained.delete(repository);
  // The byte budget is the cache bound. A separate entry count caused sorted
  // inventories of small checkouts to rotate forever at the count boundary.
  let total = 0;
  for (const row of retained.values()) total += row.weight;
  while (total + weight > RETAINED_CHECKOUT_BYTES_LIMIT && retained.size) {
    const oldest = retained.keys().next().value;
    if (oldest === undefined) break;
    total -= retained.get(oldest)!.weight;
    retained.delete(oldest);
  }
  if (total + weight > RETAINED_CHECKOUT_BYTES_LIMIT) return;
  retained.set(repository, { ...snapshot, at, weight });
}
/** A retained read older than this is repeated in full. */
export const RETAINED_CHECKOUT_READ_MAX_AGE_MS = 10 * 60_000;
const sameStrings = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);
const sameRepositoryDiscovery = (left: RepositoryDiscovery, right: RepositoryDiscovery) =>
  left.repository === right.repository && left.signature === right.signature;
const UNRESOLVED_LINK_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
const vanished = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
/** Only a process the scan read from `/proc` (it has a namespace there) whose
 * entry is gone now has provably exited. Off Linux, without that proof (null),
 * or when the pid is present again, the process counts as alive. */
const allExited = (pids: readonly (number | null)[] | undefined) => process.platform === "linux" && !!pids?.length
  && pids.every(pid => pid !== null && !fs.existsSync(`/proc/${pid}`));
/** `/proc` entries describe processes; none of them is a working checkout. */
const procCwd = (cwd: string) => { const resolved = path.resolve(cwd); return resolved === "/proc" || resolved.startsWith("/proc/"); };
/** A path ends here: nothing has this name. */
const UNREACHED = Symbol("unreached");
/** One name on a path: a link with its target, anything else (null), or none. */
type PathComponent = string | null | typeof UNREACHED;
function readPathComponent(file: string): PathComponent {
  try { return fs.lstatSync(file).isSymbolicLink() ? fs.readlinkSync(file) : null; }
  catch (error) { if (vanished(error)) return UNREACHED; throw error; }
}
const LINK_HOP_LIMIT = 256;
const segments = (file: string) => file.split(path.sep).filter(Boolean);

/** Walks a path the way the kernel does, one component at a time, where the
 * kernel itself gives no answer: a dangling link, a loop, a chain longer than
 * the kernel follows. `..` is applied to the directory actually reached.
 * Returns every link the walk passed and the place where it ended, so a chain
 * that enters an attempt root at any hop names a path inside that root. A
 * cycle ends the walk once every hop of it is listed. A chain longer than the
 * hop limit throws: the caller then holds the root. */
function followLinkChain(candidate: string, read: (file: string) => PathComponent = readPathComponent): string[] {
  const top = path.parse(candidate).root, pending = segments(candidate.slice(top.length));
  const places: string[] = [], seen = new Set<string>();
  let reached = top;
  while (pending.length) {
    checkAttemptTempDeadline();
    const name = pending.shift()!;
    if (name === ".") continue;
    if (name === "..") { places.push(reached); reached = path.dirname(reached); continue; }
    const current = path.join(reached, name);
    const link = read(current);
    if (link === UNREACHED) return [...places, path.join(current, ...pending)];
    if (link === null) { reached = current; continue; }
    const state = `${current}\0${pending.join(path.sep)}`;
    if (seen.has(state)) return places;
    seen.add(state);
    if (seen.size > LINK_HOP_LIMIT) throw new Error("checkout link chain exceeded its hop limit");
    places.push(current);
    if (path.isAbsolute(link)) reached = path.parse(link).root;
    pending.unshift(...segments(path.isAbsolute(link) ? link.slice(reached.length) : link));
  }
  return [...places, reached];
}

/** The physical places a link target names. The kernel answers for a path
 * that resolves and holds no `..`; this runtime's realpath collapses `..`
 * before it resolves links, so such a path, like every path the kernel
 * refuses, is walked by hand. A path that passes another link is walked too:
 * each link on the way can be pointed elsewhere, so each is a place to
 * compare with the root and to watch. */
function resolveObservedPhysicalPaths(candidate: string): string[] {
  const target = path.isAbsolute(candidate) ? candidate : path.resolve(candidate);
  if (!segments(target).includes("..")) {
    try {
      const physical = fs.realpathSync(target);
      return physical === target ? [physical] : [...followLinkChain(target), physical];
    } catch (error) {
      if (!UNRESOLVED_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return followLinkChain(target);
}
/** A link target under its lexical name and under each physical one. */
const observedTargets = (targets: readonly string[]) => {
  const observed = new Set<string>();
  for (const target of targets) {
    checkAttemptTempDeadline();
    observed.add(path.resolve(target));
    for (const physical of resolveObservedPhysicalPaths(target)) observed.add(physical);
  }
  return [...observed];
};

/** A relative link target, joined to the link's directory without collapsing
 * `..` across a component that may itself be a link. Leading `..` inside the
 * checkout climbs directories the walk listed as real ones, each tracked by
 * identity, so those are applied here and the common relative link keeps the
 * kernel's fast answer. */
function uncollapsedLinkTarget(repository: string, link: string, value: string): string {
  if (path.isAbsolute(value)) return value;
  let directory = path.dirname(link);
  const names = value.split(path.sep);
  while (names.length && (names[0] === "." || names[0] === ".." && directory !== repository && inside(directory, repository))) {
    if (names.shift() === "..") directory = path.dirname(directory);
  }
  return [directory, ...names].join(path.sep);
}

/** Longer than one tick of the kernel's coarse clock at any common HZ. */
const TIMESTAMP_GRANULE_MS = 20;
/** Covers a file system that stores whole seconds, with room for clock skew. */
const COARSE_TIMESTAMP_GRANULE_MS = 2_000;
/** Timestamps with no sub-second part are taken as whole-second storage. A
 * finer file system shows them by chance once in a thousand directories and
 * only waits longer for it. */
const timestampGranuleMs = (stat: fs.Stats) =>
  stat.mtimeMs % 1_000 === 0 && stat.ctimeMs % 1_000 === 0 ? COARSE_TIMESTAMP_GRANULE_MS : TIMESTAMP_GRANULE_MS;
/** How long until the directory's last change is a full granule old. */
const granuleRemainingMs = (stat: fs.Stats, now: number) => {
  const granule = timestampGranuleMs(stat);
  return Math.max(0, granule - Math.abs(now - stat.ctimeMs), granule - Math.abs(now - stat.mtimeMs));
};

/** Directory reads in flight at once during one checkout walk. */
const REPOSITORY_WALK_CONCURRENCY = 8;

/** How many times a caller that tolerates a changing directory reads or waits
 * on one before it accepts the newest listing. */
const TOLERATED_DIRECTORY_READS = 3;

/** With `fed`, each directory gets its change events before it is listed, so a
 * listing that changed while it was read needs no second read: the change is
 * already queued. Such a listing never enters the saved progress, which is
 * validated by timestamps alone.
 *
 * `tolerateChange` is for a caller that already accepts links created after
 * the read (a root idle for a day cannot gain a legitimate one): a directory
 * that changes while it is read is read again a bounded number of times and
 * then its newest listing stands, so one hot directory (a build output, an
 * atomic-rename writer) cannot void the walk of its whole checkout. */
async function repositoryLinks(directory: string, timeout?: number, tolerateChange = false,
  progress?: CheckoutLinkProgress, now = Date.now(), fed?: FedCheckout): Promise<{ links: string[]; directories: RepositoryDirectoryVersion[]; stable: boolean }> {
  const deadline = performance.now() + attemptTempRemaining(timeout ?? 15_000);
  // An unreadable checkout, including an absent one, proves nothing about
  // its links. Let the failed read retain this root until a later sweep.
  const rootStat = fs.lstatSync(directory);
  const rootDevice = rootStat.dev;
  const saved = progress?.loadCheckoutLinks(directory, now);
  let checkpointChanged = false, allStable = true;
  const links: string[] = [], directories: RepositoryDirectoryVersion[] = [];
  /** Subdirectories that were listed and then not there. */
  const missing: string[] = [];
  const record = (version: RepositoryDirectoryVersion, birthtimeMs: number, children: string[], found: string[], save = true) => {
    directories.push(version);
    for (const link of found) links.push(link);
    if (!save) allStable = false;
    if (saved && !save) { if (saved.delete(version.path)) checkpointChanged = true; }
    else if (saved) {
      saved.set(version.path, { version, birthtimeMs, children, links: found });
      checkpointChanged = true;
    }
    return children;
  };
  const checkBudget = () => {
    checkAttemptTempDeadline();
    if (attemptTempRemaining(deadline - performance.now()) <= 0) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
  };
  const readEntries = async (current: string) => {
    const remaining = attemptTempRemaining(deadline - performance.now());
    if (remaining <= 0) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fs.promises.readdir(current, { withFileTypes: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget")), remaining); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  /** Reads one directory and returns the subdirectories still to read. */
  const visit = async (current: string): Promise<string[]> => {
    // A subdirectory removed while the walk was under way has no links left to find.
    if (!tolerateChange && !fed || current === directory) return visitDirectory(current);
    try { return await visitDirectory(current); }
    catch (error) { if (!vanished(error)) throw error; missing.push(current); return []; }
  };
  const visitDirectory = async (current: string): Promise<string[]> => {
    if (fed && !fed.watch(current)) {
      if (current === directory) throw Object.assign(new Error(`checkout is gone: ${directory}`), { code: "ENOENT" });
      missing.push(current);
      return [];
    }
    let before = fs.lstatSync(current);
    const versionOf = (observed: fs.Stats, mount?: true): RepositoryDirectoryVersion =>
      ({ path: current, identity: `${observed.dev}:${observed.ino}`, mtimeMs: observed.mtimeMs, ctimeMs: observed.ctimeMs, ...(mount ? { mount } : {}) });
    if (before.dev !== rootDevice) return record(versionOf(before, true), before.birthtimeMs, [], []);
    // The kernel stamps a directory from a coarse clock, and some file systems
    // store whole seconds. An entry made in the same granule as the
    // directory's previous change leaves its timestamps as they were, so a
    // list read inside that granule could pair with timestamps that a later
    // link shares. Such a list is read again once the granule passed; from
    // then on every change moves the timestamps and the validators see it.
    let waits = 0;
    const settled = !fed || granuleRemainingMs(before, Date.now()) === 0;
    for (let wait = fed ? 0 : granuleRemainingMs(before, Date.now()); wait > 0; wait = granuleRemainingMs(before, Date.now())) {
      // A directory written faster than the granule never leaves it.
      if (tolerateChange && waits++ >= TOLERATED_DIRECTORY_READS) break;
      checkBudget();
      await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(attemptTempRemaining(deadline - performance.now()), Math.max(wait, TIMESTAMP_GRANULE_MS)))));
      before = fs.lstatSync(current);
      if (before.dev !== rootDevice) return record(versionOf(before, true), before.birthtimeMs, [], []);
    }
    let entries = await readEntries(current);
    checkBudget();
    let after = fs.lstatSync(current, { throwIfNoEntry: false });
    // The entry list and its cache validator must describe the same directory
    // version. A link created after readdir but before lstat would otherwise
    // pair a negative list with the new directory timestamps.
    const sameVersion = (version: typeof before, now: typeof after) => !!now?.isDirectory() && !now.isSymbolicLink()
      && `${version.dev}:${version.ino}` === `${now.dev}:${now.ino}` && version.mtimeMs === now.mtimeMs && version.ctimeMs === now.ctimeMs;
    const stable = settled && sameVersion(before, after);
    for (let reads = 1; !fed && !sameVersion(before, after); reads++) {
      if (!tolerateChange) throw new AttemptTempBudgetDeferred("checkout changed during link inventory; retry next tick");
      // The directory is gone or no longer a directory: it holds no link.
      if (!after?.isDirectory() || after.isSymbolicLink()) return [];
      if (reads >= TOLERATED_DIRECTORY_READS) break;
      before = after;
      entries = await readEntries(current);
      checkBudget();
      after = fs.lstatSync(current, { throwIfNoEntry: false });
    }
    if (!after?.isDirectory() || after.isSymbolicLink()) { missing.push(current); return []; }
    // The budget is read once per directory (above), not once per entry: a
    // dependency tree holds millions of plain files, and reading the clock for
    // each of them made a walk thirty times slower than the listing it performs.
    const subdirectories: string[] = [], found: string[] = [];
    let unreadable = false;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) found.push(path.join(current, entry.name));
      else if (entry.isDirectory() && entry.name !== ".git") subdirectories.push(path.join(current, entry.name));
      else continue;
      unreadable ||= maybeLossy(entry.name);
    }
    if (unreadable) assertReadableNames(current);
    return record(versionOf(after), after.birthtimeMs, subdirectories, found, !fed || stable);
  };
  // Directory reads overlap on the thread pool; a large checkout is one walk
  // of a hundred thousand directories. The first failure stops new reads, and
  // the walk ends when every read in flight has settled, so nothing writes to
  // the result after it is returned.
  const walk = () => new Promise<void>((resolve, reject) => {
    const pending = [directory];
    let running = 0, failed = false, failure: unknown, visited = 0;
    const pump = () => {
      while (!failed && running < REPOSITORY_WALK_CONCURRENCY && pending.length) {
        const current = pending.pop()!;
        // A validated directory listing has no asynchronous work. Replaying
        // hundreds of thousands through a promise chain per directory can
        // exhaust the worker before it reaches the first new listing.
        checkoutMemoryCheckpoint();
        // Keep the kernel's bounded queue short while a long walk runs.
        if (fed && ++visited % 1024 === 0) fed.collect();
        const cached = saved?.get(current);
        // An earlier version saved a lost name as if it could be read back.
        if (cached && !cached.version.mount && !cached.children.some(maybeLossy) && !cached.links.some(maybeLossy)) {
          try {
            checkBudget();
            if (fed && !fed.watch(current)) { if (current !== directory) { missing.push(current); continue; } throw Object.assign(new Error(`checkout is gone: ${directory}`), { code: "ENOENT" }); }
            const stat = fs.lstatSync(current);
            if (stat.dev === rootDevice && cached.birthtimeMs === stat.birthtimeMs && directoryVersionHolds(cached.version, stat)) {
              directories.push(cached.version);
              for (const link of cached.links) links.push(link);
              for (const child of cached.children) pending.push(child);
              continue;
            }
          } catch (error) {
            if (fed && current !== directory && vanished(error)) { missing.push(current); continue; }
            failed = true; failure = error; break;
          }
        }
        running++;
        Promise.resolve().then(() => { checkBudget(); return visit(current); })
          .then(children => { for (const child of children) pending.push(child); }, error => { if (!failed) { failed = true; failure = error; } })
          .finally(() => { running--; pump(); });
      }
      if (running === 0) { if (failed) reject(failure); else resolve(); }
    };
    pump();
  });
  /** A directory that went away during a fed walk is skipped because the
   * kernel queued its removal, and the queued name is read again. An absence
   * with no such change is unexplained, and its links are unknown. */
  const explainMissing = async (feed: FedCheckout) => {
    for (let wait = 0; missing.length; wait++) {
      feed.collect();
      // The name goes a moment before its event is queued.
      if (missing.every(name => feed.reported(name))) return;
      if (wait >= TOLERATED_DIRECTORY_READS) throw new AttemptTempBudgetDeferred("checkout directory is missing without a change; retry next tick");
      checkBudget();
      await new Promise(resolve => setTimeout(resolve, TIMESTAMP_GRANULE_MS));
    }
  };
  try {
    await walk();
    if (fed) await explainMissing(fed);
    // Stale branches are useful during a partial read, but a completed walk
    // has proved which ones are still reachable.
    if (saved && saved.size !== directories.length) {
      const visited = new Set(directories.map(version => version.path));
      for (const file of saved.keys()) {
        if (!visited.has(file)) { saved.delete(file); checkpointChanged = true; }
      }
    }
  } catch (error) {
    if (error instanceof AttemptTempBudgetDeferred || error instanceof CheckoutFeedUnavailable) throw error;
    // A checkout removed during the walk keeps its code, so a caller can tell
    // it from an unreadable one.
    throw Object.assign(new Error(attemptTempFailureDetail(error), { cause: error }),
      { code: (error as NodeJS.ErrnoException).code });
  } finally {
    if (checkpointChanged && saved) progress?.saveCheckoutLinks(directory, now, saved);
  }
  return { links, directories, stable: allStable };
}

/** Each link's target as written, including dangling links. */
async function repositoryLinkTargets(repository: string, timeout?: number, tolerateChange = false,
  progress?: CheckoutLinkProgress, now?: number, fed?: FedCheckout): Promise<RepositoryLinkSnapshot> {
  const deadline = performance.now() + attemptTempRemaining(timeout ?? 15_000);
  const inventory = await repositoryLinks(repository, timeout, tolerateChange, progress, now, fed), lexicalTargets: string[] = [];
  if (fed) {
    fed.finish(inventory.links);
    if (!fed.current()) throw new AttemptTempBudgetDeferred("checkout changed during link inventory; retry next tick");
    // Directory versions validate this read in a later tick, which has no
    // events from before its own start. A listing that changed while it was
    // read has no version that describes it.
    return { lexicalTargets: fed.targets(), directories: inventory.stable ? inventory.directories : [], links: inventory.stable ? inventory.links : undefined };
  }
  // Repeated dependency links commonly point at one shared cache target. Their
  // proof is identical, so each target is kept once.
  const uniqueTargets = new Set<string>();
  for (const link of inventory.links) {
    checkAttemptTempDeadline();
    let target: string;
    try { target = uncollapsedLinkTarget(repository, link, readCheckoutLink(link)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!uniqueTargets.has(target)) {
      uniqueTargets.add(target);
      lexicalTargets.push(target);
    }
  }
  // A nested directory can change after its own readdir/lstat pair while the
  // remainder of this checkout is still being traversed. Revalidate the full
  // inventory at the authority boundary so that such a late link cannot turn
  // an earlier negative into deletion permission.
  for (const directory of tolerateChange ? [] : inventory.directories) {
    checkoutMemoryCheckpoint();
    if (attemptTempRemaining(deadline - performance.now()) <= 0)
      throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
    const current = fs.lstatSync(directory.path, { throwIfNoEntry: false });
    if (!directoryVersionHolds(directory, current)) {
      throw new AttemptTempBudgetDeferred("checkout changed during link inventory; retry next tick");
    }
  }
  return { lexicalTargets, directories: inventory.directories };
}

/** One tick's checkout link inventory, shared by every root the tick examines,
 * so the cost is one walk per checkout rather than one per checkout per root.
 * Directory identity and change timestamps invalidate a negative result as
 * soon as any inventoried directory changes. Older reads are also repeated;
 * every walk ends by the tick's budget, then remaining roots are deferred.
 *
 * One pass over every consumer checkout of a busy machine takes longer than
 * the ten-second age and can take longer than a whole tick. A caller that
 * lives across ticks passes `retained`: completed reads are kept there and
 * serve later ticks for `RETAINED_CHECKOUT_READ_MAX_AGE_MS`, under the same
 * directory validation, so a pass finishes over several ticks and an
 * unchanged checkout is walked once per that age.
 *
 * Validation reads every inventoried directory. One reference observation
 * asks for it several times per checkout, and a sweep makes several such
 * observations per root. With `validationReuseMs`, a validation that just
 * succeeded answers those repeats. `unchangedAll` never reuses one: it is the
 * synchronous fence a sweep holds before each destructive step, and a
 * directory that passes it also passed every earlier check of the same read.
 *
 * With `feed`, the kernel reports what changed in a checkout after its walk
 * began ({@link CheckoutChangeFeed}), and those names alone are read again. A
 * validation then costs the number of changes, whatever the size of the
 * checkout, and an ordinary file or a link written there refuses nothing: only
 * a link that leads into the root does. A checkout the feed cannot cover
 * keeps the directory validation above. */
export class RepositoryLinkInventory {
  private readonly reads = new Map<string, RepositoryLinkRead>();
  private readonly repositoriesOf = new Map<string, RepositoryDiscovery>();
  private readonly holders = new Map<string, readonly (number | null)[]>();
  private readonly direct = new Set<string>();
  /** Checkouts the feed refused; their directories are validated one by one. */
  private readonly unfed = new Set<string>();
  private readonly deadline: number;
  readonly walks: string[] = [];
  private readonly freshMs: number;
  constructor(private readonly options: { now?: () => number; budgetMs?: number; freshMs?: number; retained?: RetainedCheckoutReads; validationReuseMs?: number; walkMs?: number; trustFreshReads?: boolean; progress?: CheckoutLinkProgress; feed?: CheckoutChangeFeed | null } = {}) {
    this.deadline = this.now() + attemptTempRemaining(options.budgetMs ?? 30_000);
    this.freshMs = options.freshMs ?? (options.retained ? RETAINED_CHECKOUT_READ_MAX_AGE_MS : 10_000);
    // A checkout that stopped being a consumer is never asked for again.
    const now = this.now();
    for (const [repository, kept] of options.retained ?? []) {
      if (now - kept.at > this.freshMs || now < kept.at) options.retained!.delete(repository);
    }
  }
  /** A read kept from an earlier tick enters this one as its cached read. Its
   * age and its directories are judged by the same rule as any cached read. */
  private retainedRead(repository: string, now: number): RepositoryLinkRead | undefined {
    if (this.options.feed && !this.unfed.has(repository)) return undefined; // Resumed by readCheckout.
    const kept = this.options.retained?.get(repository);
    if (!kept || now - kept.at > this.freshMs || now < kept.at) return undefined;
    const read: RepositoryLinkRead = { at: kept.at, targets: Promise.resolve(kept.lexicalTargets), directories: kept.directories };
    this.lexicalTargets.set(read, kept.lexicalTargets);
    this.reads.set(repository, read);
    return read;
  }
  private now() { return (this.options.now ?? Date.now)(); }
  private directoriesUnchanged(directories: readonly RepositoryDirectoryVersion[]) {
    return directories.every(directory => {
      checkoutMemoryCheckpoint();
      checkAttemptTempDeadline();
      return directoryVersionHolds(directory, fs.lstatSync(directory.path, { throwIfNoEntry: false }));
    });
  }
  /** Validates a completed read and records when it last held. */
  private readUnchanged(read: RepositoryLinkRead, reuse: boolean, drained = false) {
    if (!read.directories) return false;
    // A caller that only needs links that already existed (a root idle for a
    // day cannot gain a legitimate new one) accepts a read for as long as it
    // is fresh, instead of repeating the walk of a checkout that keeps changing.
    if (this.options.trustFreshReads) return true;
    const reuseMs = this.options.validationReuseMs ?? 0;
    if (reuse && reuseMs > 0 && read.validatedAt !== undefined && performance.now() - read.validatedAt <= reuseMs) return true;
    const unchanged = read.fed ? read.fed.current(drained) : this.directoriesUnchanged(read.directories);
    read.validatedAt = unchanged ? performance.now() : undefined;
    return unchanged;
  }
  private lexicalOf(read: RepositoryLinkRead) { return read.fed ? read.fed.targets() : this.lexicalTargets.get(read); }
  /** Whether the links still clear the root their earlier answer cleared. A
   * directory validation proves the same links, so their destinations must be
   * the same too. A fed read may have gained links since: each is compared
   * with the root here, or, where the caller names none, must lead to a place
   * the earlier answer already listed. */
  private targetsClear(read: RepositoryLinkRead, roots?: readonly string[], lexical = this.lexicalOf(read)) {
    if (!lexical || !read.physicalTargets) return false;
    try {
      const observed = observedTargets(lexical);
      if (!read.fed) return sameStrings(read.physicalTargets, observed);
      if (roots) return !observed.some(referencesRoot(roots));
      const compared = new Set(read.physicalTargets);
      return observed.every(target => compared.has(target));
    } catch { return false; }
  }
  /** The last check of a fed read's destinations, inside a mutation fence.
   * The fence sees a change only at the places it watches, so a target it was
   * given must lead where it led when the watches were chosen: an alias
   * pointed elsewhere since then passes places nobody watches. A link made
   * later is compared with the root by itself. */
  private watchedTargetsHold(read: RepositoryLinkRead) {
    const { watched } = read;
    if (!watched) return true;
    try { return observedTargets(read.fed!.targets().filter(target => watched.lexical.has(target))).every(place => watched.places.has(place)); }
    catch { return false; }
  }
  /** Synchronous last check after the inventory's asynchronous observations. */
  unchanged(repository: string, roots?: readonly string[]) {
    const read = this.reads.get(repository);
    return !!read && this.readUnchanged(read, true) && (!read.fed || this.targetsClear(read, roots));
  }
  /** Closes a mutation fence over the fed checkouts, whose directories the
   * fence itself does not watch: applies what the kernel queued while the
   * other proofs ran. All checkouts share one queue, so reading a change of
   * one can queue a change for another that was already checked. Only a round
   * that ends with nothing left to read, in any of them, answers true. The
   * destinations no watch covers are resolved last. */
  feedCurrent(roots?: readonly string[]) {
    const feed = this.options.feed;
    if (!feed) return true;
    for (;;) {
      checkAttemptTempDeadline();
      feed.drain();
      const reads: RepositoryLinkRead[] = [];
      for (const [repository, read] of this.reads) {
        if (!read.fed || this.released(repository)) continue;
        if (!read.fed.current(true)) return false;
        reads.push(read);
      }
      if (!reads.every(read => this.watchedTargetsHold(read))) return false;
      if (!reads.every(read => this.targetsClear(read, roots, read.fed!.targets().filter(target => !read.watched?.lexical.has(target))))) return false;
      feed.drain();
      if (reads.every(read => read.fed!.settled)) return true;
    }
  }
  /** Last synchronous fence for every checkout observed during this sweep.
   * `roots` names the trees about to be removed. */
  unchangedAll(scan?: ProcessScan, roots?: readonly string[]) {
    checkAttemptTempDeadline();
    if (scan) {
      // A new working directory may name a checkout the async walk never read.
      // Refresh holders so an exited process cannot excuse a change under a new one.
      for (const [cwd, pids] of processWorkingDirectories(scan).holders) {
        if (procCwd(cwd)) continue;
        if (!this.repositoriesOf.has(cwd) && !allExited(pids)) return false;
        this.holders.set(cwd, pids);
      }
    }
    this.options.feed?.drain();
    for (const [repository, read] of this.reads) {
      if (this.released(repository)) continue;
      if (!this.readUnchanged(read, false, true)) return false;
      if (!this.targetsClear(read, roots)) return false;
    }
    for (const [cwd, observed] of this.repositoriesOf) {
      checkAttemptTempDeadline();
      let same = false;
      try { same = sameRepositoryDiscovery(observed, this.discoverRepository(cwd)); }
      catch { /* Judged below with every other change. */ }
      if (!same && !this.abandoned(cwd)) return false;
    }
    return true;
  }
  abandoned(cwd: string) { return allExited(this.holders.get(cwd)); }
  private released(repository: string) {
    if (this.direct.has(repository) || fs.existsSync(repository)) return false;
    const cwds = [...this.repositoriesOf].filter(([, discovery]) => discovery.repository === repository).map(([cwd]) => cwd);
    return cwds.length > 0 && cwds.every(cwd => this.abandoned(cwd));
  }
  /** Directory proofs used by the final synchronous mutation fence. Include
   * negative checkout discoveries, whose missing .git can become present. A
   * fed checkout already has its own watches; {@link feedCurrent} reads them. */
  mutationDirectories(): AttemptMutationWatch[] {
    const paths: AttemptMutationWatch[] = [];
    for (const read of this.reads.values()) {
      for (const directory of read.directories ?? []) paths.push({ directory: directory.path, content: false });
      const lexical = this.lexicalOf(read) ?? [];
      // Links may have been made since the last answer, so a fed read's
      // destinations are taken now.
      const places = read.fed ? observedTargets(lexical) : read.physicalTargets ?? [];
      if (read.fed) read.watched = { lexical: new Set(lexical), places: new Set(places) };
      paths.push(...attemptPathWatches([...lexical, ...places]));
    }
    for (const [cwd, observed] of this.repositoriesOf) {
      paths.push(...attemptPathWatches([cwd]));
      for (let current = cwd;; current = path.dirname(current)) {
        paths.push({ directory: current, entries: [".git"] });
        if (current === observed.repository || current === path.dirname(current)) break;
      }
    }
    return paths;
  }
  private readonly lexicalTargets = new WeakMap<object, string[]>();
  /** The signature lists what decides the answer: for each directory from the
   * cwd upward its identity and birth time, and for its `.git` marker the
   * identity, birth time and kind, plus the size and modification time of a
   * marker file. A file system hands the inode of a removed directory to the
   * next one made, so identity alone would match a directory that was removed
   * and made again; the birth time tells the two apart. A marker file is
   * rewritten in place when a worktree is moved or repaired, and it changes
   * rarely. A directory's own change timestamps are left out. They move
   * whenever any entry is made in it, and a cwd outside every checkout has
   * ancestors that are written all the time (the state directory, a temp
   * root), so a signature with them refused every fence on a busy machine. A
   * new marker is read directly here, and the directories of a checkout found
   * here are versioned by its link inventory. */
  private discoverRepository(cwd: string): RepositoryDiscovery {
    const cwdStat = fs.statSync(cwd);
    if (!cwdStat.isDirectory()) throw new Error(`process cwd is not a directory: ${cwd}`);
    const versions: string[] = [];
    let repository: string | null = null;
    let current = path.resolve(cwd);
    for (let depth = 0; depth < 64; depth++) {
      checkAttemptTempDeadline();
      const stat = fs.statSync(current);
      versions.push(`${current}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`);
      try {
        const markerPath = path.join(current, ".git");
        const marker = fs.lstatSync(markerPath);
        versions.push(`${markerPath}:${marker.dev}:${marker.ino}:${marker.birthtimeMs}:${marker.isDirectory()
          ? "directory" : `file:${marker.size}:${marker.mtimeMs}`}`);
        repository = current;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        versions.push(`${path.join(current, ".git")}:absent`);
      }
      const parent = path.dirname(current);
      if (parent === current) return { repository, signature: JSON.stringify(versions) };
      current = parent;
    }
    if (!repository) throw new Error("process checkout ancestry exceeded its limit");
    return { repository, signature: JSON.stringify(versions) };
  }
  /** Keeps the recorded discoveries of these cwds and forgets the others. A
   * cwd that no process of the current scan holds belongs to a process that
   * exited; its directory may be gone, and it can no longer reach any root. */
  retainDiscoveries(cwds: readonly string[]) {
    const current = new Set(cwds);
    for (const cwd of this.repositoriesOf.keys()) if (!current.has(cwd)) this.repositoriesOf.delete(cwd);
    for (const cwd of this.holders.keys()) if (!current.has(cwd)) this.holders.delete(cwd);
  }
  /** The nearest enclosing checkout of a process cwd, held by `pids` in the scan. */
  repositoryOf(cwd: string, pids: readonly (number | null)[] = []): string | null {
    // A sandboxed browser renderer keeps its cwd inside the `/proc` entry of a
    // helper that has since exited. Nothing under `/proc` is a checkout, and
    // a directory that no longer exists cannot be read for links: either way
    // this process names no checkout. Its other references still count.
    if (procCwd(cwd)) { this.repositoriesOf.delete(cwd); this.holders.delete(cwd); return null; }
    if (pids.length) this.holders.set(cwd, pids);
    // Record negative results too: an existing cwd outside a checkout can
    // become a checkout while another awaited observation is in flight.
    let discovery: RepositoryDiscovery;
    try { discovery = this.discoverRepository(cwd); }
    catch (error) {
      // An earlier discovery of a live process's cwd stays recorded, so the
      // dispatch fence still sees that the directory changed under it.
      if (vanished(error)) { if (this.abandoned(cwd)) this.repositoriesOf.delete(cwd); return null; }
      throw error;
    }
    this.repositoriesOf.set(cwd, discovery);
    return discovery.repository;
  }
  /** Takes over an earlier tick's walk: every directory gets its events first
   * and must then still be the version the walk listed. */
  private resumed(fed: FedCheckout, kept: RepositoryLinkSnapshot): boolean {
    for (const directory of kept.directories) {
      checkoutMemoryCheckpoint();
      checkAttemptTempDeadline();
      if (!fed.watch(directory.path) || !directoryVersionHolds(directory, fs.lstatSync(directory.path, { throwIfNoEntry: false }))) return false;
    }
    fed.finish(kept.links!);
    return fed.current();
  }
  private async readCheckout(repository: string, remaining: number, now: number, kept?: RepositoryLinkSnapshot & { at: number; weight: number }):
    Promise<RepositoryLinkSnapshot & { fed?: FedCheckout; at?: number }> {
    const { feed, trustFreshReads, progress } = this.options;
    const read = (fed?: FedCheckout) => { this.walks.push(repository); return repositoryLinkTargets(repository, Math.min(this.options.walkMs ?? 15_000, attemptTempRemaining(remaining)), trustFreshReads,
      trustFreshReads ? undefined : progress, now, fed); };
    if (feed && !trustFreshReads && !this.unfed.has(repository)) {
      let fed: FedCheckout | undefined;
      try {
        const begin = () => feed.begin(repository, (link, value) => uncollapsedLinkTarget(repository, link, value));
        fed = begin();
        if (fed.complete) {
          // A sweep earlier in this tick read it and the feed kept it current.
          if (kept) this.options.retained!.set(repository, kept);
          return { lexicalTargets: fed.targets(), directories: [], fed };
        }
        if (kept?.links && now - kept.at <= this.freshMs && now >= kept.at) {
          if (this.resumed(fed, kept)) return { ...kept, fed };
          fed = begin();
        }
        return { ...await read(fed), fed };
      } catch (error) {
        if (fed) feed.drop(fed);
        if (!(error instanceof CheckoutFeedUnavailable)) throw error;
        this.unfed.add(repository);
      }
    }
    return read();
  }
  async targets(repository: string, discovered = false): Promise<string[]> {
    checkAttemptTempDeadline();
    if (!discovered) this.direct.add(repository);
    const now = this.now(), cached = this.reads.get(repository) ?? this.retainedRead(repository, now);
    if (cached && now - cached.at <= this.freshMs
      && (!cached.directories || this.readUnchanged(cached, true))) {
      // A link can point through an external alias whose own directory is
      // outside the checkout. Re-resolve its physical destination on every
      // use; checkout directory metadata cannot invalidate that alias change.
      const lexical = cached.fed ? cached.fed.targets() : await cached.targets;
      // A caller that trusts fresh reads also trusts the destinations it
      // already resolved, so a root costs a comparison, not tens of thousands
      // of path resolutions.
      if (this.options.trustFreshReads && cached.physicalTargets) return cached.physicalTargets;
      const physical = observedTargets(lexical);
      cached.physicalTargets = physical;
      return physical;
    }
    const kept = this.options.retained?.get(repository);
    this.options.retained?.delete(repository);
    const remaining = attemptTempRemaining(this.deadline - now);
    if (remaining <= 0) {
      // Nothing was learned about a read another tick can still resume.
      if (kept && this.options.feed) this.options.retained!.set(repository, kept);
      return Promise.reject(new AttemptTempBudgetDeferred());
    }
    const snapshot = this.readCheckout(repository, remaining, now, kept);
    const targets = snapshot.then(result => result.lexicalTargets);
    const observed: Promise<string[]> = targets.catch(error => {
      // A refused read is not a cache entry. The next root can observe a
      // recovered checkout in this same process.
      if (this.reads.get(repository)?.targets === observed) this.reads.delete(repository);
      if (this.now() >= this.deadline) throw new AttemptTempBudgetDeferred(`checkout link inventory exceeded its tick budget; ${attemptTempFailureDetail(error)}`);
      throw error;
    });
    const read: RepositoryLinkRead = { at: now, targets: observed };
    this.reads.set(repository, read);
    void snapshot.then(result => {
      if (this.reads.get(repository) === read) {
        // The feed validates its own read; the versions serve a later tick.
        read.directories = result.fed ? [] : result.directories;
        read.fed = result.fed;
        this.lexicalTargets.set(read, result.lexicalTargets);
        read.at = result.at ?? this.now();
        const { lexicalTargets, directories, links } = result;
        if (this.options.retained && directories.length) retainCheckoutRead(this.options.retained, repository, { lexicalTargets, directories, links }, read.at);
      }
    }, () => undefined);
    const lexical = await observed;
    const physical = observedTargets(lexical);
    read.physicalTargets = physical;
    return physical;
  }
}

const referencesRoot = (roots: readonly string[]) => (target: string) => roots.some(root => inside(target, root));
export const attemptRoots = (original: string, current: string) =>
  [...new Set([original, current, resolvePhysicalPath(original), resolvePhysicalPath(current)])];

/** A durable checkout link remains a dependency while its lane is open,
 * including between stages when no process has that checkout as its cwd. */
export async function repositoryReferencesAttemptTemp(repository: string, original: string, current = original,
  inventory = new RepositoryLinkInventory(), discovered = false): Promise<boolean> {
  return (await inventory.targets(repository, discovered)).some(referencesRoot(attemptRoots(original, current)));
}

/** The hops of a path's link chain do not depend on the root asked about, so
 * one scan resolves each distinct path once however many roots a pass checks
 * against it, and each directory those paths share once. A scan is a snapshot
 * of a moment; the chain is read at the first question it is asked. */
type ScanLinks = { chains: Map<string, string[]>; components: Map<string, PathComponent> };
const linkChains = new WeakMap<ProcessScan, { inspectable: ScanLinks; opaque: ScanLinks }>();
function linkChain(scan: ProcessScan, file: string, inspectable: boolean): string[] {
  let known = linkChains.get(scan);
  if (!known) {
    const empty = (): ScanLinks => ({ chains: new Map(), components: new Map() });
    linkChains.set(scan, known = { inspectable: empty(), opaque: empty() });
  }
  const { chains, components } = inspectable ? known.inspectable : known.opaque;
  const component = (name: string) => {
    let read = components.get(name);
    if (read !== undefined) return read;
    try { read = readPathComponent(name); }
    catch (error) {
      // The kernel refused to look up this name below a directory this user
      // may not search. A process of the same user with ordinary rights is
      // refused there too, so the path leads it nowhere further. One that
      // denies inspection may hold other rights, and stays unresolved.
      if (!inspectable || (error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      read = UNREACHED;
    }
    components.set(name, read);
    return read;
  };
  const chainOf = (target: string) => {
    let chain = chains.get(target);
    if (!chain) chains.set(target, chain = followLinkChain(target, component));
    return chain;
  };
  // Most inputs are one plain name below a directory already followed.
  const slash = file.lastIndexOf(path.sep), name = file.slice(slash + 1);
  if (slash > 0 && name && name !== "." && name !== ".." && !chains.has(file)) {
    const parent = chainOf(file.slice(0, slash)), reached = parent.at(-1)!, current = reached === path.sep ? path.sep + name : reached + path.sep + name;
    if (component(reached) === null && typeof component(current) !== "string") return [...parent.slice(0, -1), current];
  }
  return chainOf(file);
}

/** Recognise only a user manager and the specific service processes which
 * disable procfs inspection. A process name alone never clears the scan.
 * All readable references remain in the final path and descriptor guards. */
function managedServiceProcess(proc: ProcessScan["processes"][number], procRoot: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || proc.stamped || !proc.uninspectable || !Number.isSafeInteger(proc.pid)) return false;
  const unit = "0::/user.slice/user-" + uid + ".slice/user@" + uid + ".service/";
  const observe = (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const dir = path.join(procRoot, String(pid));
    const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
    const stat = () => {
      const line = read("stat");
      const fields = line.slice(line.lastIndexOf(")") + 1).trim().split(/\s+/);
      if (!line.startsWith(pid + " (") || !/^[RSDI]$/.test(fields[0]!) || !/^[1-9]\d*$/.test(fields[19]!)) return "";
      return [fields[1], fields[3], fields[19]].join(" ");
    };
    const before = stat();
    if (!before || fs.statSync(dir).uid !== uid) return null;
    const group = read("cgroup").trim(), name = read("comm").trim(), args = read("cmdline");
    if (stat() !== before || read("cgroup").trim() !== group) return null;
    const [parent, session, start] = before.split(" ").map(Number);
    if (!parent || !session || !start) return null;
    return { pid, name, args, group, parent, session, start };
  };
  type Row = NonNullable<ReturnType<typeof observe>>;
  const manager = (row: Row | null, child: Row) => !!row && row.name === "systemd" && row.parent === 1
    && row.session === row.pid && row.start <= child.start && row.group === unit + "init.scope"
    && /^\/(?:usr\/)?lib\/systemd\/systemd\0--user\0$/.test(row.args);
  try {
    const row = observe(proc.pid);
    if (!row || row.name !== proc.uninspectable) return false;
    if (row.name === "systemd") return manager(row, row);
    if (row.name === "(sd-pam)") return row.session === row.parent && row.group === unit + "init.scope"
      && row.args === "(sd-pam)\0" && manager(observe(row.parent), row);
    const leader = row.session === row.pid ? row : observe(row.parent);
    if (!leader || leader.pid !== row.session || leader.session !== leader.pid || leader.start > row.start
      || leader.group !== row.group || !manager(observe(leader.parent), leader)) return false;
    if (row.group === unit + "app.slice/gpg-agent.service" && leader.name === "gpg-agent"
      && leader.args === "/usr/bin/gpg-agent\0--supervised\0")
      return row === leader || row.name === "scdaemon" && row.args === "scdaemon\0--multi-server\0";
    return row.group === unit + "app.slice/gcr-ssh-agent.service" && leader.name === "gcr-ssh-agent"
      && /^\/(?:usr\/)?lib(?:exec)?\/gcr-ssh-agent\0/.test(leader.args)
      && row.name === "ssh-agent" && ["ssh", ".ssh"].some(name =>
        row.args === "/usr/bin/ssh-agent\0-D\0-a\0/run/user/" + uid + "/gcr/" + name + "\0");
  } catch { return false; }
}

/** Any other unreadable process may hold the root through a cwd or file. */
export function attemptProcessScanComplete(scan: ProcessScan, procRoot = "/proc"): boolean {
  return !scan.unverified && scan.processes.every(proc => proc.uninspectable === undefined || managedServiceProcess(proc, procRoot));
}

/** Idle processes can still depend on a symlink in their checkout. Resolve
 * links without descending through them, including currently dangling links.
 * Every checkout that holds a live process is read; there is no count at
 * which the check gives up and holds everything. */
export function attemptProcessReferencesClear(original: string, current: string, scan: ProcessScan): boolean {
  // An inventory that could not read every process proves no root free.
  if (scan.unverified) return false;
  const roots = attemptRoots(original, current);
  const held = referencesRoot(roots);
  const referenced = (file: string, inspectable: boolean, strict = false) => {
    if (held(file)) return true;
    try {
      // A path can traverse a protected root and finish outside it. Keep
      // every forwarding hop and each directory climbed by '..', even when
      // realpath could return a final destination immediately.
      return linkChain(scan, path.isAbsolute(file) ? file : path.resolve(file), inspectable).some(held);
    } catch (error) {
      if (error instanceof AttemptTempBudgetDeferred) throw error;
      if (strict) throw error;
      return true; // An unresolved live input grants no deletion authority.
    }
  };
  // Processes of one session share most of their environment, libraries and
  // working directory. An input that cleared once clears for all of them.
  const cleared = new Map<string, Set<string>>();
  const repeated = (context: string, value: string) => {
    let seen = cleared.get(context);
    if (!seen) cleared.set(context, seen = new Set());
    return seen.has(value) || !seen.add(value);
  };
  return !scan.processes.some(process => process.paths.some(file => !repeated(process.uninspectable === undefined ? "path" : "refused path", file)
      && referenced(file, process.uninspectable === undefined, true))
    // An input can be a flag value or an embedded shell argument even if
    // the command has no file open there yet.
    || process.references?.some(value => {
      if (!value || repeated(process.uninspectable === undefined ? `input at ${process.cwd ?? ""}` : "refused input", value)) return false;
      if (roots.some(root => value.includes(root))) return true;
      // A cmdline token can be a whole path (including spaces), a flag value
      // or a shell command containing quoted/embedded absolute inputs. Keep
      // components in kernel order when expanding relative paths from the
      // cwd the scan recorded.
      const assignment = /^--?[^=\s]+=([\s\S]*)$/.exec(value)?.[1];
      const candidates = [value, ...(assignment === undefined ? [] : [assignment]),
        ...[...value.matchAll(/["'](\/[^"']+)["']|\/(?:[^\s\x00'"`=;|&<>])+/g)].map(match => match[1] ?? match[0])];
      return candidates.some(candidate => {
        if (path.isAbsolute(candidate)) return processPathWithinLimits(candidate) && referenced(candidate, process.uninspectable === undefined);
        // A process that refuses inspection has no working directory to read.
        const cwd = process.uninspectable === undefined ? process.cwd : undefined;
        return !!cwd && candidate.length > 0 && !candidate.startsWith("-")
          && (!/\s/.test(candidate) || candidate === assignment)
          && processPathWithinLimits(cwd + path.sep + candidate)
          && referenced(cwd + path.sep + candidate, true);
      });
    }));
}
/** The working directory of every live process in the scan, and the processes
 * holding each, which tell whether a directory's holders have all exited.
 * Only the cwd the scan recorded counts. A row without one names no cwd: the
 * disk cleaner adds rows from the release observer that carry only the paths
 * under its root, so the first of their paths can be an open log or database,
 * and reading that as a cwd refused every root of the pass. */
function processWorkingDirectories(scan: ProcessScan) {
  const cwds: string[] = [];
  const holders = new Map<string, (number | null)[]>();
  for (const process of scan.processes) {
    checkAttemptTempDeadline();
    const cwd = process.uninspectable === undefined ? process.cwd : undefined;
    if (!cwd?.startsWith(path.sep)) continue;
    cwds.push(cwd);
    holders.set(cwd, [...holders.get(cwd) ?? [], process.namespace ? process.pid : null]);
  }
  return { cwds, holders };
}

/** Reads the link inventory of every checkout a live process works in, once,
 * before any root is examined. Each completed read stays in the inventory (and
 * in its retained reads) for the root checks that follow and for the next
 * tick. A checkout whose read cannot finish inside its window is counted and
 * the others are still read, so every tick leaves the inventory more complete
 * than it found it. A read that fails for another reason is not cached; the
 * root check repeats it and meets the same error. */
export async function warmCheckoutInventory(scan: ProcessScan, inventory: RepositoryLinkInventory): Promise<{ checkouts: number; incomplete: number }> {
  const { cwds, holders } = processWorkingDirectories(scan);
  inventory.retainDiscoveries(cwds);
  const repositories = new Set<string>();
  for (const cwd of cwds) {
    try { const repository = inventory.repositoryOf(cwd, holders.get(cwd)); if (repository) repositories.add(repository); }
    catch (error) { if (error instanceof AttemptTempBudgetDeferred) throw error; }
  }
  let incomplete = 0;
  for (const repository of [...repositories].sort()) {
    try { await inventory.targets(repository, true); }
    catch (error) { if (error instanceof AttemptTempBudgetDeferred) incomplete++; }
  }
  return { checkouts: repositories.size, incomplete };
}

export async function attemptReferencesClear(original: string, current: string, scan: ProcessScan,
  containers?: (roots: readonly string[]) => Promise<boolean>,
  inventory = new RepositoryLinkInventory(), onHold?: (reasonCode: string) => void): Promise<boolean> {
  const hold = await attemptReferenceHold(original, current, scan, containers, inventory);
  if (hold) onHold?.(hold);
  return hold === null;
}

export function attemptUnixSocketReferenced(original: string, current: string): boolean {
  if (process.platform !== "linux") return false;
  const held = referencesRoot(attemptRoots(original, current));
  // Every connection repeats its listener's name, and most sockets share a few
  // directories: each name and each directory is resolved once per read.
  const sockets = new Set<string>(), parents = new Map<string, string>();
  for (const line of fs.readFileSync("/proc/net/unix", "utf8").split("\n").slice(1)) {
    const socket = line.trim().split(/\s+/).slice(7).join(" ");
    if (socket.startsWith(path.sep)) sockets.add(socket);
  }
  for (const socket of sockets) {
    if (held(socket)) return true;
    const named = path.resolve(socket), directory = path.dirname(named);
    let parent = parents.get(directory);
    if (parent === undefined) parents.set(directory, parent = resolvePhysicalPath(directory));
    if (held(path.join(parent, path.basename(named)))) return true;
    let link = true;
    try { link = fs.lstatSync(named, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch { /* Resolved in full below. */ }
    if (link && held(resolvePhysicalPath(named))) return true;
  }
  return false;
}

async function attemptReferenceHold(original: string, current: string, scan: ProcessScan,
  containers?: (roots: readonly string[]) => Promise<boolean>,
  inventory = new RepositoryLinkInventory()) {
  if (!attemptProcessReferencesClear(original, current, scan)) return "process_reference";
  if (attemptUnixSocketReferenced(original, current)) return "unix_socket_reference";
  const repositories = new Set<string>();
  const consumers = new Map<string, Set<string>>();
  const { cwds: processCwds, holders } = processWorkingDirectories(scan);
  // The scan is the list of live processes. Discoveries recorded for an
  // earlier root of this tick stay only for cwds a live process still holds.
  inventory.retainDiscoveries(processCwds);
  const discover = () => {
    for (const cwd of processCwds) {
      const repository = inventory.repositoryOf(cwd, holders.get(cwd));
      if (!repository) continue;
      repositories.add(repository);
      consumers.set(repository, (consumers.get(repository) ?? new Set()).add(cwd));
    }
  };
  const checkoutLinksIn = async () => {
    for (const repository of [...repositories].sort()) {
      try { if (await repositoryReferencesAttemptTemp(repository, original, current, inventory, true)) return true; }
      catch (error) {
        // A checkout removed after every process in it exited holds no link.
        if (!vanished(error) || ![...consumers.get(repository) ?? []].every(cwd => inventory.abandoned(cwd))) throw error;
        repositories.delete(repository);
      }
    }
    return false;
  };
  discover();
  if (await checkoutLinksIn()) return "checkout_link_reference";
  if (process.platform === "linux") {
    const hold = containers
      ? await containers([original, current]) ? null : "container_reference_observer_hold"
      : await containerReferenceHold([original, current]);
    if (hold) return hold;
  }
  // The container query yields. Re-resolve every consumer checkout and links
  // after it, then synchronously validate the directory snapshots so a late
  // disappearance, permission change, replacement, or link creation cannot
  // ride on the earlier negative inventory.
  discover();
  if (await checkoutLinksIn()) return "checkout_link_reference";
  const roots = attemptRoots(original, current);
  return [...repositories].every(repository => inventory.unchanged(repository, roots)) ? null : "checkout_changed";
}

async function containerMountsClear(roots: readonly string[], remaining?: () => number): Promise<boolean> {
  return await containerReferenceHold(roots, remaining) === null;
}

/** One mount of a running container: where it comes from on the host and
 * where the container sees it. `destination` is `null` when the runtime did
 * not report it, which proves nothing about the path the container uses. */
export type ContainerMount = { source: string; destination: string | null };

/** The bind-mount and volume mounts of every running container. `null` means
 * the inventory could not be read whole, which proves nothing. Without a
 * container runtime there is nothing to hold. */
export async function readContainerMounts(remaining?: () => number): Promise<ContainerMount[] | null> {
  let active: string[];
  try { active = (await run("docker", ["ps", "-q"], remaining?.())).stdout.trim().split(/\s+/).filter(Boolean); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  if (active.length > 1024 || new Set(active).size !== active.length) return null;
  const mounts: ContainerMount[] = [];
  for (let offset = 0; offset < active.length; offset += 32) {
    const ids = active.slice(offset, offset + 32);
    // Read only ownership metadata, in bounded replies. Whole inspect output
    // also includes credentials and unrelated configuration.
    const output = (await run("docker", ["inspect", "--format", '{"Id":{{json .Id}},"Mounts":{{json .Mounts}}}', ...ids], remaining?.())).stdout;
    const containers = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (containers.length !== ids.length) return null;
    for (const id of ids) {
      const matches = containers.filter(container => typeof container?.Id === "string" && container.Id.startsWith(id));
      if (matches.length !== 1 || !Array.isArray(matches[0].Mounts)) return null;
      for (const mount of matches[0].Mounts as { Type?: string; Source?: string; Destination?: string }[]) {
        if (mount.Type === "tmpfs") continue;
        if (typeof mount.Source !== "string" || !path.isAbsolute(mount.Source)) return null;
        mounts.push({ source: mount.Source, destination: typeof mount.Destination === "string" && path.isAbsolute(mount.Destination) ? mount.Destination : null });
      }
    }
  }
  return mounts;
}

const physicalRootsOf = (roots: readonly string[]) => [...new Set(roots.flatMap(root => [root, resolvePhysicalPath(root)]))];

/** Whether running containers hold any of the roots. One rule for the ledger
 * sweep, the unregistered pass and the namespace cleanup:
 *
 * - a mount of a root or of anything inside it holds exactly that data;
 * - a mount of an ancestor that the container sees at the same path (Delegatus's
 *   own containers mount the whole home directory onto itself) holds nothing by
 *   itself, because a process of that container reports its paths the way this
 *   process scan matches them, so one working inside a root shows in the scan;
 * - a mount of an ancestor at another destination holds: a process there
 *   reports the root under a path this scan cannot match;
 * - an inventory that could not be read whole, or a mount of an ancestor whose
 *   destination is unknown, holds. */
export function containerMountHold(roots: readonly string[], mounts: readonly ContainerMount[] | null): "container_inventory_unknown" | "container_mount_reference" | null {
  if (!mounts) return "container_inventory_unknown";
  const physicalRoots = physicalRootsOf(roots);
  for (const mount of mounts) {
    const sources = [mount.source, resolvePhysicalPath(mount.source)];
    if (sources.some(source => physicalRoots.some(root => inside(source, root)))) return "container_mount_reference";
    if (!sources.some(source => physicalRoots.some(root => inside(root, source)))) continue;
    const samePath = mount.destination !== null && sources.includes(mount.destination);
    if (!samePath) return "container_mount_reference";
  }
  return null;
}

async function containerReferenceHold(roots: readonly string[], remaining?: () => number) {
  return containerMountHold(roots, await readContainerMounts(remaining));
}

const markers = ["(", "-name", ".delegatus-keep", "-o", "-path", "*/worktrees/*/gitdir",
  "-o", "-name", ".git", ")"];
const MARKER_LIMIT = 10_000;
const protectionMarker = (file: string, isDirectory: boolean) => path.basename(file) === ".delegatus-keep"
  || path.basename(file) === ".git"
  || path.basename(file) === "gitdir" && /(?:^|\/)worktrees\/.*\/gitdir$/.test(file.replaceAll(path.sep, "/"));
function markerContent(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // Bound the read even if a writer grows or replaces the marker after stat.
    const content = Buffer.alloc(4097);
    return content.subarray(0, fs.readSync(fd, content, 0, content.length, 0));
  } finally { fs.closeSync(fd); }
}
function markerHolds(file: string, directory: string, original: string): boolean {
  if (path.basename(file) === ".delegatus-keep") return true;
  const stat = fs.lstatSync(file);
  // A real checkout's metadata is a local-only dependency. Its ownership
  // cannot be inferred from the enclosing attempt's former launch record.
  if (path.basename(file) === ".git" && stat.isDirectory()) return true;
  if (!stat.isFile() || stat.size > 4096) return true;
  const content = fs.readFileSync(file, "utf8");
  if (path.basename(file) === ".git" && stat.size === 0 && isUvCacheMarker(file)) return false;
  const pointer = path.basename(file) === "gitdir" ? content.trim()
    : /^gitdir: (.+)\s*$/.exec(content)?.[1]?.trim();
  if (!pointer) return true;
  const lexical = path.resolve(path.dirname(file), pointer);
  // Quarantine moves the whole root; absolute fixture links still name its
  // original location. Translate only that exact containment boundary.
  const target = inside(lexical, original) ? directory + lexical.slice(original.length) : lexical;
  try { return !inside(target, directory) || !inside(fs.realpathSync(target), fs.realpathSync(directory)); }
  catch { return true; }
}

// Same bounded classifier inside the narrowly mounted cleanup namespace.
// find supplies file names as argv, so whitespace and newlines stay literal.
const containerClassifier = `
  for file do
    test "$(basename "$file")" != .delegatus-keep || exit 75
    test -f "$file" && test ! -L "$file" || exit 75
    size=$(stat -c %s "$file") || exit
    test "$size" -le 4096 || exit 75
    if test "$(basename "$file")" = .git && test "$size" = 0; then
      printf '%s\\n' "$(dirname "$file")" | grep -Eq '/sdists-v[0-9]+(/|$)' && continue
    fi
    value=$(cat "$file") || exit
    case "$file" in */worktrees/*/gitdir) target=$value;;
      *) case "$value" in "gitdir: "*) target=\${value#gitdir: };; *) exit 75;; esac;; esac
    case "$target" in "$ORIGINAL"/*) target=/attempt\${target#"$ORIGINAL"};;
      /*) ;; *) target=$(dirname "$file")/$target;; esac
    case "$target" in /attempt/*) ;; *) exit 75;; esac
    test -e "$target" || exit 75
    target=$(readlink -f "$target") || exit 75
    case "$target" in /attempt/*) ;; *) exit 75;; esac
  done`;
const utilityImages = ["busybox:*", "alpine:*", "debian:*", "ubuntu:*", "postgres:*", "redis:*"];
export async function attemptTempUtilityImage(remaining?: () => number): Promise<string> {
  if (process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE) return process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
  for (const pattern of utilityImages) {
    const found = (await run("docker", ["image", "ls", "--filter", `reference=${pattern}`, "--format", "{{.ID}}"], remaining?.())).stdout.trim().split(/\s+/)[0];
    if (found) return found;
  }
  throw new Error("no installed container cleanup utility image");
}
/** The files of an attempt root that the evidence ledger links, relative to
 * it: pictures a stage report, a bridge report or a task named by their path
 * in the root (the report picture index). A root that recorded-check custody
 * still holds counts as evidence whole. Only these count in the namespace's
 * no-evidence proof; an image of a checked-out source tree is no recorded
 * evidence and no longer blocks a tree this user cannot read. An unreadable
 * index proves nothing. */
export function ledgerLinkedEvidence(original: string): string[] {
  if (recordedRootHeld(original)) throw new Error("recorded-check custody holds this root; the no-evidence proof refuses");
  const rows = reportMediaIndex();
  if (rows === null) throw new Error("report picture index is unreadable; the no-evidence proof cannot run");
  const roots = [path.resolve(original)];
  try { roots.push(path.join(fs.realpathSync(path.dirname(original)), path.basename(original))); }
  catch { /* A quarantined original keeps its lexical name. */ }
  const linked = new Set<string>();
  for (const row of rows) {
    const named = path.resolve(row.path), root = roots.find(candidate => named.startsWith(candidate + path.sep));
    if (!root) continue;
    linked.add(path.relative(root, named));
  }
  return [...linked];
}
/** Consumes the linked paths the command passes first: `linked` is 1 when any
 * of them exists in the mounted tree. */
const linkedEvidence = 'count=$1; shift; linked=0; while test "$count" -gt 0; do '
  + 'if test -e "/attempt/$1" || test -L "/attempt/$1"; then linked=1; fi; shift; count=$((count - 1)); done; ';
const noEvidence = 'test "$linked" = 0 || exit 75; ';
/** The cleanup container cannot run at all: no docker, no installed utility
 * image, or a refusal by the daemon or the image (exit 125 to 127). Retrying
 * does not help; the sweep holds the root for the operator. */
export const PRIVILEGED_CLEANUP_UNAVAILABLE = "privileged cleanup unavailable";
const unavailable = (detail: string) => new Error(`${PRIVILEGED_CLEANUP_UNAVAILABLE}: ${detail}`);
export const privilegedCleanupUnavailable = (error: unknown) => String((error as Error)?.message ?? error).includes(PRIVILEGED_CLEANUP_UNAVAILABLE);

// The same utility computes and verifies this digest. Include sub-second
// directory timestamps, modes and identities without parsing file names.
// Each command writes separately so a failed find/stat/sort cannot be hidden
// by a successful last command in a pipeline.
const namespaceSnapshot = "find /attempt -xdev -type d -exec stat -c '%d:%i:%f:%y:%z' {} + > /tmp/directories || exit; "
  + 'test "$(wc -l < /tmp/directories)" -le 10000 || exit 75; '
  + 'LC_ALL=C sort /tmp/directories > /tmp/sorted || exit; '
  + 'sha256sum /tmp/sorted > /tmp/digest || exit; read digest rest < /tmp/digest; ';
export type AttemptNamespaceProtection = { digest: string };
type NamespaceBudget = { budgetMs?: number; bytes?: number; recordedOnly?: boolean; expectedIdentity?: string; accountCpuSeconds?: (seconds: number) => void; beforeRemoval?: () => void };
type AttemptRemovalSettings = NamespaceBudget & {
  closedRoot?: boolean;
  /** Called when native deletion starts or the cleanup namespace reaches its delete command. */
  mutationStarted?: () => void;
  /** Synchronous entry authority; full checkout validation brackets repair. */
  permissionAuthority?: () => boolean;
  permissionDispatchGuard?: (binding?: () => boolean) => boolean;
  permissionChange?: AttemptProtection["permissionChange"];
  nativeRemove?: (directory: string, mutationStarted: () => void) => Promise<void>;
};
function namespaceTimeout(settings: NamespaceBudget): number {
  // At least five seconds, then one second per 16 MiB, clipped to the
  // caller's remaining observation budget. Large trees get the whole bound.
  const bytes = settings.bytes && settings.bytes > 0 ? settings.bytes : 512 * 1024 ** 2;
  const sized = 5_000 + Math.ceil(bytes / (16 * 1024 ** 2)) * 1_000;
  return Math.max(0, Math.min(30_000, settings.budgetMs ?? 30_000, sized));
}

async function containerCommand(directory: string, operation: "inspect" | "remove" | "measure" | "evidence" | "snapshot", original = directory,
  guard?: () => Promise<boolean>, requireNoEvidence = false, dispatchGuard?: () => boolean,
  settings: NamespaceBudget = {}, protection?: AttemptNamespaceProtection, mutationStarted?: () => void): Promise<{ identity: string; stdout: string }> {
  // A measurement has no trustworthy size yet: use the remaining maximum.
  const until = performance.now() + attemptTempRemaining(namespaceTimeout(operation === "measure" ? { budgetMs: settings.budgetMs } : settings));
  const remaining = () => {
    const ms = Math.floor(attemptTempRemaining(until - performance.now()));
    if (ms <= 0) throw new AttemptTempBudgetDeferred("attempt namespace time budget exhausted");
    return ms;
  };
  const initial = fs.lstatSync(directory);
  if (!initial.isDirectory() || initial.isSymbolicLink()) throw new Error("attempt namespace root changed");
  const identity = `${initial.dev}:${initial.ino}`;
  // Running containers may hold files through mount aliases that an ordinary
  // proc observer cannot read. Never stop or exec into one for reclamation.
  if (!await containerMountsClear([directory, original], remaining)) throw new Error("container ownership could not be cleared for the attempt tree");
  let image: string;
  try { image = await attemptTempUtilityImage(remaining); }
  catch (error) {
    if (error instanceof AttemptTempBudgetDeferred) throw error;
    throw unavailable(attemptTempFailureDetail(error));
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(image) || directory.includes(",")) throw unavailable("invalid container cleanup input");
  const inspection = 'export ORIGINAL=$1; shift; find /attempt -xdev "$@" -print > /tmp/markers || exit; '
    + 'test "$(wc -l < /tmp/markers)" -le 10000 || exit 75; '
    + `find /attempt -xdev "$@" -exec /bin/sh -c ${"'" + containerClassifier.replaceAll("'", "'\\''") + "'"} sh {} + || exit; `;
  const body = operation === "snapshot" ? namespaceSnapshot + 'printf "%s\\n" "$digest"'
    : operation === "measure" ? 'exec du -skx /attempt'
    : operation === "evidence" ? noEvidence
      : inspection + (requireNoEvidence ? noEvidence : "")
        + (operation === "remove" ? 'printf "%s\\n" "DELEGATUS_REMOVAL_STARTED"; { time -p find /attempt -xdev -depth -mindepth 1 -delete; } 2>/tmp/usage; status=$?; awk \'$1=="user"{u=$2}$1=="sys"{s=$2}END{print "DELEGATUS_RM_CPU:"(u+s)}\' /tmp/usage; exit "$status"' : 'exit 0');
  if (protection && !/^[a-f0-9]{64}$/.test(protection.digest)) throw new Error("invalid attempt namespace snapshot");
  const verify = protection ? namespaceSnapshot + `test "$digest" = '${protection.digest}' || exit 75; ` : "";
  const script = 'identity=$1; shift; test "$(stat -c %d:%i /attempt)" = "$identity" || exit 75; ' + linkedEvidence + verify + body;
  if (guard && !await guard()) throw new Error("attempt authority changed before namespace removal");
  // Read after the guard's awaits, so a picture named meanwhile still counts.
  const linked = operation === "evidence" || requireNoEvidence ? ledgerLinkedEvidence(original) : [];
  const final = fs.lstatSync(directory);
  if (!final.isDirectory() || final.isSymbolicLink() || `${final.dev}:${final.ino}` !== identity)
    throw new Error("attempt identity changed before namespace dispatch");
  if (operation === "remove" && dispatchGuard && !dispatchGuard())
    throw new Error("attempt temp deferred: authority changed before namespace removal");
  // Only this owned tree is writable. No pull, network, socket, privileged
  // mode or host namespace is granted to the cleanup container.
  const cleanupReserveMs = 1000;
  const timeout = remaining();
  if (timeout <= cleanupReserveMs + 250)
    throw new AttemptTempBudgetDeferred("tick deadline leaves no bounded namespace cleanup window");
  const name = `delegatus-attempt-${randomUUID()}`;
  // Docker's daemon can start work after its client was killed. Translate the
  // remaining monotonic window to the Linux boot clock shared by the mount
  // namespace, then sample that clock AGAIN inside the container. Reserve the
  // timeout kill grace and the coarse /proc/uptime sampling interval too.
  const uptime = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
  if (!Number.isFinite(uptime)) throw new Error("namespace boot clock unavailable");
  const cutoff = Math.floor(uptime + remaining() - cleanupReserveMs - 250);
  const deadlineScript = 'cutoff=$1; shift; '
    + `seconds=$(awk -v cutoff="$cutoff" '{ ms=cutoff-$1*1000; if(ms<=0) exit 75; printf "%.3f", ms/1000 }' /proc/uptime) `
    + '|| { echo DELEGATUS_DEADLINE_EXHAUSTED >&2; exit 75; }; '
    + 'exec timeout -k 0.2s "$seconds" /bin/sh "$@"';
  let result: { stdout: string };
  let failure: unknown;
  const commandTimeout = Math.max(1, remaining() - cleanupReserveMs);
  const commandCutoff = sweepMonotonicNow() + commandTimeout;
  // Record the baseline and durable intent before the destructive command.
  // The bind mount pins the admitted directory inode for the container even
  // if its source pathname is replaced after dispatch.
  if (operation === "remove") settings.beforeRemoval?.();
  try {
    result = await run("docker", ["run", "--rm", "--name", name, "--pull=never", "--network=none", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=4m",
    "--cap-drop=ALL", "--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER", "--security-opt=no-new-privileges", "--pids-limit=32", "--memory=128m", "--cpus=1", "--user=0",
      "--mount", `type=bind,source=${directory},target=/attempt${operation !== "remove" ? ",readonly" : ""}`,
      "--entrypoint", "/bin/sh", image, "-c", deadlineScript, "sh", String(cutoff), "-c", script, "sh", identity,
      String(linked.length), ...linked, original, ...markers], commandTimeout);
  } catch (error) {
    const stopped = error as { code?: unknown; killed?: boolean; signal?: string };
    const code = stopped.code;
    const ownedTimeout = stopped.killed && stopped.signal === "SIGKILL" && stopped.code == null && sweepMonotonicNow() >= commandCutoff;
    failure = error instanceof AttemptTempBudgetDeferred ? error
      : ownedTimeout || Number(code) === 124
        || String((error as { stderr?: unknown }).stderr ?? "").includes("DELEGATUS_DEADLINE_EXHAUSTED")
        ? Object.assign(new AttemptTempBudgetDeferred("namespace tick deadline exhausted; retry next tick"), { cause: error }) : error;
  }
  // The name exists before dispatch, so cleanup does not depend on receiving
  // a CID file or command output. The inner absolute cutoff also fences a
  // daemon that receives a delayed run request after this cleanup request.
  try { await run("docker", ["rm", "--force", name], Math.min(750, remaining())); }
  catch (cleanupError) {
    if (cleanupError instanceof AttemptTempBudgetDeferred && (!failure || failure instanceof AttemptTempBudgetDeferred)) throw cleanupError;
    if (!/no such container/i.test(attemptTempFailureDetail(cleanupError)))
      throw new Error(`owned cleanup container removal failed: ${attemptTempFailureDetail(cleanupError)}`, { cause: failure ?? cleanupError });
  }
  if (failure) {
    const output = String((failure as { stdout?: unknown }).stdout ?? "");
    if (operation === "remove" && !(Number((failure as { code?: unknown }).code) === 75
      && !output.includes("DELEGATUS_REMOVAL_STARTED"))) mutationStarted?.();
    if (failure instanceof AttemptTempBudgetDeferred) throw failure;
    const code = (failure as NodeJS.ErrnoException & { code?: unknown }).code;
    if (code === "ENOENT" || [125, 126, 127].includes(Number(code))) throw unavailable(attemptTempFailureDetail(failure));
    throw new Error(attemptTempFailureDetail(failure), { cause: failure });
  }
  if (operation === "remove" && result!.stdout.includes("DELEGATUS_REMOVAL_STARTED")) mutationStarted?.();
  const cpu = /DELEGATUS_RM_CPU:([0-9.]+)/.exec(result!.stdout)?.[1];
  if (cpu) settings.accountCpuSeconds?.(Number(cpu));
  return { identity, stdout: result!.stdout };
}

function removeEmptyNamespaceRoot(directory: string, identity: string, postDeleteGuard?: () => boolean) {
  const current = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!current?.isDirectory() || current.isSymbolicLink() || `${current.dev}:${current.ino}` !== identity)
    throw new Error("attempt identity changed before namespace rmdir");
  if (postDeleteGuard && !postDeleteGuard()) throw new Error("attempt temp deferred: authority changed before namespace rmdir");
  fs.rmdirSync(directory);
}

/** Native find streams an arbitrarily large owned tree; the owned worker and
 * each command impose time bounds instead of permanently retaining it at an
 * entry-count ceiling. Linked worktrees remain with their preservation owner. */
export async function inspectAttemptTree(directory: string, original = directory, settings: NamespaceBudget = {}): Promise<boolean> {
  return await attemptTreeHold(directory, original, settings) === null;
}

export async function attemptTreeHold(directory: string, original = directory, settings: NamespaceBudget = {}) {
  const markerCode = (file: string) => path.basename(file) === ".delegatus-keep" ? "keep_marker" : "git_boundary";
  if (process.platform === "win32") {
    const pending = [directory]; let found = 0;
    while (pending.length) {
      const current = pending.pop()!;
      for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
        const file = path.join(current, entry.name);
        const marker = protectionMarker(file, entry.isDirectory());
        if (marker && ++found > MARKER_LIMIT) return "protection_marker_limit";
        if (marker && markerHolds(file, directory, original)) return markerCode(file);
        if (entry.isDirectory()) pending.push(file);
      }
    }
    return null;
  }
  const until = performance.now() + attemptTempRemaining(namespaceTimeout(settings));
  try {
    const found = (await run("find", [directory, "-xdev", ...markers, "-print0"], Math.max(1, Math.min(15_000, Math.floor(attemptTempRemaining(until - performance.now())))))).stdout.split("\0").filter(Boolean);
    if (found.length > MARKER_LIMIT) return "protection_marker_limit";
    const held = found.find(file => markerHolds(file, directory, original));
    return held ? markerCode(held) : null;
  }
  catch (error) {
    if (error instanceof AttemptTempBudgetDeferred || process.platform !== "linux") throw error;
    try { await containerCommand(directory, "inspect", original, undefined, false, undefined,
      { ...settings, budgetMs: attemptTempRemaining(until - performance.now()) }); return null; }
    catch (fallbackError) { if (fallbackError instanceof AttemptTempBudgetDeferred) throw fallbackError; return "namespace_tree_hold"; }
  }
}

/** Traversal slice, retained in SQLite when a root needs another helper tick.
 * This limits preparation per visit, never the size of a removable tree. */
export const ATTEMPT_PROTECTION_DIRECTORY_LIMIT = 16_384;
export type AttemptProtection = {
  current: () => boolean;
  mutationDirectories?: readonly AttemptMutationWatch[];
  namespace?: AttemptNamespaceProtection;
  permissionChange?: (file: string, mode: number, apply: () => void) => void;
};
/** Pin the root and the one directory undergoing owner permission repair.
 * Recursive deletion still requires the independent descendant snapshot. */
export function closedAttemptProtection(directory: string): AttemptProtection {
  const signature = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":");
  let rootVersion = signature(fs.lstatSync(directory, { bigint: true }));
  let permission: { file: string; version: string } | undefined;
  const watches: AttemptMutationWatch[] = [directory];
  const current = () => {
    try {
      checkAttemptTempDeadline();
      return signature(fs.lstatSync(directory, { bigint: true })) === rootVersion
        && (!permission || signature(fs.lstatSync(permission.file, { bigint: true })) === permission.version);
    } catch { return false; }
  };
  return { current, mutationDirectories: watches, permissionChange: (file, mode, apply) => {
    if (!inside(file, directory) || !current()) throw new AttemptTempBudgetDeferred("closed root changed before permission repair");
    const before = fs.lstatSync(file, { bigint: true });
    if (mode !== (Number(before.mode & BigInt(0o7777)) | 0o700))
      throw new AttemptTempBudgetDeferred("permission repair must preserve current non-owner mode bits");
    const watchCount = watches.length;
    permission = { file, version: signature(before) }; watches.push(file, ...attemptPathWatches([file], false));
    try {
      if (!current()) throw new AttemptTempBudgetDeferred("closed root changed during permission repair");
      apply();
      const after = fs.lstatSync(file, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs
        || before.uid !== after.uid || before.gid !== after.gid || before.nlink !== after.nlink
        || after.mode !== (before.mode & ~BigInt(0o7777) | BigInt(mode)))
        throw new AttemptTempBudgetDeferred("directory changed during permission repair");
      if (file === directory) rootVersion = signature(after);
      permission.version = signature(after);
      if (!current()) throw new AttemptTempBudgetDeferred("closed root changed after permission repair");
    } finally { permission = undefined; watches.length = watchCount; }
  } };
}
/** An independent directory and marker snapshot protects both new markers and
 * in-place rewrites even when expired evidence is deliberately discarded. Native metadata is checked synchronously
 * after awaited observations. Opaque descendants also require their digest
 * to be checked inside the removal namespace. Never follow links. */
export async function snapshotAttemptProtection(directory: string, budgetMs = 30_000, namespaceRemoval = false, bytes?: number, original = directory):
  Promise<AttemptProtection> {
  const until = performance.now() + attemptTempRemaining(Math.max(0, Math.min(30_000, budgetMs)));
  const directories = new Map<string, string>();
  const markerFiles = new Map<string, { version: string; content?: Buffer }>();
  const readableDirectories: string[] = [];
  const signature = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":");
  const pending = [directory];
  const device = fs.lstatSync(directory).dev;
  let inaccessible = false;
  const budget = () => {
    if (attemptTempRemaining(until - performance.now()) <= 0) throw new AttemptTempBudgetDeferred("attempt protection snapshot budget exceeded");
  };
  let inventory = AttemptProtectionInventory.exists(directory, original) || directory !== original && AttemptProtectionInventory.exists(original)
    ? new AttemptProtectionInventory(directory, signature(fs.lstatSync(directory, { bigint: true })), original, budget) : undefined;
  let checkpointed = inventory !== undefined;
  const checkpoint = () => {
    if (!inventory) {
      checkpointed = true;
        inventory = new AttemptProtectionInventory(directory, signature(fs.lstatSync(directory, { bigint: true })), original, budget);
      inventory.seed(directories, readableDirectories, markerFiles, pending);
    }
  };
  let visited = 0;
  let active: string | undefined;
  try {
    while (inventory ? inventory.pending() !== undefined : pending.length > 0) {
      if (attemptTempRemaining(until - performance.now()) <= 0 || visited >= ATTEMPT_PROTECTION_DIRECTORY_LIMIT) {
        checkpoint(); throw new AttemptTempBudgetDeferred("attempt protection inventory checkpointed; retry next tick");
      }
      const current = inventory?.pending() ?? pending.pop()!, stat = fs.lstatSync(current, { bigint: true });
      active = current;
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("attempt protection directory changed");
      const version = signature(stat), children: string[] = [], markersHere = new Map<string, { version: string; content?: Buffer }>();
      visited++;
      if (stat.dev !== BigInt(device)) {
        // Watch mount bindings directly; the removal mount guard holds them
        // without entering a cleanup namespace to inspect their contents.
        if (inventory) inventory.record(current, version, true, [], markersHere);
        else { directories.set(current, version); readableDirectories.push(current); }
        active = undefined;
        continue;
      }
      let entries: fs.Dir | undefined;
      let readable = false;
      try {
        entries = fs.opendirSync(current);
        for (let entry; (entry = entries.readSync());) {
          budget();
          if (entry.isDirectory()) children.push(path.join(current, entry.name));
          const file = path.join(current, entry.name);
          if (protectionMarker(file, entry.isDirectory())) {
            if (markerFiles.size + markersHere.size >= MARKER_LIMIT) throw new AttemptTempBudgetDeferred("attempt protection marker budget exceeded");
            const marker = fs.lstatSync(file, { bigint: true });
            markersHere.set(file, { version: signature(marker),
              content: marker.isFile() && marker.size <= BigInt(4096) ? markerContent(file) : undefined });
          }
        }
        // Some runtimes open the directory on the first read. Only a completed
        // iteration proves this directory can also be watched from the host.
        readable = true;
      } catch (error) {
        if (process.platform !== "linux" || !["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        inaccessible = true;
      } finally { entries?.closeSync(); }
      if (inventory) inventory.record(current, version, readable, children, markersHere);
      else {
        directories.set(current, version); for (const child of children) pending.push(child);
        if (readable) readableDirectories.push(current);
        for (const [file, marker] of markersHere) markerFiles.set(file, marker);
      }
      active = undefined;
    }
    inventory?.load(directories, readableDirectories, markerFiles, budget);
    inaccessible ||= readableDirectories.length !== directories.size;
    if (markerFiles.size > MARKER_LIMIT) throw new AttemptTempBudgetDeferred("attempt protection marker budget exceeded");
    // Checkpointed rows are observations from older helpers. Verify every row
    // before returning a fresh proof; late descendant pins cannot be absorbed.
    if (inventory) {
      let changed = false;
      for (const [file, version] of directories) { budget(); if (signature(fs.lstatSync(file, { bigint: true })) !== version) { changed = true; break; } }
      for (const [file, marker] of markerFiles) {
        budget();
        if (signature(fs.lstatSync(file, { bigint: true })) !== marker.version
          || marker.content && !markerContent(file).equals(marker.content)) { changed = true; break; }
      }
      if (changed) {
        inventory.discard(); inventory = undefined;
        throw new AttemptTempBudgetDeferred("attempt protection inventory changed; retry from a fresh snapshot");
      }
    }
  } catch (error) {
    if (inventory && !(error instanceof AttemptTempBudgetDeferred)) {
      inventory.discard(); inventory = undefined;
      throw new AttemptTempBudgetDeferred(`attempt protection inventory invalidated: ${attemptTempFailureDetail(error)}`);
    }
    if (!checkpointed && error instanceof AttemptTempBudgetDeferred) {
      if (active) pending.push(active);
      checkpoint();
    }
    throw error;
  } finally { inventory?.close(); }
  let namespace: AttemptNamespaceProtection | undefined;
  if (inaccessible) {
    const result = await containerCommand(directory, "snapshot", directory, undefined, false, undefined,
      { budgetMs: attemptTempRemaining(until - performance.now()), bytes });
    const digest = result.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid attempt namespace protection reply");
    namespace = { digest };
  }
  const current = () => {
    // Callers using native deletion cannot validate opaque descendants.
    // The retention adapter opts in only when it passes the digest to the
    // removal namespace, which rechecks every directory before deletion.
    if (namespace && !namespaceRemoval) return false;
    try {
      for (const [file, before] of directories) { checkAttemptTempDeadline(); if (signature(fs.lstatSync(file, { bigint: true })) !== before) return false; }
      for (const [file, before] of markerFiles) {
        if (signature(fs.lstatSync(file, { bigint: true })) !== before.version
          || before.content && !markerContent(file).equals(before.content)) return false;
      }
      return true;
    } catch { return false; }
  };
  return { namespace, current, mutationDirectories: [...readableDirectories, ...[...markerFiles.keys()].map(file => ({ file }))], permissionChange: (file, mode, apply) => {
    if (namespace || !current()) throw new AttemptTempBudgetDeferred("protection changed before permission repair");
    const before = fs.lstatSync(file, { bigint: true });
    apply();
    const after = fs.lstatSync(file, { bigint: true });
    // Only our chmod may advance ctime/mode. A new entry changes mtime;
    // replacement, ownership and link changes are never absorbed into proof.
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs
      || before.uid !== after.uid || before.gid !== after.gid || before.nlink !== after.nlink
      || after.mode !== (before.mode & ~BigInt(0o7777) | BigInt(mode)))
      throw new AttemptTempBudgetDeferred("directory changed during permission repair");
    if (before.isDirectory()) directories.set(file, signature(after));
    if (!current()) throw new AttemptTempBudgetDeferred("protection changed during permission repair");
  } };
}

/** Refuse even same-device bind mounts, including mounts added while an
 * awaited guard was running. An unreadable mount table grants no permission. */
function assertAttemptMountsClear(directory: string) {
  if (process.platform !== "linux") return;
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n")) {
    const encoded = line.split(" ")[4];
    if (!encoded) throw new Error("attempt mount inventory is invalid");
    const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (inside(mount, directory)) throw new AttemptTempBudgetDeferred("mount boundary changed before attempt removal");
  }
}
const descriptorMount = (fd: number) => {
  const id = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  if (!id) throw new Error("attempt descriptor mount identity unavailable");
  return id;
};

/** Repair only directories in an admitted owned tree. Pin each entry without
 * following a symlink, then chmod directory descriptors. O_PATH opens mode 000;
 * the proc descriptor names that inode even if its directory entry changes.
 * All child paths are relative to a held parent, on the root's device. */
function repairAttemptPermissions(directory: string, authority: () => boolean, budgetMs: number, permissionChange?: AttemptProtection["permissionChange"], dispatchGuard?: (binding?: () => boolean) => boolean, disposable = false) {
  // Descendant lookup through these pinned descriptors requires Linux procfs.
  // Other platforms keep their existing native removal path.
  if (process.platform !== "linux") return { rollback() {}, release() {} };
  const until = performance.now() + attemptTempRemaining(Math.max(0, Math.min(30_000, budgetMs)));
  const uid = process.getuid?.();
  if (uid === undefined) return { rollback() {}, release() {} };
  const initial = fs.lstatSync(directory);
  const physicalRoot = fs.realpathSync(directory);
  assertAttemptMountsClear(physicalRoot);
  let rootMount: string | undefined;
  const checkBudget = () => {
    if (attemptTempRemaining(until - performance.now()) <= 0) throw new AttemptTempBudgetDeferred("attempt permission repair time budget exhausted");
  };
  const check = () => {
    checkBudget();
    if (!authority()) throw new AttemptTempBudgetDeferred("authority changed before permission repair");
  };
  type Entry = { fd: number; pinned: string; expected: string; identity: string };
  const stack: Array<Entry & { entries: fs.Dir }> = [];
  const changed: Array<{ fd: number; mode: number }> = [];
  const retainedFds = new Set<number>();
  const bound = (entry: Entry) => {
    const mount = descriptorMount(entry.fd);
    const linked = fs.lstatSync(entry.expected, { throwIfNoEntry: false });
    if (fs.readlinkSync(entry.pinned) !== entry.expected || !linked || linked.isSymbolicLink()
      || `${linked.dev}:${linked.ino}` !== entry.identity || mount !== rootMount)
      throw new AttemptTempBudgetDeferred("permission repair entry left its admitted root or mount");
  };
  const enter = (file: string, expected: string, root = false) => {
    if (disposable) checkBudget(); else check();
    // O_PATH is Linux-specific and is intentionally combined with O_NOFOLLOW:
    // a symlink descriptor is classified and closed without touching its target.
    const fd = fs.openSync(file, 0x200000 | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let keepDescriptor = false;
    try {
      const stat = fs.fstatSync(fd);
      // File modes do not prevent unlink from a writable parent. A file can
      // gain an external hardlink after fstat, so never chmod regular files.
      if (stat.isSymbolicLink() || stat.dev !== initial.dev || stat.uid !== uid || !stat.isDirectory()) return;
      if (root && `${stat.dev}:${stat.ino}` !== `${initial.dev}:${initial.ino}`) throw new Error("attempt permission repair root changed");
      const mode = stat.mode | 0o700;
      const pinned = `/proc/self/fd/${fd}`;
      if (root) rootMount = descriptorMount(fd);
      const entry = { fd, pinned, expected, identity: `${stat.dev}:${stat.ino}` };
      const validate = () => {
        // Inventory can be slow. Recheck the pinned binding and authority
        // after it, before granting any permission change.
        if (!disposable) assertAttemptMountsClear(physicalRoot);
        for (const parent of stack) bound(parent);
        bound(entry);
        check();
      };
      if (!disposable || root || mode !== stat.mode) validate();
      if (mode !== stat.mode) {
        validate();
        const apply = () => {
          check();
          // Every permission write uses the same final fence as removal.
          // Complete descriptor/mount/protection observations before it;
          // no filesystem read may follow admission before this write.
          if (dispatchGuard && !dispatchGuard(() => {
            for (const parent of stack) bound(parent);
            bound(entry); return true;
          })) throw new AttemptTempBudgetDeferred("authority changed before permission repair");
          fs.chmodSync(pinned, mode & 0o7777);
          // Additive owner-bit repairs in disposable scratch survive a budget
          // cut. The next pass skips repaired directories, with no descriptor
          // retained per changed entry. Retained trees keep their rollback.
          if (!disposable) { changed.push({ fd, mode: stat.mode & 0o7777 }); retainedFds.add(fd); }
        };
        if (permissionChange) permissionChange(path.join(directory, path.relative(physicalRoot, expected)), mode & 0o7777, apply);
        else apply();
      }
      if (!disposable) validate();
      stack.push({ ...entry, entries: fs.opendirSync(pinned) });
      keepDescriptor = true;
    } finally { if (!keepDescriptor && !retainedFds.has(fd)) fs.closeSync(fd); }
  };
  const cleanupFailures: unknown[] = [];
  const close = () => {
    const frame = stack.pop()!;
    try { frame.entries.closeSync(); } catch (error) { cleanupFailures.push(error); }
    if (!retainedFds.has(frame.fd)) {
      try { fs.closeSync(frame.fd); } catch (error) { cleanupFailures.push(error); }
    }
  };
  const closeRetained = (entries: Array<{ fd: number; mode: number }>) => {
    for (const { fd } of entries) {
      retainedFds.delete(fd);
      try { fs.closeSync(fd); } catch (error) { cleanupFailures.push(error); }
    }
  };
  const release = () => {
    closeRetained(changed.splice(0));
    if (cleanupFailures.length) throw new AggregateError(cleanupFailures.splice(0), "attempt permission descriptor cleanup failed");
  };
  const rollback = () => {
    const failures: unknown[] = [];
    const entries = changed.splice(0).reverse();
    for (const entry of entries) {
      try { fs.chmodSync(`/proc/self/fd/${entry.fd}`, entry.mode); }
      catch (error) { failures.push(error); }
    }
    closeRetained(entries);
    failures.push(...cleanupFailures.splice(0));
    if (failures.length) throw new AggregateError(failures, "attempt permission rollback failed");
  };
  try {
    enter(directory, physicalRoot, true);
    while (stack.length) {
      if (disposable) checkBudget(); else check();
      const frame = stack[stack.length - 1];
      if (!disposable) for (const parent of stack) bound(parent);
      const entry = frame.entries.readSync();
      if (entry) {
        // Directory write permission authorizes unlink; file modes stay unchanged.
        // Skip files and links before opening descriptors in the large-tree path.
        if (!disposable || !entry.isFile() && !entry.isSymbolicLink()) enter(path.join(frame.pinned, entry.name), path.join(frame.expected, entry.name));
      }
      else close();
    }
  } catch (error) {
    while (stack.length) close();
    try { rollback(); } catch (rollbackError) {
      throw new Error(`${attemptTempFailureDetail(error)}; attempt permission rollback or descriptor cleanup failed: ${attemptTempFailureDetail(rollbackError)}`, { cause: error });
    }
    throw error;
  } finally { while (stack.length) close(); }
  return { rollback, release };
}

/** An unreadable tree can retire only when the readonly namespace proves it
 * has no captures. The deletion namespace repeats that proof at dispatch. */
export async function attemptTreeHasNoEvidence(directory: string, original: string): Promise<void> {
  await containerCommand(directory, "evidence", original);
}

export async function removeAttemptTree(directory: string, original = directory, guard?: () => Promise<boolean>, requireNoEvidence = false,
  dispatchGuard?: () => boolean, postDeleteGuard = dispatchGuard, discardExpiredEvidence = false,
  protection?: AttemptNamespaceProtection, settings: AttemptRemovalSettings = {}): Promise<void> {
  let repair: ReturnType<typeof repairAttemptPermissions> | undefined;
  let mutationStarted = false;
  try {
    if (requireNoEvidence || protection) {
      const { identity } = await containerCommand(directory, "remove", original, guard, requireNoEvidence || !discardExpiredEvidence, dispatchGuard, settings, protection,
        settings.mutationStarted);
      removeEmptyNamespaceRoot(directory, identity, postDeleteGuard);
      return;
    }
    if (dispatchGuard && !dispatchGuard()) throw new Error("attempt temp deferred: authority changed before native removal");
    if (discardExpiredEvidence && guard && dispatchGuard && postDeleteGuard) {
      repair = repairAttemptPermissions(directory, settings.permissionAuthority ?? postDeleteGuard, settings.budgetMs ?? 30_000,
        settings.permissionChange, settings.permissionDispatchGuard ?? dispatchGuard, settings.closedRoot);
      // Repeat all observations after repair, including checkout references,
      // and reauthorize after the last await.
      // The synchronous dispatch guard below is the last word.
      if (!await guard()) throw new AttemptTempBudgetDeferred("authority changed after permission repair");
    }
    assertAttemptMountsClear(fs.realpathSync(directory));
    // Mount and physical-path reads may observe a changed root or protection.
    // Admit from the final synchronous snapshots immediately before native rm.
    if (dispatchGuard && !dispatchGuard()) throw new AttemptTempBudgetDeferred("authority changed before native removal");
    settings.beforeRemoval?.();
    try {
      if (settings.nativeRemove) await settings.nativeRemove(directory, () => { mutationStarted = true; settings.mutationStarted?.(); });
      else await removeTreeWithinAttemptBudget(directory, () => { mutationStarted = true; settings.mutationStarted?.(); }, undefined,
        settings.expectedIdentity, settings.accountCpuSeconds);
      repair?.release();
    }
    catch (error) {
      repair?.release();
      if (error instanceof AttemptTempBudgetDeferred) throw error;
      if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") || process.platform !== "linux") throw error;
      try {
        const claimedDirectory = typeof (error as { claimedDirectory?: unknown }).claimedDirectory === "string"
          ? (error as { claimedDirectory: string }).claimedDirectory : undefined;
        if (claimedDirectory) {
          const claimedIdentity = (error as { claimedIdentity?: unknown }).claimedIdentity;
          if (typeof claimedIdentity !== "string" || settings.expectedIdentity && claimedIdentity !== settings.expectedIdentity)
            throw new Error("attempt removal claim identity unavailable; payload retained");
          restoreAttemptTempClaim(claimedDirectory, directory, claimedIdentity);
        }
        const { identity } = await containerCommand(directory, "remove", original, guard, !discardExpiredEvidence, dispatchGuard, settings, protection,
          () => { mutationStarted = true; settings.mutationStarted?.(); });
        removeEmptyNamespaceRoot(directory, identity, postDeleteGuard);
      } catch (fallbackError) {
        if (fallbackError instanceof AttemptTempBudgetDeferred) throw fallbackError;
        throw new Error(`${attemptTempFailureDetail(error)}; cleanup fallback: ${attemptTempFailureDetail(fallbackError)}`, { cause: fallbackError });
      }
    }
  } catch (error) {
    // Permission repair changes no data. Retained trees roll back their modes;
    // disposable closed roots keep additive owner-bit progress across cutoffs.
    // Once deletion starts, the journal records possible partial removal.
    if (!mutationStarted) repair?.rollback();
    if (error instanceof AttemptTempBudgetDeferred) throw error;
    throw new Error(attemptTempFailureDetail(error), { cause: error });
  }
}

const kibibytes = (output: string | undefined) => {
  const field = output?.trim().split(/\s+/)[0];
  const value = field ? Number(field) : NaN;
  return Number.isFinite(value) && value >= 0 ? value * 1024 : null;
};

export async function measureAttemptAllocation(directory: string, settings: NamespaceBudget = {}): Promise<{ bytes: number; unreadable: boolean; reason?: string }> {
  if (settings.recordedOnly) {
    const blocks = fs.lstatSync(directory).blocks;
    return { bytes: Math.max(settings.bytes ?? 0, Number.isFinite(blocks) ? blocks * 512 : 0), unreadable: false };
  }
  if (process.platform === "win32") return { bytes: await measureTempBytes(directory), unreadable: false };
  const until = performance.now() + attemptTempRemaining(Math.max(0, Math.min(30_000, settings.budgetMs ?? 30_000)));
  if (attemptTempRemaining(until - performance.now()) <= 0) throw new AttemptTempBudgetDeferred("attempt measurement time budget exhausted");
  let partial: number | null = null;
  let reason: string | undefined;
  try {
    const bytes = kibibytes((await run("du", ["-skx", "--", directory], Math.max(1, Math.floor(attemptTempRemaining(until - performance.now()))))).stdout);
    if (bytes !== null) return { bytes, unreadable: false };
  } catch (error) {
    partial = kibibytes((error as { stdout?: string }).stdout);
    reason = attemptTempFailureDetail(error);
  }
  const bytes = partial ?? fs.lstatSync(directory).blocks * 512;
  if (process.platform === "linux" && performance.now() < until) {
    try {
      const namespaceBytes = kibibytes((await containerCommand(directory, "measure", directory, undefined, false, undefined,
        { ...settings, budgetMs: attemptTempRemaining(until - performance.now()) })).stdout);
      if (namespaceBytes !== null) return { bytes: namespaceBytes, unreadable: false };
    }
    catch (error) { reason = attemptTempFailureDetail(error); }
  }
  return { bytes, unreadable: true, ...(reason ? { reason } : {}) };
}

/** Each emitted row is a full root walk. A killed helper can leave verified
 * rows for completed roots and a start marker for the interrupted operand. */
export async function measureAttemptAllocations(directories: readonly string[], settings: NamespaceBudget = {}): Promise<Map<string, AttemptAllocationSample | null>> {
  const result = new Map<string, AttemptAllocationSample | null>();
  if (!directories.length) return result;
  if (process.platform === "win32") {
    for (const directory of directories) {
      result.set(directory, null);
      try {
        const stat = fs.lstatSync(directory);
        const sample = await measureAttemptAllocation(directory, settings);
        if (!sample.unreadable) result.set(directory, { identity: `${stat.dev}:${stat.ino}`, bytes: sample.bytes, links: [] });
      } catch { /* Keep the prior sample for this operand. */ }
    }
    return result;
  }
  const budget = attemptTempRemaining(Math.min(30_000, settings.budgetMs ?? 30_000));
  if (budget <= 0) return result;
  let stdout: string;
  // The sweep itself can run from a compiled server bundle. Resolve this
  // traced executable from the release root, which the sweep launcher sets.
  const worker = path.join(process.cwd(), "src/lib/runtime/attemptTempAllocationWorker.ts");
  try { stdout = (await run(process.execPath, [worker, ...directories], budget)).stdout; }
  catch (error) { stdout = (error as { stdout?: string }).stdout ?? ""; }
  // A killed helper may stop mid-write. Only parse newline-terminated rows.
  let directory: string | undefined;
  for (const line of stdout.slice(0, stdout.lastIndexOf("\n") + 1).split("\n")) {
    if (/^\d+$/.test(line)) {
      directory = directories[Number(line)];
      if (directory !== undefined) result.set(directory, null);
    } else if (directory !== undefined && line.startsWith("{")) {
      result.set(directory, JSON.parse(line) as AttemptAllocationSample);
      directory = undefined;
    }
  }
  return result;
}

export async function allocatedAttemptBytes(directory: string, settings: NamespaceBudget = {}): Promise<number> {
  return (await measureAttemptAllocation(directory, settings)).bytes;
}

/** A directory inside an attempt tree that this user cannot list or empty.
 * Containers that ran as another user leave them: database data, browser
 * profiles, lock directories. Removing one needs privileges the sweep does not
 * use, so it is reported for the operator. `bytes` is what du could read in it. */
export type BlockedSubtree = { path: string; uid: number; mode: string; bytes: number; unreadable: boolean };
/** Entries one root reports in full; `count` still counts every one. */
export const BLOCKED_SUBTREE_REPORT_LIMIT = 16;

/** Every directory under `directory` that native removal would fail on, each
 * reported once at its top: it is not listable, not searchable or not
 * writable for this user, and not empty. */
export async function blockedSubtrees(directory: string, limit = BLOCKED_SUBTREE_REPORT_LIMIT): Promise<{ count: number; entries: BlockedSubtree[] }> {
  if (process.platform === "win32") return { count: 0, entries: [] };
  let output: string;
  try {
    output = (await run("find", [directory, "-xdev", "-mindepth", "1", "-type", "d",
      "(", "!", "-readable", "-o", "!", "-writable", "-o", "!", "-executable", ")", "-prune", "-printf", "%U\\0%m\\0%p\\0"])).stdout;
  } catch (error) {
    // find exits 1 when something below vanished or refused; what it printed
    // stands, and a refused directory is pruned above before it is entered.
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout !== "string") throw error;
    output = stdout;
  }
  const fields = output.split("\0");
  const found: Array<{ path: string; uid: number; mode: string }> = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [uid, mode, file] = [Number(fields[index]), fields[index + 1]!, fields[index + 2]!];
    if (!file || !Number.isInteger(uid)) continue;
    // An empty directory is removed by its parent however it is owned.
    try { if (fs.readdirSync(file).length === 0) continue; } catch { /* Not listable: it stays reported. */ }
    found.push({ path: file, uid, mode });
  }
  const entries: BlockedSubtree[] = [];
  for (const entry of found.slice(0, limit)) {
    const measured = await measureAttemptAllocation(entry.path).catch(() => ({ bytes: 0, unreadable: true }));
    entries.push({ ...entry, ...measured });
  }
  return { count: found.length, entries };
}
