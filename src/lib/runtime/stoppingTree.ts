import fs from "node:fs";

import type { ProcessIdentity } from "@/lib/agent/registry";
import { procBackend } from "@/lib/proc";
import { linuxProcessGroupId } from "@/lib/processGroup";
import { captureProcessIdentity, processIdentityStatus, systemBootEpoch, type ProcessIdentityProbe } from "@/lib/processIdentity";

/**
 * Follows a process tree from the moment a stop reads it until none of it is
 * left. One read of the tree cannot prove it gone: a captured process that runs
 * on can start another one, and once the captured one exits nothing names its
 * child any more. The watch therefore walks the children of every live member
 * again and again, takes each new process in as a member, and answers `proven`
 * only when every member was followed to its end.
 */

/** Shortest pause between two walks. A walk that costs more waits longer, so
    the watch never takes more than a fifth of the event loop. */
const WALK_INTERVAL_MS = 25;
const WALK_COST_PAUSES = 4;
/** A member that exited longer than this after its last walk ran on unobserved. */
const UNSEEN_LIMIT_MS = 500;
/** A tree nobody asks about any more is dropped, unproven, after this. */
const UNATTENDED_LIMIT_MS = 30_000;
const TREE_LIMIT = 256;

export interface StoppingTreeProbe extends ProcessIdentityProbe {
  ppidMap(): Map<number, number>;
  processGroupId(pid: number): number | null;
  /** Whether the two reads above show the present state. Only Linux does: the
      other backends answer from a snapshot that is seconds old and name no
      process group, so a tree there is followed as far as it can be seen and
      never proven gone. */
  conclusive: boolean;
  /** The control group a process runs in. Its children stay there even after
      they leave its process group and lose their parent. */
  controlGroup?(pid: number): string | null;
}

function linuxControlGroup(pid: number): string | null {
  try { return fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"); } catch { return null; }
}

const systemProbe = (): StoppingTreeProbe => ({
  pidAlive: pid => procBackend.pidAlive(pid),
  processIdentity: pid => procBackend.processIdentity(pid),
  processExited: pid => procBackend.processExited(pid),
  bootEpoch: systemBootEpoch,
  ppidMap: () => procBackend.ppidMap(),
  processGroupId: linuxProcessGroupId,
  controlGroup: linuxControlGroup,
  conclusive: procBackend.name === "linux",
});

interface Member { identity: ProcessIdentity; seenAt: number; gone: boolean }

const keyOf = (identity: Readonly<ProcessIdentity>) => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`;

export interface StoppingTreeOptions {
  probe?: StoppingTreeProbe;
  /** `performance.now()` from before the tree was read. */
  readAt?: number;
  /** The root was already dead when the tree was read, so nobody knows what
      it had started. The rest is followed and stopped, and never proven. */
  partial?: boolean;
  /** Asked before each timed walk; false ends the watch unproven. */
  wanted?(): boolean;
}

export class StoppingTree {
  /** A stop signalled this tree and its root is dead or was sent SIGKILL. */
  stopped = false;
  private readonly members = new Map<string, Member>();
  private readonly controlGroups = new Set<string>();
  private walkedPids: ReadonlySet<number> | null = null;
  private lost: boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attendedAt = performance.now();
  private readonly probe: StoppingTreeProbe;

  constructor(tree: Iterable<ProcessIdentity>, private readonly options: StoppingTreeOptions = {}) {
    this.probe = options.probe ?? systemProbe();
    this.lost = !this.probe.conclusive || options.partial === true;
    const seenAt = options.readAt ?? performance.now();
    for (const identity of tree) this.add(identity, seenAt, false);
    this.schedule(WALK_INTERVAL_MS);
  }

  /** Takes in processes an earlier stop recorded. One that is already gone and
      was never a member here ran on after that record with nobody looking. */
  include(recorded: Iterable<ProcessIdentity>): void {
    for (const identity of recorded) {
      if (this.members.has(keyOf(identity))) continue;
      const gone = this.exited(identity);
      if (gone) this.lost = true;
      this.add(identity, performance.now(), gone);
    }
    this.attend();
  }

  /** Keeps the watch running for a caller that still needs it. */
  attend(): void {
    this.attendedAt = performance.now();
    if (!this.timer) this.schedule(WALK_INTERVAL_MS);
  }

  identities(): ProcessIdentity[] { return [...this.members.values()].map(member => ({ ...member.identity })); }

  finished(): boolean { return [...this.members.values()].every(member => member.gone); }

  /** Whether no later walk can prove this tree gone. */
  unprovable(): boolean { return this.lost; }

  /** Whether every process of the tree was followed to its end. */
  proven(): boolean {
    if (!this.finished()) this.observe();
    return !this.lost && this.finished();
  }

  /** Walks the tree once more. Exits are read before the walk, so a walk that
      finds every member gone also looked for what they left behind. */
  observe(): void {
    if (this.finished()) return;
    const at = performance.now();
    try { this.walk(at); }
    catch { this.lost = true; }
  }

  end(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.finished()) this.lost = true;
  }

  private add(identity: ProcessIdentity, seenAt: number, gone: boolean): void {
    this.members.set(keyOf(identity), { identity: { ...identity }, seenAt, gone });
    const group = gone ? null : this.probe.controlGroup?.(identity.pid);
    if (group) this.controlGroups.add(group);
  }

  private exited(identity: ProcessIdentity): boolean {
    const status = processIdentityStatus(identity, this.probe);
    return status === "dead" || status === "alive" && this.probe.processExited?.(identity.pid) === true;
  }

  private walk(at: number): void {
    const running = new Set<number>();
    const leaders = new Set<number>();
    for (const member of this.members.values()) {
      if (!member.gone && this.exited(member.identity)) {
        member.gone = true;
        if (at - member.seenAt > UNSEEN_LIMIT_MS) this.lost = true;
      }
      if (!member.gone) { member.seenAt = at; running.add(member.identity.pid); }
      /* A process group outlives its leader, and its number is not given to
         another process meanwhile. It names the orphans of a member that
         exited between two walks. */
      const current = this.probe.processIdentity(member.identity.pid);
      if (current === null || current === member.identity.startIdentity) leaders.add(member.identity.pid);
    }
    const parents = this.probe.ppidMap();
    const groups = new Map<number, number | null>();
    const walkedBefore = this.walkedPids;
    for (const pid of parents.keys()) if (!walkedBefore?.has(pid)) groups.set(pid, this.probe.processGroupId(pid));
    this.walkedPids = new Set(parents.keys());
    const found = new Set<number>();
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, parent] of parents) {
        if (pid === process.pid || running.has(pid)) continue;
        const group = groups.get(pid) ?? null;
        if (!running.has(parent) && !(group !== null && group !== pid && leaders.has(group))) continue;
        running.add(pid);
        leaders.add(pid);
        found.add(pid);
        grew = true;
      }
    }
    if (walkedBefore && this.controlGroups.size > 0) {
      /* A process that left its group and lost its parent between two walks is
         named by nothing here. It is new, runs in this tree's control group and
         was adopted by a process above this one, so the tree stays unproven. */
      const adopters = new Set<number>();
      for (let pid = parents.get(process.pid); pid !== undefined && !adopters.has(pid); pid = parents.get(pid)) adopters.add(pid);
      for (const pid of groups.keys()) {
        if (running.has(pid) || !adopters.has(parents.get(pid)!)) continue;
        const group = this.probe.controlGroup?.(pid);
        if (group && this.controlGroups.has(group)) this.lost = true;
      }
    }
    for (const pid of found) {
      const startIdentity = this.probe.processIdentity(pid);
      const identity = startIdentity === null ? null : captureProcessIdentity(pid, this.probe, startIdentity);
      if (!identity?.bootEpoch) {
        // Running without a readable identity: it can be neither stopped nor proven gone.
        if (this.probe.pidAlive(pid)) this.lost = true;
        continue;
      }
      if (!this.members.has(keyOf(identity))) this.add(identity, at, false);
    }
  }

  private schedule(delayMs: number): void {
    if (!this.probe.conclusive || this.finished()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const started = performance.now();
      if (started - this.attendedAt > UNATTENDED_LIMIT_MS || this.options.wanted?.() === false) { this.end(); return; }
      this.observe();
      this.schedule(Math.max(WALK_INTERVAL_MS, (performance.now() - started) * WALK_COST_PAUSES));
    }, delayMs);
    this.timer.unref?.();
  }
}

/** Host trees by root, kept after a stop so the next pass over the same root,
    whose tree can no longer be walked from it, continues the same watch. A
    restart forgets them and leaves those trees unproven. */
const hostTrees = new Map<string, StoppingTree>();

export function stoppingHostTree(root: Readonly<ProcessIdentity>): StoppingTree | null {
  return hostTrees.get(keyOf(root)) ?? null;
}

/** Joins the watch another stop of this live root still runs, or starts one. */
export function watchHostTree(root: Readonly<ProcessIdentity>, tree: Iterable<ProcessIdentity>, options: StoppingTreeOptions = {}): StoppingTree {
  const known = stoppingHostTree(root);
  if (known && !known.finished()) {
    known.include(tree);
    return known;
  }
  const watch = new StoppingTree([root, ...tree], options);
  hostTrees.delete(keyOf(root));
  hostTrees.set(keyOf(root), watch);
  if (hostTrees.size > TREE_LIMIT) forgetHostTree(hostTrees.keys().next().value!);
  return watch;
}

function forgetHostTree(key: string): void {
  hostTrees.get(key)?.end();
  hostTrees.delete(key);
}

/** Ends the watch of a stop that had no effect. */
export function dropHostTree(root: Readonly<ProcessIdentity>): void { forgetHostTree(keyOf(root)); }
