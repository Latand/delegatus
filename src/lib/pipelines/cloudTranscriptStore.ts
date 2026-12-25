import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { performanceSpans } from "@/lib/performanceSpans";
import { retainStructuredHostEvents, type EventJournalRetentionReport } from "@/lib/runtime/structuredHostEventRetention";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { TRANSCRIPT_PAGE_CHARS, type CloudTranscriptStep } from "./cloudTranscriptContract";

/* The steps of a cloud conversation, kept on this machine after they were read
 * (docs/design/cloud-stage-conversation.md, "What is kept"). One append-only file
 * per attempt, holding what the window shows: the steps are already redacted.
 * The Viewer that owns traffic writes; nothing here is asked for by the board, a
 * lane or the start, and no failure here reaches the reader of a conversation. */

const DAY = 86_400_000;
export const CLOUD_TRANSCRIPT_LIMITS = {
  /** What one attempt's file may weigh. */
  attemptBytes: 32 * 1024 * 1024,
  /** A running stage past that lets its oldest steps go, down to this share. */
  trimTo: 0.8,
  totalBytes: 2 * 1024 ** 3,
  maxAgeMs: 30 * DAY,
  memoryBytes: 64 * 1024 * 1024,
};
export type CloudTranscriptLimits = typeof CLOUD_TRANSCRIPT_LIMITS;

const VERSION = 1, SUFFIX = `.v${VERSION}.jsonl`;
const DIRECTORY = "cloud-conversations";
/** Room left where steps are missing, so what fills the place later keeps its order. */
const GAP_ROOM = 1_000_000;
const SLICE_MS = 20;
/** "Nothing new" is written at most this often. */
const READ_LINE_MS = 60_000;
const ID_LIMIT = 1_000;
/** Past this share of its limit a file written anew would be full again at once. */
const NEARLY_FULL = 0.95;
/** Attempts whose write order is remembered while nothing is queued for them. */
const LANES_REMEMBERED = 500;

export type CloudAttemptKey = { pipeline: string; stage: string; attempt: number; task: string; thread: string; turn: string };
/** What stands before a step: the step stored before it, steps that were not read, or nothing at all. */
type Edge = "joined" | "unread" | "start";
export type KeptStep = { p: number; step: CloudTranscriptStep; edge: Edge;
  /** The provider's continuation further back from here, sealed. */
  before?: string; bytes: number };
export type CloudCollected = { at: number; polls: number; end: "known" | "open"; steps: number; cut?: true;
  /** The oldest step a cut walk read again. What is kept before it is as it was before the walk. */
  from?: string };
export type KeptConversation = {
  /** Digest of the sign-in the steps were read under. */
  who: string;
  /** Oldest first. */
  steps: KeptStep[];
  /** When the provider last answered for the newest steps. */
  at: number;
  collected: CloudCollected | null;
};
type Held = KeptConversation & { index: Map<string, KeptStep>; identity: string; size: number;
  /** Bytes that form whole lines; what follows was cut off while it was written. */
  valid: number; live: number };

export type CloudPageToKeep = {
  who: string;
  /** From `begin`, taken before the provider was asked. */
  turn: number;
  /** The step this page ends at, or null when it holds the session's newest steps. */
  after: string | null;
  /** Oldest first, without a gap. */
  steps: readonly CloudTranscriptStep[];
  /** Sealed continuation further back; absent when there is none to use. */
  before?: string;
  /** The provider said that nothing stands before this page. */
  start: boolean;
  at: number;
};
/** `stale`: a newer reply is stored already. `detached`: the step it ends at is not. `full`: the attempt's limit. `off`: not written. */
export type CloudKeepOutcome = "stored" | "stale" | "detached" | "full" | "off";

type Shared = { cache: Map<string, Held>; lanes: Map<string, { tail: Promise<unknown>; waiting: number; newest: number }>; turn: number; total: number | null; complaints: Map<string, number>; ready: Set<string> };
const freshMemory = (): Shared => ({ cache: new Map(), lanes: new Map(), turn: 0, total: null, complaints: new Map(), ready: new Set() });

const isRow = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isEdge = (value: unknown): value is Edge => value === "joined" || value === "unread" || value === "start";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optionalText = (value: unknown) => value === undefined || typeof value === "string";
function isStep(value: unknown): value is CloudTranscriptStep {
  return isRow(value) && typeof value.id === "string" && value.id.length <= ID_LIMIT && (value.kind === "input" || value.kind === "step")
    && Array.isArray(value.lines) && value.lines.every(line => typeof line === "string") && (value.open === undefined || value.open === true);
}
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const stepLine = ({ p, step, edge, before }: Omit<KeptStep, "bytes">) => line({ p, step, edge, ...(before === undefined ? {} : { before }) });
const sameStep = (left: CloudTranscriptStep, right: CloudTranscriptStep) => left.kind === right.kind && left.open === right.open
  && left.lines.length === right.lines.length && left.lines.every((text, index) => text === right.lines[index]);
const charsOf = (step: CloudTranscriptStep) => step.lines.reduce((total, text) => total + text.length, 0);
const breathe = () => new Promise<void>(resolve => setImmediate(resolve));
class Damaged extends Error {}

/** No name in it says whose conversation it is. */
export const cloudConversationFile = (key: CloudAttemptKey) =>
  `${createHash("sha256").update(JSON.stringify([key.pipeline, key.stage, key.attempt, key.task, key.thread, key.turn])).digest("hex")}${SUFFIX}`;

/** Where a step stands among the kept ones; -1 when it is not one of them. */
function placeOf(kept: Held, step: KeptStep): number {
  let low = 0, high = kept.steps.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1, at = kept.steps[middle]!;
    if (at === step) return middle;
    if (at.p < step.p) low = middle + 1; else high = middle - 1;
  }
  return -1;
}

/** Reads one line into what is held. The last record of a step wins. */
function apply(held: Held, value: unknown, bytes: number): void {
  if (!isRow(value)) throw new Damaged();
  if ("step" in value) {
    const { p, step, edge, before } = value;
    if (typeof p !== "number" || !Number.isFinite(p) || !isStep(step) || !isEdge(edge) || !optionalText(before)) throw new Damaged();
    const known = held.index.get(step.id), next: KeptStep = { p, step, edge, ...(before === undefined ? {} : { before: before as string }), bytes };
    if (known) { if (known.p !== p) throw new Damaged(); held.live += bytes - known.bytes; Object.assign(known, next); if (before === undefined) delete known.before; return; }
    held.index.set(step.id, next); held.steps.push(next); held.live += bytes;
  } else if ("id" in value) {
    const known = typeof value.id === "string" ? held.index.get(value.id) : undefined;
    if (!known || !isEdge(value.edge) || !optionalText(value.before)) throw new Damaged();
    known.edge = value.edge;
    if (value.before !== undefined) known.before = value.before as string;
  } else if ("end" in value) {
    const { at, polls, end, steps, cut, from } = value;
    if (!isTime(at) || !isTime(polls) || !isTime(steps) || end !== "known" && end !== "open" || cut !== undefined && cut !== true || !optionalText(from)) throw new Damaged();
    held.collected = { at, polls, end, steps, ...(cut ? { cut } : {}), ...(from === undefined ? {} : { from: from as string }) }; held.at = Math.max(held.at, at);
  } else {
    if (!isTime(value.at)) throw new Damaged();
    held.at = Math.max(held.at, value.at);
  }
}

/**
 * Puts a page beside what is held and returns the lines that say so. A step that
 * is known keeps its place; new ones go beside their neighbours of the page. The
 * lines are in such an order that any beginning of them is true as well: a stretch
 * is joined to what follows it only by the last of them. Null when the places
 * between two steps are used up and the file has to be written anew.
 */
export function mergePage(held: Held, page: Pick<CloudPageToKeep, "after" | "steps" | "before" | "start">): string[] | null {
  const lines: string[] = [], steps = [...new Map(page.steps.map(step => [step.id, step])).values()];
  const end = page.after === null ? null : held.index.get(page.after)!;
  let crowded = false;
  const mark = (step: KeptStep, edge: Edge, before?: string) => {
    if (step.edge === edge && (before === undefined || step.before === before)) return;
    step.edge = edge;
    if (before !== undefined) step.before = before;
    lines.push(line({ id: step.step.id, edge, ...(before === undefined ? {} : { before }) }));
  };
  const add = (step: CloudTranscriptStep, p: number, edge: Edge, at: number, before?: string): KeptStep => {
    const kept: Omit<KeptStep, "bytes"> = { p, step, edge, ...(before === undefined ? {} : { before }) }, text = stepLine(kept), added = { ...kept, bytes: Buffer.byteLength(text) };
    if (at > 0 && held.steps[at - 1]!.p >= p || at < held.steps.length && held.steps[at]!.p <= p) crowded = true;
    held.steps.splice(at, 0, added); held.index.set(step.id, added); held.live += added.bytes;
    lines.push(text);
    return added;
  };
  /** What the page says of the place before its first step. */
  const boundary = (at: number): [Edge, string | undefined] => page.start ? [at > 0 ? "unread" : "start", undefined] : ["unread", page.before];
  let previous: KeptStep | null = null;
  for (let index = 0; index < steps.length;) {
    const known = held.index.get(steps[index]!.id);
    if (known) {
      const step = steps[index]!;
      // An ended command is never replaced by its running form: that reply is the older one.
      if (!sameStep(known.step, step) && !(step.open && !known.step.open)) {
        const text = stepLine({ ...known, step }), bytes = Buffer.byteLength(text);
        held.live += bytes - known.bytes; known.step = step; known.bytes = bytes; lines.push(text);
      }
      if (previous && previous.p < known.p) {
        // The provider lists nothing between the two, so nothing between them is missing.
        for (let at = placeOf(held, previous) + 1; at < held.steps.length && held.steps[at]!.p <= known.p; at++) mark(held.steps[at]!, "joined");
      } else if (!previous) {
        const [edge, before] = boundary(placeOf(held, known));
        if (known.edge === "unread" && edge === "start") mark(known, edge);
        // The provider's newest way back from here: an older one may no longer be accepted. A page that brings nothing else writes nothing.
        else if (before !== undefined && steps.some(item => !held.index.has(item.id))) mark(known, known.edge, before);
      }
      previous = known; index++;
      continue;
    }
    let upTo = index;
    while (upTo < steps.length && !held.index.has(steps[upTo]!.id)) upTo++;
    const run = steps.slice(index, upTo), next: KeptStep | null = upTo < steps.length ? held.index.get(steps[upTo]!.id)! : end;
    let at = next ? placeOf(held, next) : held.steps.length;
    const low = at > 0 ? held.steps[at - 1]!.p : null;
    // Half a run before a step that counts as joined would be a gap nobody marked.
    if (next && next.edge !== "unread") mark(next, "unread");
    const place = (nth: number) => next
      ? low === null || next.p - run.length > low ? next.p - run.length + nth : low + (next.p - low) * (nth + 1) / (run.length + 1)
      : low === null ? nth : low + (previous ? 1 : GAP_ROOM) + nth;
    for (const [nth, step] of run.entries()) {
      const [edge, before] = nth || previous ? ["joined" as const, undefined] : boundary(at);
      previous = add(step, place(nth), edge, at++, before);
    }
    if (next && upTo < steps.length) mark(next, "joined");
    index = upTo;
  }
  if (end) {
    const at = placeOf(held, end);
    if (steps.length) {
      if (previous && previous.p < end.p) for (let between = placeOf(held, previous) + 1; between <= at; between++) mark(held.steps[between]!, "joined");
    } else if (end.edge === "unread") {
      const [edge, before] = boundary(at);
      mark(end, edge, before);
    }
  }
  return crowded ? null : lines;
}

export type CloudTranscriptStorePorts = { directory: () => string; owns: () => boolean; now: () => number; limits: CloudTranscriptLimits; memory: Shared; log: (message: string) => void };

export function createCloudTranscriptStore(overrides: Partial<CloudTranscriptStorePorts> = {}) {
  const { directory, owns, now, limits, memory, log }: CloudTranscriptStorePorts = { directory: () => statePath(DIRECTORY), owns: viewerReleaseOwnsTraffic, now: () => Date.now(),
    limits: CLOUD_TRANSCRIPT_LIMITS, memory: freshMemory(), log: message => console.error(message), ...overrides };

  /** A broken disk is said once a minute, by its code: no path and no step goes to the log. */
  const complain = (what: string, error: unknown) => {
    const cause = `${what}: ${(error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Damaged ? "damaged file discarded" : "failed")}`, at = now();
    if (at - (memory.complaints.get(cause) ?? -Infinity) < 60_000) return;
    if (memory.complaints.size > 50) memory.complaints.clear();
    memory.complaints.set(cause, at);
    log(`[cloud conversations] ${cause}`);
  };

  /** One attempt's reads and writes of its file follow one another; other attempts do not wait. */
  function inTurn<T>(file: string, run: () => Promise<T>): Promise<T> {
    let lane = memory.lanes.get(file);
    if (!lane) {
      if (memory.lanes.size >= LANES_REMEMBERED) for (const [name, idle] of memory.lanes) if (!idle.waiting) { memory.lanes.delete(name); break; }
      memory.lanes.set(file, lane = { tail: Promise.resolve(), waiting: 0, newest: 0 });
    }
    const own = lane;
    own.waiting++;
    const result = own.tail.then(run).finally(() => { own.waiting--; });
    own.tail = result.catch(() => undefined);
    return result;
  }

  const identityOf = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  function remember(file: string, held: Held): void {
    memory.cache.delete(file);
    memory.cache.set(file, held);
    let total = 0;
    for (const item of memory.cache.values()) total += item.live;
    for (const [name, item] of memory.cache) {
      if (total <= limits.memoryBytes || name === file) break;
      memory.cache.delete(name); total -= item.live;
    }
  }

  async function parse(bytes: Buffer): Promise<Held> {
    const held: Held = { who: "", steps: [], index: new Map(), at: 0, collected: null, identity: "", size: bytes.length, valid: bytes.lastIndexOf(10) + 1, live: 0 };
    for (let from = 0; from < held.valid;) {
      from = performanceSpans.sync("cloud-transcript.load", () => {
        const since = performance.now();
        let at = from;
        while (at < held.valid && performance.now() - since < SLICE_MS) {
          const to = bytes.indexOf(10, at);
          let value: unknown;
          try { value = JSON.parse(bytes.toString("utf8", at, to)); } catch { throw new Damaged(); }
          if (at === 0) {
            if (!isRow(value) || value.v !== VERSION || typeof value.who !== "string" || !/^[a-f0-9]{64}$/.test(value.who)) throw new Damaged();
            held.who = value.who;
          } else apply(held, value, to + 1 - at);
          at = to + 1;
        }
        return at;
      });
      if (from < held.valid) await breathe();
    }
    if (!held.who) throw new Damaged();
    held.steps.sort((left, right) => left.p - right.p);
    if (held.steps.some((step, index) => index > 0 && held.steps[index - 1]!.p === step.p)) throw new Damaged();
    return held;
  }

  /** The attempt as its file has it now, or null when there is none to use. */
  async function open(file: string): Promise<Held | null> {
    let stat: fs.Stats;
    try { stat = await fs.promises.lstat(file); }
    catch (error) {
      memory.cache.delete(file);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") complain("could not be read", error);
      return null;
    }
    const cached = memory.cache.get(file);
    if (cached?.identity === identityOf(stat)) { memory.cache.delete(file); memory.cache.set(file, cached); return cached; }
    memory.cache.delete(file);
    try {
      if (!stat.isFile() || stat.size > limits.attemptBytes * 2) throw new Damaged();
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        const held = await parse(await handle.readFile());
        held.identity = identityOf(opened);
        remember(file, held);
        return held;
      } finally { await handle.close(); }
    } catch (error) {
      complain("could not be read", error);
      // Its own steps are lost and read again; no other attempt is touched.
      if (error instanceof Damaged && owns()) await fs.promises.rm(file, { force: true, recursive: false }).catch(() => undefined);
      return null;
    }
  }

  async function prepare(folder: string): Promise<void> {
    if (memory.ready.has(folder) && fs.existsSync(folder)) return;
    await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    const stat = await fs.promises.lstat(folder);
    if (!stat.isDirectory()) throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) await fs.promises.chmod(folder, 0o700);
    memory.ready.add(folder);
  }

  /** The directory's total is measured once and then counted; past the limit the oldest files go at once. */
  function count(folder: string, added: number): void {
    const measured = memory.total !== null;
    if (measured && (memory.total! += added) <= limits.totalBytes) return;
    performanceSpans.sync("cloud-transcript.retain", () => {
      // Down to a little below the limit, so the next write does not have to do it again.
      const { bytes, removedBytes } = retainStructuredHostEvents(folder, { mode: "on", now: now(), held: () => false, maxAgeMs: limits.maxAgeMs, budgetBytes: limits.totalBytes * (measured ? 0.9 : 1), protectedMs: 0 });
      memory.total = bytes - removedBytes;
    });
  }

  /** The whole attempt in its shortest form, put in place at once. */
  async function rewrite(file: string, held: Held): Promise<void> {
    const temporary = `${file.slice(0, -SUFFIX.length)}.${randomUUID()}.rewrite.jsonl`;
    const handle = await fs.promises.open(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      let chunk = line({ v: VERSION, who: held.who }), since = performance.now();
      held.live = 0;
      for (const step of held.steps) {
        const text = stepLine(step);
        step.bytes = Buffer.byteLength(text); held.live += step.bytes; chunk += text;
        if (chunk.length > 1024 * 1024) { await handle.appendFile(chunk); chunk = ""; }
        if (performance.now() - since > SLICE_MS) { await breathe(); since = performance.now(); }
      }
      await handle.appendFile(`${chunk}${line({ at: held.at })}${held.collected ? line(held.collected) : ""}`);
      const stat = await handle.stat();
      await fs.promises.rename(temporary, file);
      Object.assign(held, { identity: identityOf(stat), size: stat.size, valid: stat.size });
    } catch (error) { await fs.promises.rm(temporary, { force: true }).catch(() => undefined); throw error; }
    finally { await handle.close(); }
  }

  /** `fresh` holds nothing on disk yet. A write that failed leaves the file as it was. */
  async function append(file: string, held: Held, text: string): Promise<void> {
    const fresh = held.identity === "", { O_WRONLY, O_APPEND, O_NOFOLLOW, O_CREAT, O_EXCL } = fs.constants;
    const handle = await fs.promises.open(file, O_WRONLY | O_APPEND | O_NOFOLLOW | (fresh ? O_CREAT | O_EXCL : 0), 0o600);
    try {
      const found = await handle.stat();
      if (!fresh && identityOf(found) !== held.identity) throw Object.assign(new Error("moved"), { code: "ESTALE" });
      if (process.platform !== "win32" && (found.mode & 0o777) !== 0o600) await handle.chmod(0o600);
      if (held.valid < held.size) await handle.truncate(held.valid);
      try { await handle.appendFile(text); }
      catch (error) { await handle.truncate(held.valid).catch(() => undefined); throw error; }
      const stat = await handle.stat();
      Object.assign(held, { identity: identityOf(stat), size: stat.size, valid: stat.size });
    } finally { await handle.close(); }
  }

  /** Runs a write and forgets what is in memory when it fails, so the file alone says what is kept. */
  async function writing(file: string, run: () => Promise<CloudKeepOutcome>): Promise<CloudKeepOutcome> {
    try {
      if (!owns()) return "off";
      const folder = path.dirname(file);
      await prepare(folder);
      return await performanceSpans.wait("cloud-transcript.append", run);
    } catch (error) {
      memory.cache.delete(file);
      memory.ready.delete(path.dirname(file));
      complain("could not be written", error);
      return "off";
    }
  }

  /** The oldest steps go until the rest fits, back to one the provider can continue from. */
  function trim(held: Held): void {
    const goal = limits.attemptBytes * limits.trimTo;
    let from = 0, live = held.live;
    while (from < held.steps.length - 1 && live > goal) live -= held.steps[from++]!.bytes;
    const resumable = held.steps.findIndex((step, index) => index >= from && index < from + 1_000 && step.before !== undefined);
    if (resumable > 0) from = resumable;
    for (const step of held.steps.splice(0, from)) held.index.delete(step.step.id);
    if (from && held.steps[0]) held.steps[0].edge = "unread";
  }

  const at = (key: CloudAttemptKey) => path.join(directory(), cloudConversationFile(key));
  const empty = (who: string): Held => ({ who, steps: [], index: new Map(), at: 0, collected: null, identity: "", size: 0, valid: 0, live: 0 });

  return {
    /** What is kept of an attempt; null when nothing is, or nothing that can be read. */
    async load(key: CloudAttemptKey): Promise<KeptConversation | null> {
      try { const file = at(key); return await inTurn(file, () => open(file)); }
      catch (error) { complain("could not be read", error); return null; }
    },
    /** A number for a read that is about to be sent, so replies are known by the order they were asked in. */
    begin: () => ++memory.turn,
    async keep(key: CloudAttemptKey, page: CloudPageToKeep): Promise<CloudKeepOutcome> {
      let file: string;
      try { file = at(key); } catch (error) { complain("could not be written", error); return "off"; }
      return inTurn(file, () => writing(file, async () => {
        if (!/^[a-f0-9]{64}$/.test(page.who) || page.steps.some(step => !isStep(step))) return "off";
        const stored = await open(file), lane = memory.lanes.get(file)!;
        if (stored && stored.who !== page.who) return "off";
        if (page.after === null ? page.turn < lane.newest : !stored?.index.has(page.after)) return page.after === null ? "stale" : "detached";
        if (!stored && !page.steps.length) return "stored";
        const held = stored ?? empty(page.who);
        if (page.after !== null) {
          const added = page.steps.reduce((total, step) => held.index.has(step.id) ? total : total + charsOf(step) + 200, 0);
          if (held.live + added > limits.attemptBytes * NEARLY_FULL) return "full";
        }
        const previous = held.at, before = held.size;
        const lines = mergePage(held, page);
        if (page.after === null) {
          held.at = Math.max(held.at, page.at);
          if (lines?.length || held.at - previous >= READ_LINE_MS) lines?.push(line({ at: held.at }));
          else held.at = previous;
        }
        if (lines?.length === 0) { lane.newest = Math.max(lane.newest, page.after === null ? page.turn : 0); return "stored"; }
        const text = lines && `${stored ? "" : line({ v: VERSION, who: held.who })}${lines.join("")}`;
        if (text === null || held.valid + Buffer.byteLength(text) > limits.attemptBytes) {
          if (held.live > limits.attemptBytes * NEARLY_FULL) {
            if (page.after !== null) { memory.cache.delete(file); return "full"; }
            trim(held);
          }
          if (text === null) held.steps.reduce((p, step, index) => step.p = index ? p + (step.edge === "unread" ? GAP_ROOM : 1) : 0, 0);
          await rewrite(file, held);
        } else await append(file, held, text);
        if (page.after === null) lane.newest = page.turn;
        remember(file, held);
        count(path.dirname(file), held.size - before);
        return "stored";
      }));
    },
    /** The attempt was read back to its start, or as far as its limit lets it. */
    async collected(key: CloudAttemptKey, mark: Omit<CloudCollected, "steps">): Promise<boolean> {
      const file = at(key);
      return await inTurn(file, () => writing(file, async () => {
        const held = await open(file);
        if (!held) return "detached";
        const collected = { ...mark, steps: held.steps.length };
        await append(file, held, line(collected));
        Object.assign(held, { collected, at: Math.max(held.at, collected.at) });
        remember(file, held);
        return "stored";
      })) === "stored";
    },
    /** The last mark, from the file's end alone where that is enough: most attempts are asked about once and never opened. */
    async mark(key: CloudAttemptKey): Promise<CloudCollected | null> {
      try {
        const file = at(key), handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const { size } = await handle.stat(), tail = Buffer.alloc(Math.min(size, 512));
          await handle.read(tail, 0, tail.length, size - tail.length);
          const last = tail.toString("utf8").trimEnd().split("\n").at(-1)!;
          if (tail.at(-1) === 10 && last.startsWith('{"at":') && last.includes('"end":')) { const held = empty(""); apply(held, JSON.parse(last), 0); return held.collected; }
        } finally { await handle.close(); }
      } catch { return null; }
      return (await this.load(key))?.collected ?? null;
    },
    /** The provider named this attempt's sender: nothing read under another sign-in stays, and none is let in later. */
    async claim(key: CloudAttemptKey, who: string): Promise<void> {
      const file = at(key);
      await inTurn(file, () => writing(file, async () => {
        const held = await open(file);
        if (held?.who === who) return "stored";
        memory.cache.delete(file);
        await rewrite(file, { ...empty(who), at: now() });
        return "stored";
      }));
    },
  };
}
export type CloudTranscriptStore = ReturnType<typeof createCloudTranscriptStore>;

/** A stretch without a gap, at most `limit` steps and half of what a window holds, ending before `end` (or at the newest step) and beginning no further back than `floor`. Oldest first. */
export function keptStretch(kept: KeptConversation, end: string | null, limit: number, floor: KeptStep | null = null): KeptStep[] {
  const held = kept as Held, last = end === null ? null : held.index.get(end), from = last === null ? held.steps.length : last ? placeOf(held, last) : 0;
  const found: KeptStep[] = [];
  let chars = 0;
  for (let at = from - 1; at >= 0 && found.length < limit; at--) {
    const step = held.steps[at]!;
    chars += charsOf(step.step);
    if (found.length && chars > TRANSCRIPT_PAGE_CHARS) break;
    found.push(step);
    if (step.edge !== "joined" || step === floor) break;
  }
  return found.reverse();
}
export const keptStep = (kept: KeptConversation, id: string): KeptStep | null => (kept as Held).index.get(id) ?? null;

/** The route and the pipeline controller are separate bundles of one process; what they know of the files is one. */
const shared = globalThis as typeof globalThis & { __llvCloudTranscriptFiles?: Shared };
export const cloudTranscriptStore = createCloudTranscriptStore({ memory: shared.__llvCloudTranscriptFiles ??= freshMemory() });

/** The maintenance pass's entry: age first, then the oldest files while the directory is over its total. */
export function runCloudTranscriptRetention(directory: string, mode: "on" | "dry-run", deadline: number, at = Date.now(), limits: Pick<CloudTranscriptLimits, "maxAgeMs" | "totalBytes"> = CLOUD_TRANSCRIPT_LIMITS): EventJournalRetentionReport {
  const report = retainStructuredHostEvents(directory, { mode, now: at, deadline, held: () => false, maxAgeMs: limits.maxAgeMs, budgetBytes: limits.totalBytes, protectedMs: 0 });
  if (report.removed || report.wouldRemove || report.errors)
    console.error(`[cloud conversations] ${mode}: removed ${report.removed} (${report.removedBytes} bytes), would remove ${report.wouldRemove}, errors ${report.errors}; ${report.files} files, ${report.bytes} bytes`);
  return report;
}
