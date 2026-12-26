import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// MOVED_FROM, MOVED_TO, CREATE, DELETE: every way an entry can appear under a
// name or leave it. A symbolic link cannot be edited in place.
const ENTRY_EVENTS = 0x40 | 0x80 | 0x100 | 0x200;
const QUEUE_OVERFLOW = 0x4000, WATCH_ENDED = 0x8000;
/** Reported by the moved directory itself. */
const MOVE_SELF = 0x800, ATTRIB = 0x4;
const ONLY_DIRECTORY = 0x1000000, DONT_FOLLOW = 0x2000000, ADD_TO_WATCH = 0x20000000;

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
    // Absent now, so nothing tells what it was.
    if (!stat || stat.isSymbolicLink() || stat.isDirectory()) throw new UnreadableCheckoutName(directory);
  }
}
/** A link's target as written, or a refusal when text cannot carry it. */
export function readCheckoutLink(link: string): string {
  const value = fs.readlinkSync(link);
  if (maybeLossy(value) && lossy(fs.readlinkSync(link, "buffer"))) throw new UnreadableCheckoutName(path.dirname(link));
  return value;
}

/** The kernel cannot report this checkout's changes. The caller validates it
 * directory by directory instead. */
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

/** One read of one checkout, valid until anything in it changes. */
export class FedCheckout {
  /** The link targets of the finished read. */
  targets: readonly string[] | null = null;
  /** Set by the first change. It is never cleared: a new read starts over. */
  broken = false;
  /** Watches of the directories above the checkout, where only a move counts. */
  readonly above = new Set<number>();
  readonly device: number;
  readonly identity: string;
  constructor(readonly repository: string, private readonly feed: CheckoutChangeFeed) {
    const stat = fs.lstatSync(repository);
    this.device = stat.dev;
    this.identity = rootIdentity(stat);
  }
  /** Starts events for a directory before it is read. False when it is gone. */
  watch(directory: string) { return this.feed.watch(this, directory); }
  /** Whether nothing in the checkout has changed since its read began. */
  current(): boolean {
    this.feed.drain();
    if (this.broken) return false;
    const stat = fs.lstatSync(this.repository, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || rootIdentity(stat) !== this.identity) this.broken = true;
    return !this.broken;
  }
}

/** One sweep's tripwire over the checkouts it has read.
 *
 * A checkout holds a scratch root only through a symbolic link, so a removal
 * needs proof that no link was made since the checkout was read. Directory
 * timestamps give it for one stat per directory and per proof. The kernel's
 * queue gives it for one read: each directory is watched before it is listed,
 * so an entry made later is either in the list or in the queue.
 *
 * Nothing here looks at what changed. Any entry made, removed or renamed in
 * the checkout, a moved directory in it or above it, an ended watch, a full
 * queue or a changed mount in it voids the read, and the root waits for a later
 * pass. The queue lives for one sweep. */
export class CheckoutChangeFeed {
  private readonly watched = new Map<number, FedCheckout[]>();
  private readonly checkouts = new Map<string, FedCheckout>();
  private readonly buffer = Buffer.allocUnsafe(64 * 1024);
  private closed = false;
  private constructor(private readonly queue: NonNullable<ReturnType<typeof openQueue>>) {}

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
    this.breakAll();
    this.queue.close();
  }
  /** Watches held now; the cost of a proof must not follow this number. */
  get size() { return this.watched.size; }

  /** The read another sweep of this tick finished, while it still holds, or a
   * new one. Every directory above the checkout is watched first: while one is
   * away, everything in the checkout reads as absent. */
  begin(repository: string): FedCheckout {
    if (!LOCAL_FILE_SYSTEMS.has(Number(fs.statfsSync(repository).type))) throw new CheckoutFeedUnavailable("checkout file system reports no local changes");
    if (fs.realpathSync(repository) !== repository) throw new CheckoutFeedUnavailable("checkout is reached through a link");
    const known = this.checkouts.get(repository);
    if (known?.targets && known.current()) return known;
    if (known) this.drop(known);
    this.drain();
    const checkout = new FedCheckout(repository, this);
    this.checkouts.set(repository, checkout);
    for (let above = path.dirname(repository); above !== path.dirname(above); above = path.dirname(above)) {
      const wd = this.add(above, MOVE_SELF | ADD_TO_WATCH);
      if (wd < 0) { this.drop(checkout); throw new CheckoutFeedUnavailable("checkout ancestor watch unavailable"); }
      if (this.use(wd, checkout)) checkout.above.add(wd);
    }
    return checkout;
  }
  /** Forgets a checkout and ends the watches no other checkout uses. */
  drop(checkout: FedCheckout) {
    checkout.broken = true;
    if (this.checkouts.get(checkout.repository) === checkout) this.checkouts.delete(checkout.repository);
    for (const [wd, users] of this.watched) {
      const left = users.filter(user => user !== checkout);
      if (left.length) { if (left.length < users.length) this.watched.set(wd, left); continue; }
      this.watched.delete(wd);
      this.queue.library.symbols.inotify_rm_watch(this.queue.fd, wd);
    }
  }
  private add(directory: string, mask: number) {
    return this.queue.library.symbols.inotify_add_watch(this.queue.fd, Buffer.from(directory + "\0"), mask | ONLY_DIRECTORY | DONT_FOLLOW);
  }
  /** One inode has one watch, which nested checkouts share. False when this
   * checkout already used it. */
  private use(wd: number, checkout: FedCheckout) {
    const users = this.watched.get(wd);
    if (users?.includes(checkout)) return false;
    if (users) users.push(checkout); else this.watched.set(wd, [checkout]);
    return true;
  }
  watch(checkout: FedCheckout, directory: string): boolean {
    const wd = this.add(directory, ENTRY_EVENTS | MOVE_SELF | ATTRIB | ADD_TO_WATCH);
    if (wd < 0) {
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) return false;
      // A mounted tree is recorded by its identity and never entered.
      if (stat.dev !== checkout.device) return true;
      throw new CheckoutFeedUnavailable("checkout directory watch unavailable");
    }
    this.use(wd, checkout);
    checkout.above.delete(wd);
    return true;
  }
  /** Reads every queued event and voids the checkouts it concerns. */
  drain() {
    // A mount can be replaced at exactly the same path or briefly cover
    // a directory during a read. No final list of mount names rules it out.
    if (this.closed || this.queue.mountsChanged()) return this.breakAll();
    for (;;) {
      let count: number;
      try { count = fs.readSync(this.queue.fd, this.buffer, 0, this.buffer.length, null); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EAGAIN") return;
        return this.breakAll();
      }
      if (count <= 0) return this.breakAll();
      for (let offset = 0; offset + 16 <= count; offset += 16 + this.buffer.readUInt32LE(offset + 12)) {
        const wd = this.buffer.readInt32LE(offset), mask = this.buffer.readUInt32LE(offset + 4);
        // A named IN_ATTRIB without IN_ISDIR changes only a leaf's
        // metadata. A link target cannot change in place. Keep self events
        // (zero name length), directory permissions and every name change.
        if (mask === ATTRIB && this.buffer.readUInt32LE(offset + 12) > 0) continue;
        if (mask & QUEUE_OVERFLOW) this.breakAll();
        for (const checkout of this.watched.get(wd) ?? []) if (mask & (WATCH_ENDED | MOVE_SELF) || !checkout.above.has(wd)) checkout.broken = true;
        if (mask & WATCH_ENDED) this.watched.delete(wd);
      }
    }
  }
  private breakAll() { for (const checkout of this.checkouts.values()) checkout.broken = true; }
}

/** A changed owner or mode can take the checkout's contents out of reach. */
const rootIdentity = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.uid}:${stat.mode}`;
