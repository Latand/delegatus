import fs from "node:fs";
import path from "node:path";
import { constants } from "node:os";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";
import { launchDigest, linuxPidfds } from "./linuxLaunch";

/* The machine's heavy check queue: delegatus-heavy takes an exclusive flock on
   this file before a run may claim a slot, so every queued run is a process
   blocked on it. The kernel names each blocked request in /proc/locks, which
   is how a queued run is found after its agent is gone and it was reparented
   out of the agent's scope. */
export const DEFAULT_HEAVY_QUEUE_LOCKS: readonly string[] = ["/tmp/delegatus-queue.lock"];

/** DELEGATUS_HEAVY_QUEUE_LOCKS (or LLV_HEAVY_QUEUE_LOCKS) lists absolute lock
 * paths separated by ":"; an empty value turns the observation off. */
export function heavyQueueLocks(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const raw = env.DELEGATUS_HEAVY_QUEUE_LOCKS ?? env.LLV_HEAVY_QUEUE_LOCKS;
  if (raw === undefined) return [...DEFAULT_HEAVY_QUEUE_LOCKS];
  return raw.split(":").filter(entry => path.isAbsolute(entry));
}

type Device = { major: number; minor: number };

/** glibc's dev_t encoding, which /proc/locks prints as hex major:minor. */
function deviceNumbers(dev: bigint): Device {
  const major = ((dev >> BigInt(8)) & BigInt(0xfff)) | ((dev >> BigInt(32)) & BigInt(0xfffff000));
  const minor = (dev & BigInt(0xff)) | ((dev >> BigInt(12)) & BigInt(0xffffff00));
  return { major: Number(major), minor: Number(minor) };
}

export type QueuedRequest = { pid: number; ahead: number };

/** Blocked flock requests on one file, in queue order. The kernel prints each
 * waiter chained behind the one before it, under the holder. `ahead` counts
 * the holder (a run still preparing for its slot) and every earlier waiter,
 * including waiters this reader cannot attribute. */
export function blockedFlockRequests(locks: string, device: Device, inode: bigint): QueuedRequest[] {
  let holders = 0;
  const waiting: number[] = [];
  for (const line of locks.split("\n")) {
    const match = /^\d+:\s+(->\s+)?FLOCK\s+\S+\s+(?:READ|WRITE)\s+(-?\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s/.exec(line);
    if (!match || parseInt(match[3]!, 16) !== device.major || parseInt(match[4]!, 16) !== device.minor
      || BigInt(match[5]!) !== inode) continue;
    if (match[1]) waiting.push(Number(match[2]));
    else holders += 1;
  }
  return waiting.flatMap((pid, index) => pid > 1 ? [{ pid, ahead: holders + index }] : []);
}

type QueueFile = { lock: string; device: Device; inode: bigint };

function queueFiles(locks: readonly string[]): QueueFile[] {
  return locks.flatMap(lock => {
    try {
      const stat = fs.statSync(lock, { bigint: true });
      return stat.isFile() ? [{ lock, device: deviceNumbers(stat.dev), inode: stat.ino }] : [];
    } catch { return []; }
  });
}

export type HeavyQueueWaiter = { lock: string; identity: ProcessIdentity; ahead: number; digest: string };

function waitersIn(table: string, files: readonly QueueFile[]): HeavyQueueWaiter[] {
  const waiters: HeavyQueueWaiter[] = [];
  for (const file of files) {
    for (const request of blockedFlockRequests(table, file.device, file.inode)) {
      const identity = captureProcessIdentity(request.pid);
      if (!identity.startIdentity) continue;
      const digest = launchDigest(request.pid);
      // A pid reused between the two reads carries another environment.
      if (!digest || !sameRecordedProcessIdentity(captureProcessIdentity(request.pid), identity)) continue;
      waiters.push({ lock: file.lock, identity, ahead: request.ahead, digest });
    }
  }
  return waiters;
}

/** Queued runs that carry an agent launch capability, with the digest that
 * names their launch. A run started outside any agent launch is never listed. */
export async function readHeavyQueueWaiters(locks: readonly string[] = heavyQueueLocks()): Promise<HeavyQueueWaiter[]> {
  if (process.platform !== "linux") return [];
  const files = queueFiles(locks);
  if (!files.length) return [];
  return waitersIn(await fs.promises.readFile("/proc/locks", "utf8"), files);
}

export type HeavyQueueStop = { stopped: number; refused: number };

/** Stops the queued runs whose launch `owns` accepts. Each run is signalled
 * through a pidfd opened on the identity recorded when it was read, and only
 * while it still carries the same launch and still waits in the same queue;
 * nothing is chosen by name, pattern or port. The wrapper waiting on the
 * request then fails its queue wait and exits, which frees its place. */
export async function stopHeavyQueueWaiters(owns: (digest: string) => boolean,
  locks: readonly string[] = heavyQueueLocks(), graceMs = 1_000): Promise<HeavyQueueStop> {
  const waiters = (await readHeavyQueueWaiters(locks)).filter(waiter => owns(waiter.digest));
  if (!waiters.length) return { stopped: 0, refused: 0 };
  const libc = linuxPidfds();
  if (!libc) return { stopped: 0, refused: waiters.length };
  const files = queueFiles(locks);
  const signalled: ProcessIdentity[] = [];
  let refused = 0;
  for (const waiter of waiters) {
    const fd = libc.symbols.pidfd_open(waiter.identity.pid, 0);
    if (fd < 0) {
      if (processIdentityStatus(waiter.identity) !== "dead") refused += 1;
      continue;
    }
    try {
      // The descriptor pins whichever process holds the pid now; signal it
      // only if that is still the recorded waiter, queued for the same launch.
      const file = files.find(entry => entry.lock === waiter.lock);
      const queued = file && blockedFlockRequests(fs.readFileSync("/proc/locks", "utf8"), file.device, file.inode)
        .some(request => request.pid === waiter.identity.pid);
      if (processIdentityStatus(waiter.identity) !== "alive" || launchDigest(waiter.identity.pid) !== waiter.digest || !queued) continue;
      if (libc.symbols.pidfd_send_signal(fd, constants.signals.SIGTERM, null, 0) === 0) signalled.push(waiter.identity);
      else refused += 1;
    } finally { fs.closeSync(fd); }
  }
  const deadline = performance.now() + graceMs;
  const alive = () => signalled.filter(identity => processIdentityStatus(identity) !== "dead");
  while (alive().length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const survivors = alive().length;
  return { stopped: signalled.length - survivors, refused: refused + survivors };
}

/** The port a pipeline controller reads: queued runs by the conversation whose
 * launch started them. `conversationFor` maps a launch digest to its
 * conversation through the agent registry's recorded spawn receipts. */
export function heavyQueuePort(conversationFor: (digest: string) => string | null, locks: () => readonly string[] = heavyQueueLocks) {
  const resolver = () => {
    const known = new Map<string, string | null>();
    return (digest: string) => {
      if (!known.has(digest)) known.set(digest, conversationFor(digest));
      return known.get(digest)!;
    };
  };
  return {
    /** Each conversation with a queued run, and how many runs wait ahead of its nearest one. */
    async observe(): Promise<ReadonlyMap<string, number>> {
      const conversation = resolver();
      const queued = new Map<string, number>();
      for (const waiter of await readHeavyQueueWaiters(locks())) {
        const id = conversation(waiter.digest);
        if (id) queued.set(id, Math.min(queued.get(id) ?? Infinity, waiter.ahead));
      }
      return queued;
    },
    async stop(conversationId: string): Promise<HeavyQueueStop> {
      const conversation = resolver();
      return await stopHeavyQueueWaiters(digest => conversation(digest) === conversationId, locks());
    },
  };
}

export type HeavyQueuePort = ReturnType<typeof heavyQueuePort>;
