import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { mountPointsUnder } from "@/lib/tempSweep";
import { checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";

const inside = (file: string, root: string) => file === root || file.startsWith(root + path.sep);
const gone = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

// MOVED_FROM, MOVED_TO, CREATE, DELETE: every way an entry can appear under a
// name or leave it. A symbolic link cannot be edited in place.
const ENTRY_EVENTS = 0x40 | 0x80 | 0x100 | 0x200;
const MOVED_FROM = 0x40, QUEUE_OVERFLOW = 0x4000, WATCH_ENDED = 0x8000, IS_DIRECTORY = 0x40000000;
const MOVED_DIRECTORY = MOVED_FROM | IS_DIRECTORY;
/** Reported by the moved directory itself; a checkout root has no watched parent. */
const MOVE_SELF = 0x800;
const ONLY_DIRECTORY = 0x1000000, DONT_FOLLOW = 0x2000000;

/** File systems whose every change on this machine passes through this kernel
 * and raises an event: ext, XFS, Btrfs, F2FS, ZFS, tmpfs and overlayfs. A
 * network or FUSE file system can change with no event, so a checkout there
 * keeps the full directory validation. */
const LOCAL_FILE_SYSTEMS = new Set([0xEF53, 0x58465342, 0x9123683E, 0xF2F52010, 0x2FC12FC1, 0x01021994, 0x794C7630]);

/** Paths are held as text here, and text cannot carry a name that is not valid
 * UTF-8: it decodes to another name, which nothing has. Such an entry would
 * read as absent, so it is an unread part of the checkout and refuses. */
export class UnreadableCheckoutName extends Error {
  readonly code = "EILSEQ";
  constructor(directory: string) { super(`checkout entry is not valid UTF-8 in ${directory}`); }
}
/** Whether text may have lost bytes. The character also occurs in valid names. */
export const maybeLossy = (text: string) => text.includes("\uFFFD");
const lossy = (bytes: Buffer) => !Buffer.from(bytes.toString("utf8")).equals(bytes);
/** Refuses a directory with a link or a subdirectory whose name was lost. */
export function assertReadableNames(directory: string) {
  // Bun returns plain names here even when asked for entry types.
  for (const name of fs.readdirSync(directory, { encoding: "buffer" })) {
    if (!lossy(name)) continue;
    const stat = fs.lstatSync(Buffer.concat([Buffer.from(directory + path.sep), name]), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || stat?.isDirectory()) throw new UnreadableCheckoutName(directory);
  }
}
/** A link's target as written, or a refusal when text cannot carry it. */
export function readCheckoutLink(link: string): string {
  const value = fs.readlinkSync(link);
  if (maybeLossy(value) && lossy(fs.readlinkSync(link, "buffer"))) throw new UnreadableCheckoutName(path.dirname(link));
  return value;
}

/** The kernel refused a watch, or a directory answers under two names. The
 * caller validates this checkout directory by directory instead. */
export class CheckoutFeedUnavailable extends Error {}

function openQueue() {
  const ffi = createRequire(import.meta.url)(`bun:${"ffi"}`) as typeof import("bun:ffi");
  const library = ffi.dlopen("libc.so.6", {
    inotify_init1: { args: ["i32"], returns: "i32" },
    inotify_add_watch: { args: ["i32", "cstring", "u32"], returns: "i32" },
    inotify_rm_watch: { args: ["i32", "i32"], returns: "i32" },
    poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
  });
  // IN_NONBLOCK | IN_CLOEXEC. No child inherits the queue.
  const fd = library.symbols.inotify_init1(0x800 | 0x80000);
  if (fd < 0) { library.close(); return null; }
  let mountFd: number;
  try { mountFd = fs.openSync("/proc/self/mountinfo", fs.constants.O_RDONLY); }
  catch { fs.closeSync(fd); library.close(); return null; }
  // The kernel reports a changed mount table once per change as POLLPRI.
  const poll = Buffer.alloc(8);
  poll.writeInt32LE(mountFd, 0); poll.writeInt16LE(2, 4);
  return { fd, library, mountsChanged: () => library.symbols.poll(ffi.ptr(poll), BigInt(1), 0) !== 0,
    close: () => { fs.closeSync(fd); fs.closeSync(mountFd); library.close(); } };
}

/** The links of one checkout, read once and then kept current from the
 * kernel's change events. */
export class FedCheckout {
  /** Every symbolic link of the checkout with its target as written. */
  readonly links = new Map<string, string>();
  /** Names that changed since they were last read, and whether a directory
   * was moved away from that name. */
  readonly pending = new Map<string, boolean>();
  /** Directories where a name changed that text cannot carry. */
  readonly unreadable = new Set<string>();
  readonly identity: string;
  readonly device: number;
  complete = false;
  /** Set when events can no longer account for this checkout. It is read again. */
  broken = false;
  constructor(readonly repository: string, readonly mounts: string, private readonly feed: CheckoutChangeFeed,
    private readonly targetOf: (link: string, value: string) => string) {
    const stat = fs.lstatSync(repository);
    this.device = stat.dev;
    this.identity = rootIdentity(stat);
  }
  /** Starts events for a directory before it is read. False when it is gone. */
  watch(directory: string) { return this.feed.watch(this, directory); }
  /** Moves queued events out of the kernel's bounded queue. */
  collect() { this.feed.drain(); }
  /** The first read is over: record its links. Changes made while it ran are
   * already queued, and {@link current} applies them. */
  finish(links: Iterable<string>) {
    for (const link of links) this.addLink(link);
    this.complete = true;
  }
  addLink(link: string) {
    let value: string;
    try { value = readCheckoutLink(link); }
    catch (error) { if (gone(error) || (error as NodeJS.ErrnoException).code === "EINVAL") return; throw error; }
    this.links.set(link, this.targetOf(link, value));
  }
  /** Whether the kernel reported a change of this name or of a directory above
   * it. A listed name that is absent now has such a change, or the absence is
   * unexplained and proves nothing. */
  reported(file: string) {
    for (let current = file; inside(current, this.repository); current = path.dirname(current)) if (this.pending.has(current)) return true;
    return this.broken;
  }
  /** Whether every change drained so far has been applied. */
  get settled() { return !this.broken && this.pending.size === 0 && this.unreadable.size === 0; }
  targets(): string[] { return [...new Set(this.links.values())]; }
  /** Applies every change queued so far. False when the checkout must be read
   * again. A caller that asks about many checkouts drains the queue once. */
  current(drained = false): boolean {
    if (!drained) this.feed.drain();
    if (this.broken || !this.complete) return false;
    const stat = fs.lstatSync(this.repository, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || rootIdentity(stat) !== this.identity) { this.broken = true; return false; }
    return this.feed.settle(this);
  }
}

/** One sweep's view of what changed in the checkouts it has read.
 *
 * A checkout holds a scratch root only through a symbolic link, so a removal
 * needs the current links and nothing else about the tree. Proving "no link
 * was made" from directory timestamps costs one stat per directory for every
 * proof, and refuses the removal whenever any file is created or removed
 * anywhere in the checkout. The kernel's queue answers the same question for
 * the entries that changed: each directory is watched before it is listed, so
 * a later entry is either in the list or in the queue, and each queued name is
 * read again before an answer is given.
 *
 * The queue lives for one sweep. An overflow, a mount under a checkout or an
 * ended root watch drops the affected reads, and the next question repeats
 * the walk. */
export class CheckoutChangeFeed {
  private readonly watched = new Map<number, string>();
  private readonly checkouts = new Map<string, FedCheckout>();
  private readonly buffer = Buffer.allocUnsafe(64 * 1024);
  private mountTable: string;
  private closed = false;
  private constructor(private readonly queue: NonNullable<ReturnType<typeof openQueue>>) { this.mountTable = readMountTable(); }

  /** Null where the platform offers no such queue. */
  static open(): CheckoutChangeFeed | null {
    if (process.platform !== "linux" || typeof Bun === "undefined") return null;
    let queue: ReturnType<typeof openQueue> = null;
    try { queue = openQueue(); return queue && new CheckoutChangeFeed(queue); }
    catch { queue?.close(); return null; }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue.close();
  }
  /** Watches held now; the cost of a proof must not follow this number. */
  get size() { return this.watched.size; }

  begin(repository: string, targetOf: (link: string, value: string) => string): FedCheckout {
    if (!LOCAL_FILE_SYSTEMS.has(Number(fs.statfsSync(repository).type))) throw new CheckoutFeedUnavailable("checkout file system reports no local changes");
    this.drain();
    // Another sweep of this tick already read it and its events kept arriving.
    const known = this.checkouts.get(repository);
    if (known && known.current(true)) return known;
    const checkout = new FedCheckout(repository, this.mountsUnder(repository), this, targetOf);
    this.checkouts.set(repository, checkout);
    return checkout;
  }
  /** Forgets a checkout and ends the watches no other checkout uses. */
  drop(checkout: FedCheckout) {
    checkout.broken = true;
    if (this.checkouts.get(checkout.repository) === checkout) this.checkouts.delete(checkout.repository);
    for (const [wd, directory] of this.watched) {
      if (inside(directory, checkout.repository) && ![...this.checkouts.values()].some(other => covers(other, directory))) this.unwatch(wd);
    }
  }
  private unwatch(wd: number) {
    this.watched.delete(wd);
    this.queue.library.symbols.inotify_rm_watch(this.queue.fd, wd);
  }
  watch(checkout: FedCheckout, directory: string): boolean {
    const wd = this.queue.library.symbols.inotify_add_watch(this.queue.fd, Buffer.from(directory + "\0"),
      ENTRY_EVENTS | MOVE_SELF | ONLY_DIRECTORY | DONT_FOLLOW);
    if (wd < 0) {
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) {
        if (stat && directory === checkout.repository) throw new CheckoutFeedUnavailable("checkout root is not a directory");
        return false;
      }
      // A mounted tree is recorded by its identity and never entered.
      if (stat.dev !== checkout.device) return true;
      throw new CheckoutFeedUnavailable("checkout directory watch unavailable");
    }
    const known = this.watched.get(wd);
    if (known !== undefined && known !== directory) {
      // One inode has one watch. Two live names for it (a bind mount) would
      // leave the events of one of them unattributed.
      const other = fs.lstatSync(known, { throwIfNoEntry: false }), own = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (other && own && other.dev === own.dev && other.ino === own.ino) throw new CheckoutFeedUnavailable("checkout directory has two names");
    }
    this.watched.set(wd, directory);
    return true;
  }
  /** Moves every queued event to the checkouts that contain its name. */
  drain() {
    for (;;) {
      let count: number;
      try { count = fs.readSync(this.queue.fd, this.buffer, 0, this.buffer.length, null); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EAGAIN") break;
        return this.breakAll();
      }
      if (count <= 0) return this.breakAll();
      for (let offset = 0; offset + 16 <= count;) {
        const wd = this.buffer.readInt32LE(offset), mask = this.buffer.readUInt32LE(offset + 4), length = this.buffer.readUInt32LE(offset + 12);
        if (mask & QUEUE_OVERFLOW) this.breakAll();
        else {
          const directory = this.watched.get(wd);
          if (directory !== undefined && mask & (WATCH_ENDED | MOVE_SELF)) {
            if (mask & WATCH_ENDED) this.watched.delete(wd);
            const root = this.checkouts.get(directory);
            if (root) root.broken = true;
          } else if (directory !== undefined && mask & ENTRY_EVENTS) {
            const start = offset + 16, end = this.buffer.indexOf(0, start);
            const bytes = this.buffer.subarray(start, end < 0 || end > start + length ? start + length : end), name = bytes.toString("utf8");
            if (maybeLossy(name) && lossy(bytes)) this.queueUnreadable(directory);
            else this.queueChange(path.join(directory, name), (mask & MOVED_DIRECTORY) === MOVED_DIRECTORY);
          }
        }
        offset += 16 + length;
      }
    }
    // A mount or unmount moves no watched entry and still changes what the
    // checkout's names lead to.
    if (!this.queue.mountsChanged()) return;
    this.mountTable = readMountTable();
    for (const checkout of this.checkouts.values()) if (this.mountsUnder(checkout.repository) !== checkout.mounts) checkout.broken = true;
  }
  private breakAll() { for (const checkout of this.checkouts.values()) checkout.broken = true; }
  private mountsUnder(repository: string) { return mountPointsUnder(repository, "", () => this.mountTable).sort().join("\n"); }
  private queueChange(file: string, movedDirectory: boolean) {
    for (const checkout of this.checkouts.values()) {
      // The watches below a moved directory still carry its old name.
      if (movedDirectory && inside(checkout.repository, file)) checkout.broken = true;
      if (covers(checkout, file)) checkout.pending.set(file, movedDirectory || checkout.pending.get(file) === true);
    }
  }
  private queueUnreadable(directory: string) {
    for (const checkout of this.checkouts.values()) if (covers(checkout, path.join(directory, "entry"))) checkout.unreadable.add(directory);
  }
  /** Reads each changed name again. A directory that appeared is walked whole,
   * and events raised meanwhile are applied before this returns. */
  settle(checkout: FedCheckout): boolean {
    try {
      while (!checkout.settled) {
        const changed = [...checkout.pending], unreadable = [...checkout.unreadable];
        checkout.pending.clear(); checkout.unreadable.clear();
        for (const directory of unreadable) {
          checkAttemptTempDeadline();
          try { assertReadableNames(directory); }
          catch (error) { if (!gone(error)) throw error; }
        }
        const moved = changed.filter(([, directory]) => directory).map(([file]) => file);
        if (moved.length) this.forgetMoved(checkout, moved);
        for (const [file] of changed) {
          checkAttemptTempDeadline();
          checkout.links.delete(file);
          this.readName(checkout, file);
        }
        this.drain();
        if (checkout.broken) return false;
      }
      return true;
    } catch (error) {
      // Some of the changed names were left unread, so the walk is repeated.
      // Only a spent budget ends the caller's question itself.
      checkout.broken = true;
      if (error instanceof AttemptTempBudgetDeferred) throw error;
      return false;
    }
  }
  private forgetMoved(checkout: FedCheckout, moved: readonly string[]) {
    for (const link of checkout.links.keys()) {
      if (moved.some(root => inside(link, root))) checkout.links.delete(link);
    }
    for (const [wd, directory] of this.watched) if (moved.some(root => inside(directory, root))) this.unwatch(wd);
  }
  private readName(checkout: FedCheckout, file: string) {
    const pending = [file];
    while (pending.length) {
      const current = pending.pop()!;
      checkAttemptTempDeadline();
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      // The changed name itself may be gone. A name below it was just listed.
      if (!stat) { if (current !== file) this.assertReported(checkout, current); continue; }
      // An overlay over two file systems reports its directories under its own
      // device and its links under the layer's, so only a directory's device
      // tells a mount.
      if (stat.isSymbolicLink()) { checkout.addLink(current); continue; }
      if (!stat.isDirectory() || stat.dev !== checkout.device || path.basename(current) === ".git") continue;
      if (!this.watch(checkout, current)) { this.assertReported(checkout, current); continue; }
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); }
      catch (error) { if (!gone(error)) throw error; this.assertReported(checkout, current); continue; }
      const found = entries.filter(entry => entry.isSymbolicLink() || entry.isDirectory()).map(entry => entry.name);
      if (found.some(maybeLossy)) assertReadableNames(current);
      for (const name of found) pending.push(path.join(current, name));
    }
  }
  private assertReported(checkout: FedCheckout, file: string) {
    this.drain();
    if (!checkout.reported(file)) throw new Error(`checkout entry is missing without a change: ${file}`);
  }
}

/** A changed owner or mode can take the checkout's contents out of reach, so
 * it repeats the walk like a replaced directory. */
const rootIdentity = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.uid}:${stat.mode}`;
/** Whether a checkout's walk reaches this name: below its root and outside
 * every `.git` directory. */
function covers(checkout: FedCheckout, file: string): boolean {
  if (!inside(file, checkout.repository)) return false;
  const rest = file.slice(checkout.repository.length);
  const metadata = rest.indexOf("/.git/");
  return metadata < 0;
}
const readMountTable = () => fs.readFileSync("/proc/self/mountinfo", "utf8");
