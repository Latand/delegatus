import { isDeepStrictEqual } from "node:util";
import type { RuntimeEventStore } from "./eventStore";
import { RuntimeReplayGapError, type HostState, type RuntimeEvent } from "./engineHost";

/**
 * How many of its newest events an engine host keeps in memory. Every event
 * is in the host's ledger before it enters this window, so an older one is
 * read back from the ledger when a reader asks for it.
 *
 * The window used to be the whole history: each host the Viewer held kept
 * every delta, item, tool output and message it had produced since it started
 * or was adopted, and an orchestrator never idles long enough to be retired,
 * so the arrays grew with the ledgers for as long as the process lived.
 *
 * 2048 covers what the in-memory readers ask for:
 * - the delivery controller attaches at the runtime host's acknowledged
 *   producer cursor, which trails the newest event by the few events still on
 *   their way to the journal; a cursor further back is served from the ledger;
 * - the native queue proof reads the newest 128 events;
 * - the realtime voice context keeps the last 8 KiB of the latest assistant
 *   message, and Codex streams that message in deltas of a few characters.
 */
export const HOST_EVENT_WINDOW = 2048;
/** Serialized UTF-8 bytes retained by one host, separate from the ledger. */
export const HOST_EVENT_WINDOW_BYTES = 6 * 1024 * 1024;
export const HOST_EVENT_PREVIEW_BYTES = 4096;

// Keep the latest observed sequence even when byte eviction removes every
// payload. Weak keys give the watermark the same lifetime as its window.
const windowWatermarks = new WeakMap<readonly RuntimeEvent[], number>();

/** Count-only arrays keep their existing append contract. Hosts use HostEventWindow. */
export function trimHostEventWindow(events: RuntimeEvent[]): void {
  if (events.length > HOST_EVENT_WINDOW * 1.25) events.splice(0, events.length - HOST_EVENT_WINDOW);
}

export function hostEventWindowByteLimit(value = process.env.LLV_HOST_EVENT_WINDOW_BYTES): number {
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : HOST_EVENT_WINDOW_BYTES;
}

const payloadFields = new Set(["aggregatedOutput", "output", "stdout", "stderr", "content", "contentItems", "diff", "patch", "text", "input", "arguments", "rawInput", "rawOutput", "changes", "result"]);
const toolTypes = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "imageView", "imageGeneration", "tool_call", "tool_call_update", "tool_use", "tool_result"]);

/** Copy only changed payload paths. User echoes, prose, identities, outcomes,
 * callback receipts and voice/delivery evidence stay exact. In particular a
 * tool result's JSON text is an opaque display preview; protocol readers run
 * on the original before append, or on the full ledger during restoration. */
function previewItem(value: unknown, payload = false): { value: unknown; trimmed: boolean } {
  if (typeof value === "string") {
    if (!payload || value.length <= HOST_EVENT_PREVIEW_BYTES / 3) return { value, trimmed: false };
    const bytes = Buffer.byteLength(value);
    if (bytes <= HOST_EVENT_PREVIEW_BYTES) return { value, trimmed: false };
    // Decode a new buffer so a substring cannot retain the original backing store.
    const buffer = Buffer.from(value.slice(0, HOST_EVENT_PREVIEW_BYTES));
    let end = HOST_EVENT_PREVIEW_BYTES;
    while ((buffer[end]! & 0xc0) === 0x80) end--;
    return { value: buffer.subarray(0, end).toString("utf8")
      + `\n[truncated; original UTF-8 bytes: ${bytes}; full text in transcript]`, trimmed: true };
  }
  if (!value || typeof value !== "object") return { value, trimmed: false };
  if (Array.isArray(value)) {
    const children = value.map(child => previewItem(child, payload));
    const trimmed = children.some(child => child.trimmed);
    return { value: trimmed ? children.map(child => child.value) : value, trimmed };
  }
  const row = value as Record<string, unknown>;
  // Codex userMessage content is used as exact delivery proof.
  if (row.type === "userMessage" || row.type === "agentMessage") return { value, trimmed: false };
  const type = row.sessionUpdate ?? row.type;
  const tool = typeof type === "string" && toolTypes.has(type);
  let copy: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(row)) {
    const next = previewItem(child, payload || tool && payloadFields.has(key));
    if (next.trimmed) { copy ??= { ...row }; copy[key] = next.value; }
  }
  return { value: copy ?? value, trimmed: !!copy };
}

/** One owner per host. Sizes are computed at insertion, never on diagnostic
 * reads or eviction. The array is a contiguous suffix, including when one
 * unpreviewable event exceeds the entire budget (then the suffix is empty).
 * Restored Codex history is handed here only AFTER exact reconciliation. */
export class HostEventWindow {
  readonly events: RuntimeEvent[] = [];
  private readonly sizes: { bytes: number; trimmed: boolean }[] = [];
  private bytes = 0;
  private trimmed = 0;
  readonly byteLimit: number;

  constructor(byteLimit = hostEventWindowByteLimit()) {
    if (!Number.isSafeInteger(byteLimit) || byteLimit <= 0) throw new Error("host event byte limit must be a positive safe integer");
    this.byteLimit = byteLimit;
    windowWatermarks.set(this.events, 0);
  }

  append(event: RuntimeEvent): void {
    windowWatermarks.set(this.events, Math.max(windowWatermarks.get(this.events) ?? 0, event.seq));
    const preview = event.kind === "item" ? previewItem(event.item) : { value: null, trimmed: false };
    const retained = preview.trimmed && event.kind === "item" ? { ...event, item: preview.value } : event;
    this.appendRetained(retained, { bytes: Buffer.byteLength(JSON.stringify(retained)), trimmed: preview.trimmed });
  }

  private appendRetained(event: RuntimeEvent, size: { bytes: number; trimmed: boolean }): void {
    this.events.push(event);
    this.sizes.push(size);
    this.bytes += size.bytes;
    this.trimmed += Number(size.trimmed);
    let remove = 0;
    while (this.events.length - remove > HOST_EVENT_WINDOW || this.bytes > this.byteLimit) {
      const oldest = this.sizes[remove++]!;
      this.bytes -= oldest.bytes;
      this.trimmed -= Number(oldest.trimmed);
    }
    if (remove) { this.events.splice(0, remove); this.sizes.splice(0, remove); }
  }

  restore(events: readonly RuntimeEvent[]): void {
    // Copy first: callers may be relinquishing this very array after adoption.
    const newest = events.slice(-HOST_EVENT_WINDOW);
    this.events.length = 0;
    this.sizes.length = 0;
    this.bytes = 0;
    this.trimmed = 0;
    windowWatermarks.set(this.events, 0);
    for (const event of newest) this.append(event);
  }

  /** Restore into a private candidate. A failed prefix leaves live payloads
   * and the released watermark untouched, so a later attach can retry. */
  async refill(store: RuntimeEventStore, threadId: string, project: (event: RuntimeEvent) => RuntimeEvent = event => event): Promise<void> {
    const required = windowWatermarks.get(this.events) ?? 0;
    const candidate = new HostEventWindow(this.byteLimit);
    const retain = (event: RuntimeEvent) => {
      // The scan still validates every row. Overlapping live sequences join
      // the candidate below using their original sizes, so a larger durable
      // projection cannot evict historical rows before that merge.
      if (event.seq > required && event.seq <= (windowWatermarks.get(this.events) ?? 0)) return;
      candidate.append(project(event));
    };
    let lastSeq: number;
    if (store.scan) lastSeq = await store.scan(threadId, retain);
    else {
      const stored = store.load(threadId);
      for (const event of stored) retain(event);
      lastSeq = stored.at(-1)?.seq ?? 0;
    }
    if (lastSeq < required) throw new RuntimeReplayGapError(0, required);
    const current = windowWatermarks.get(this.events) ?? 0;
    // An evicted live prefix cannot be resurrected from the older candidate,
    // including when its durable projection fitted in the snapshot window.
    const evictedLivePrefix = current > required && (this.events[0]?.seq ?? current + 1) > required + 1;
    if (evictedLivePrefix) candidate.release();
    // Appends can land before the descriptor snapshot is taken. Keep their
    // original live payloads in preference to the ledger projection.
    const retainedBySeq = new Map<number, { event: RuntimeEvent; size: { bytes: number; trimmed: boolean } }>();
    for (let index = 0; index < candidate.events.length; index++) {
      retainedBySeq.set(candidate.events[index]!.seq, { event: candidate.events[index]!, size: candidate.sizes[index]! });
    }
    for (let index = 0; index < this.events.length; index++) {
      const event = this.events[index]!;
      // A durable projection can be larger than its live original and may
      // therefore be evicted from the candidate while the live copy still
      // fits. Every retained live sequence participates in the ordered merge.
      retainedBySeq.set(event.seq, { event, size: this.sizes[index]! });
    }
    const merged = new HostEventWindow(this.byteLimit);
    for (const { event, size } of [...retainedBySeq.values()].sort((left, right) => left.event.seq - right.event.seq)) {
      merged.appendRetained(event, size);
    }
    this.events.splice(0, this.events.length, ...merged.events);
    this.sizes.splice(0, this.sizes.length, ...merged.sizes);
    this.bytes = merged.bytes;
    this.trimmed = merged.trimmed;
    windowWatermarks.set(this.events, Math.max(current, lastSeq));
  }

  release(): void {
    releaseHostEventWindow(this.events);
    this.sizes.length = 0;
    this.bytes = 0;
    this.trimmed = 0;
  }

  heapAttribution() {
    return { windowBytes: this.bytes, windowByteLimit: this.byteLimit, trimmedEvents: this.trimmed };
  }
}

/**
 * The refill a send waits for before it writes anything. It keeps the next
 * turn's events behind their history when it succeeds, and it never decides
 * the send: the refill reads only the event journal, which no delivery reads.
 * A failed or expired refill leaves the window released, live appends keep
 * landing in it, and the next attach or send retries the merge.
 *
 * A send used to throw the refill's error before its first byte. The delivery
 * queue reads a thrown send as "handed over and unanswered", so a seat whose
 * long journal outran the read deadline got sends that were never written and
 * were settled as unverified, with a resend that looked unsafe (16.12).
 *
 * Call it only while a refill is pending: a send with nothing to refill must
 * reach its first write without yielding, as it always did.
 */
export async function refillBeforeSend(refill: Promise<void>, engine: string): Promise<void> {
  try { await refill; } catch (error) {
    console.warn(`[${engine} host] event window refill failed before a send; delivering without it: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// A released payload array still remembers the sequence its ledger owes.

export function releaseHostEventWindow(events: RuntimeEvent[]): void {
  windowWatermarks.set(events, Math.max(events.at(-1)?.seq ?? 0, windowWatermarks.get(events) ?? 0));
  events.length = 0;
}

/** A shortened or missing ledger cannot replace a released window. Leave
 * it released so a later reader can retry after the ledger is available. */
export function assertReleasedHostEventLedger(window: readonly RuntimeEvent[], ledger: readonly RuntimeEvent[]): void {
  const tail = windowWatermarks.get(window) ?? 0;
  if ((ledger.at(-1)?.seq ?? 0) < tail) throw new RuntimeReplayGapError(0, tail);
}

/**
 * Every event after `afterSeq`: the in-memory window, preceded by the ledger's
 * events older than it when the window begins later. The ledger is read only
 * then. A request older than both is a replay gap, as it always was.
 */
export function runtimeEventsAfter(
  window: readonly RuntimeEvent[],
  afterSeq: number,
  ledger: () => readonly RuntimeEvent[],
): RuntimeEvent[] {
  const newer = window.filter(event => event.seq > afterSeq);
  const first = window[0]?.seq;
  if (first === undefined) {
    const available = ledger().filter(event => event.seq > afterSeq);
    if (available[0] && available[0].seq > afterSeq + 1) throw new RuntimeReplayGapError(afterSeq, available[0].seq);
    const watermark = windowWatermarks.get(window) ?? 0;
    const lastAvailable = available.at(-1)?.seq ?? afterSeq;
    if (lastAvailable < watermark) {
      throw new RuntimeReplayGapError(afterSeq, lastAvailable + 1);
    }
    return available;
  }
  if (afterSeq + 1 >= first) return newer;
  const older = ledger().filter(event => event.seq > afterSeq && event.seq < first);
  const available = older[0]?.seq ?? first;
  if (afterSeq + 1 < available) throw new RuntimeReplayGapError(afterSeq, available);
  if (older.at(-1)!.seq !== first - 1) throw new RuntimeReplayGapError(afterSeq, first);
  return [...older, ...newer];
}

export interface RuntimeEventSubscriber {
  afterSeq: number;
  queue: RuntimeEvent[];
  wake: (() => void) | null;
  closed: boolean;
}

export function hostFinished(state: HostState): boolean {
  return state.pid === null && (state.status === "dead" || state.status === "unhosted");
}

type StateListener = (state: HostState) => void;
type DeferredState = { state: HostState; listeners: Set<StateListener>; recipients: StateListener[] };

/** A batch can absorb arbitrarily many cursor updates. Pause the input pipe
 * after a material burst or a slow predecessor, leaving the current chunk
 * and already admitted work free to finish. */
export class HostEventSync {
  private latest?: Promise<void>;
  private failed = false;
  private terminal = false;
  private ended = false;
  private durableCursor = 0;
  private readonly batches = new Map<Promise<void>, { first: number; last: number; changes: DeferredState[] }>();
  private paused = false;

  constructor(private readonly pending: (seq?: number) => Promise<void> | undefined,
    private readonly fail: (error: Error) => void,
    private readonly pauseInput?: (paused: boolean) => void) {}

  private pause(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    this.pauseInput?.(paused);
  }

  appended(seq: number): void {
    const sync = this.pending();
    if (sync && !this.failed) this.track(sync, seq);
  }

  private track(sync: Promise<void>, seq: number): DeferredState[] {
    const existing = this.batches.get(sync);
    if (existing) { existing.last = Math.max(existing.last, seq); return existing.changes; }
    const predecessor = this.latest;
    this.latest = sync;
    if (predecessor) {
      const timer = setTimeout(() => this.pause(true), 100);
      const submitted = () => clearTimeout(timer);
      void predecessor.then(submitted, submitted);
    }
    const changes: DeferredState[] = [];
    const batch = { first: seq, last: seq, changes };
    this.batches.set(sync, batch);
    void sync.then(() => {
      this.batches.delete(sync);
      if (this.failed) return;
      this.durableCursor = batch.last;
      if (this.latest === sync) {
        this.latest = undefined;
        this.pause(false);
      }
      for (const { state, recipients, listeners } of changes) {
        for (const listener of recipients) if (listeners.has(listener)) listener(state);
      }
    }, error => {
      this.batches.delete(sync);
      if (!this.failed) {
        this.failed = true;
        this.latest = sync;
        this.fail(new Error("runtime event ledger failed: " + (error instanceof Error ? error.message : String(error)), { cause: error }));
        this.pause(false);
      }
      const last = changes.at(-1);
      if (last) this.publishReap(last.listeners, last.state);
    });
    return changes;
  }

  get waiting(): boolean { return !!this.latest && !this.terminal; }
  get streamEnded(): boolean { return this.ended; }
  get inputPaused(): boolean { return this.paused; }

  // A fault can end the stream while the child still owns its PID. Readers
  // arriving after this point only need replay, even before the reap.
  closeStream(subscribers: Set<RuntimeEventSubscriber>): void {
    this.ended = true;
    for (const subscriber of subscribers) {
      subscriber.closed = true;
      subscriber.wake?.();
    }
    subscribers.clear();
  }

  through(seq?: number): Promise<void> | undefined {
    if (this.failed || seq === undefined && this.latest) return this.latest;
    // The store can retire its descriptor before this host's rejection
    // handler runs. A reader woken in that interval still owes this batch.
    if (seq !== undefined) for (const [sync, batch] of this.batches) {
      if (seq >= batch.first && seq <= batch.last) return sync;
    }
    return this.pending(seq);
  }

  async acknowledge<T>(value: T): Promise<T> {
    const sync = this.through();
    if (sync) await sync;
    return value;
  }

  publishState(listeners: Set<StateListener>, state: HostState, initial?: StateListener): void {
    if (this.failed) {
      // The one-time reap may predate a staged launch's recovery listener.
      // Replay only to that subscriber, at the last durable cursor.
      if (initial && this.terminal && hostFinished(state)) initial({ ...state, eventCursor: this.durableCursor });
      else this.publishReap(listeners, state);
      return;
    }
    if (!listeners.size && state.status !== "dead" && state.status !== "unhosted") return;
    const sync = this.through(state.eventCursor);
    if (!sync) {
      this.durableCursor = state.eventCursor;
      if (initial) initial(state);
      else for (const listener of listeners) listener(state);
      return;
    }
    const changes = this.track(sync, state.eventCursor);
    const last = changes.at(-1);
    if (!initial && last && last.recipients.length === listeners.size && last.recipients.every(listener => listeners.has(listener))
      && isDeepStrictEqual({ ...last.state, eventCursor: state.eventCursor }, state)) {
      last.state = state;
      return;
    }
    changes.push({ state, listeners, recipients: initial ? [initial] : [...listeners] });
    if (changes.length >= 64) this.pause(true);
  }

  // Reaping is independent evidence. The registry still fences the terminal
  // checkpoint by owner and epoch. Never advance it over a failed event.
  private publishReap(listeners: Set<StateListener>, state: HostState): void {
    if (this.terminal || !hostFinished(state)) return;
    this.terminal = true;
    for (const listener of listeners) listener({ ...state, eventCursor: this.durableCursor });
  }
}

/** What `attach` reads from its host. */
export interface RuntimeEventSource {
  sync?: HostEventSync;
  window(): readonly RuntimeEvent[];
  ledger(): readonly RuntimeEvent[];
  readonly subscribers: Set<RuntimeEventSubscriber>;
}

type Seat = { subscriber: RuntimeEventSubscriber; subscribers: Set<RuntimeEventSubscriber> };
function leaveSeat({ subscriber, subscribers }: Seat): void {
  subscriber.closed = true;
  subscribers.delete(subscriber);
  subscriber.wake?.();
}
/* A stream its reader dropped without returning it gives its seat back once
   it is collected. */
const abandonedStreams = new FinalizationRegistry<Seat>(leaveSeat);

/**
 * A host's event stream after `afterSeq`, subscribed at once so it misses
 * nothing the host emits before its first read. Returning the stream leaves
 * the host at once, also before the first read: an async generator returned
 * before it starts never runs its `finally`, and such a stream stayed
 * subscribed for the host's life, collecting every later event. A stream
 * dropped unread gives its seat back when it is collected.
 */
export function attachRuntimeEvents(afterSeq: number, source: RuntimeEventSource, refill?: () => Promise<void> | undefined): AsyncIterable<RuntimeEvent> {
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("afterSeq must be a non-negative integer");
  const subscriber: RuntimeEventSubscriber = {
    afterSeq,
    queue: [],
    wake: null,
    // A publisher can be awaiting the journal cursor when the host closes.
    // Replay the durable tail, then finish without waiting for another wake.
    closed: source.sync?.streamEnded ?? false,
  };
  if (!subscriber.closed) source.subscribers.add(subscriber);
  const seat: Seat = { subscriber, subscribers: source.subscribers };
  let cancelled = false;
  let cancelRead!: () => void;
  const cancellation = new Promise<void>(resolve => { cancelRead = resolve; });
  let ready: Promise<void> | undefined;
  try {
    const refillResult = refill?.();
    if (refillResult) {
      ready = refillResult.catch(error => {
        leaveSeat(seat);
        throw error;
      });
      // An unread stream still owns its restoration failure; next() reports it.
      void ready.catch(() => {});
    } else initializeQueue();
  } catch (error) {
    leaveSeat(seat);
    throw error;
  }

  function initializeQueue(): void {
    const replay = runtimeEventsAfter(source.window(), afterSeq, () => source.ledger());
    // The seat was active during refill. Prefer those full live payloads over
    // durable previews, while deduplicating events already present in replay.
    const events = new Map(replay.map(event => [event.seq, event]));
    for (const event of subscriber.queue) if (event.seq > afterSeq) events.set(event.seq, event);
    subscriber.queue = [...events.values()].sort((left, right) => left.seq - right.seq);
    subscriber.wake?.();
  }

  async function* read(): AsyncGenerator<RuntimeEvent> {
    try {
      if (ready) {
        const outcome = await Promise.race([ready.then(() => "ready" as const), cancellation.then(() => "cancelled" as const)]);
        if (outcome === "cancelled" || cancelled) return;
        initializeQueue();
      }
      while (true) {
        const event = subscriber.queue.shift();
        if (event) {
          if (event.seq > subscriber.afterSeq) {
            const sync = source.sync?.through(event.seq);
            if (sync) {
              // Cancellation releases this read even when the kernel stalls.
              // Use a fresh cancellation promise per wait to avoid retaining
              // every completed race for the life of a stream.
              const cancelSync = new Promise<void>(resolve => { cancelRead = resolve; });
              await Promise.race([sync, cancelSync]);
              if (cancelled) return;
            }
            subscriber.afterSeq = event.seq;
            yield event;
          }
          continue;
        }
        if (subscriber.closed) break;
        await new Promise<void>((resolve) => { subscriber.wake = resolve; });
        subscriber.wake = null;
      }
    } finally {
      leaveSeat(seat);
    }
  }
  const stream: AsyncIterable<RuntimeEvent> = {
    [Symbol.asyncIterator]() {
      const generator = read();
      return {
        /* Keeps the stream, and with it the seat, while the reader holds this. */
        stream,
        next: () => generator.next(),
        return: (value?: unknown) => {
          cancelled = true;
          cancelRead();
          leaveSeat(seat);
          return generator.return(value as never);
        },
        throw: (error?: unknown) => generator.throw(error),
        [Symbol.asyncIterator]() { return this; },
      } as AsyncIterableIterator<RuntimeEvent> & { stream: AsyncIterable<RuntimeEvent> };
    },
  };
  abandonedStreams.register(stream, seat);
  return stream;
}

/**
 * Bound a map kept in insertion order: once it holds more than `limit`
 * entries, drop the oldest ones `evictable` allows. Entries it refuses (work
 * still open) are kept whatever their age.
 */
export function boundMap<K, V>(map: Map<K, V>, limit: number, evictable: (value: V) => boolean = () => true): void {
  if (map.size <= limit) return;
  let excess = map.size - limit;
  for (const [key, value] of map) {
    if (excess <= 0) break;
    if (!evictable(value)) continue;
    map.delete(key);
    excess -= 1;
  }
}
