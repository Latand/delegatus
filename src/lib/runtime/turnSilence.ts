import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { statePath } from "@/lib/configDir";
import { verifiedBackgroundWork } from "@/lib/pipelines/backgroundTasks";
import { systemBootEpoch } from "@/lib/processIdentity";
import { writeJsonDurably } from "@/lib/state/durableJson";
import type { HostState, RuntimeEvent } from "./engineHost";

export const TURN_SILENCE_MS = 15 * 60_000;
export const TURN_SILENCE_REASON = "turn-silence-timeout";
export const CODEX_SLEEP_GRACE_MS = 120_000;
export const CODEX_SLEEP_MAX_MS = 3 * 60 * 60_000;
const MAX_SLEEP_ITEMS = 128;
const MAX_SLEEP_ID_LENGTH = 256;

function checkpointPath(engine: string, session: string): string {
  return statePath("turn-silence", crypto.createHash("sha256").update(`${engine}:${session}`).digest("hex") + ".json");
}
export function turnSilenceProgress(engine: string, session: string, turn: string): number | undefined {
  try {
    const row = JSON.parse(fs.readFileSync(checkpointPath(engine, session), "utf8"));
    const activityAt = row.activityAt === undefined ? row.progressAt : row.activityAt;
    return row.version === 1 && row.turn === turn && Number.isFinite(activityAt) ? activityAt : undefined;
  } catch { return undefined; }
}

/** A checkpoint is written without a disk sync, so a power loss can tear it. A
 * file that no longer parses and predates this boot describes a turn whose
 * process is gone; anything else unreadable still holds the turn. */
function tornByEarlierBoot(checkpoint: string, error: unknown): boolean {
  if (!(error instanceof SyntaxError)) return false;
  try { return fs.statSync(checkpoint).mtimeMs < Date.now() - os.uptime() * 1_000; }
  catch { return false; }
}

export interface TurnSilenceOptions {
  now?: () => number;
  elapsedClock?: { bootEpoch: string; now: () => number };
  schedule?: (callback: () => Promise<void>, delay: number) => () => void;
}
export interface CodexSilenceReceipt {
  wallAt: number;
  elapsedAt: number;
  bootEpoch: string | null;
  output?: true;
}
type Event = RuntimeEvent extends infer E ? E extends RuntimeEvent ? Omit<E, "seq"> & { seq?: number } : never : never;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const itemKind = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(value);
const timestamp = (value: unknown, now: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= now;
const running = (item: Record<string, unknown>) => ["inProgress", "in_progress", "running", "pending"].includes(String(item.status));
const toolKind = (type: unknown) => ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall",
  "webSearch", "imageView", "imageGeneration", "tool_call", "tool_call_update"].includes(String(type));

/** Native message envelopes can precede their content. Only actual text or
 * thoughts refresh activity; tool transitions are handled by their owner. */
export function meaningfulModelProgress(item: Record<string, unknown>): boolean {
  const text = (value: unknown) => typeof value === "string" && !!value.trim();
  const content = (value: unknown) => text(value) || (Array.isArray(value)
    ? value.some(block => text(object(block).text)) : text(object(value).text));
  const type = item.sessionUpdate ?? item.type;
  if (type === "assistant") {
    if (item.error != null || item.isApiErrorMessage) return false;
    const blocks = object(item.message).content;
    return Array.isArray(blocks) && blocks.some(value => {
      const block = object(value);
      return block.type === "text" && text(block.text) || block.type === "thinking" && text(block.thinking);
    });
  }
  return ["agentMessage", "reasoning", "agent_message_chunk", "agent_thought_chunk"].includes(String(type))
    && [item.text, item.summary, item.content].some(content);
}

/** `unverified`: the engine gave no answer. `ambiguous`: it answered that the thread is at
    work, and nothing it listed says whether this turn is the one. */
export type SilentTurnVerdict = "working" | "ended" | "unverified" | "ambiguous";
const AMBIGUOUS_TURN = "the thread is active and its turn history does not name the running turn";
/** One failed read is no proof that a turn ended; ten in a row are a wedged engine. */
export const UNVERIFIED_TURN_READS = 10;
export const UNVERIFIED_TURN_RETRY_MS = 30_000;

/** One asynchronous deadline per owned turn. Transport echoes and heartbeat
 * frames never refresh it. Engine-owned foreground calls remain protected until
 * their actual result; a missing result is a wait diagnosis, never completion. */
export class TurnSilence {
  private turn: string | null = null;
  private progressAt = 0;
  private checkpointProgressAt = 0;
  private progressWallAt = 0;
  private activityAt = 0;
  private revision = 0;
  private persistedAt: number | null = null;
  private checkpoint: string | null = null;
  private cancel: (() => void) | null = null;
  private backgroundRead: Promise<"absent" | "pending" | "unknown"> | null = null;
  private readonly tools = new Set<string>();
  private readonly background = new Set<string>();
  // Zero marks a terminal item so a replayed start cannot resurrect it.
  private readonly sleeps = new Map<string, number>();
  private lastItemKind: string | null = null;
  private observedThrough = 0;
  private overflow = false;
  private holding: string | null = null;
  /** The effort the engine accepted for a turn. It may be known before the turn's start is observed. */
  private accepted: { turn: string; effort: string } | null = null;
  private unverified = 0;
  private ambiguous = false;
  /** When the turn itself was last seen at work. Recorded waits never move it, so a call
      whose result was lost cannot put the question off for good. */
  private provenAt = 0;
  private readonly now: () => number;
  private readonly elapsedNow: () => number;
  private readonly bootEpoch: string | null;
  private readonly schedule: NonNullable<TurnSilenceOptions["schedule"]>;
  constructor(private readonly ports: {
    engine: string;
    artifactPath: () => string | null;
    state: () => HostState;
    current: () => boolean;
    expire: (turn: string, lastItemKind: string | null) => void;
    hold: (turn: string, reason: string) => void;
    /** Asked before a silent turn is ended. `working`: the engine proved this very
        turn is still its own work, and it gets another window. `unverified`: the
        engine gave no answer, which ends nothing until it repeats. `ambiguous` ends
        nothing and proves nothing, so it is asked again. `held`: recorded work still
        waits for its end, and only `ended` overrules that record. */
    stillWorking?: (turn: string, effort: string | null, held: boolean) => Promise<SilentTurnVerdict>;
  }, options: TurnSilenceOptions = {}) {
    this.now = options.now ?? Date.now;
    const bootEpoch = ports.engine === "codex" ? options.elapsedClock?.bootEpoch ?? (!options.now ? systemBootEpoch() : null) : null;
    this.bootEpoch = bootEpoch;
    // OS uptime shares an origin across Viewer processes.
    this.elapsedNow = bootEpoch ? options.elapsedClock?.now ?? (() => Math.floor(os.uptime() * 1_000)) : this.now;
    this.schedule = options.schedule ?? ((callback, delay) => {
      const timer = setTimeout(() => { void callback(); }, delay);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  }
  /** Records what an accepted turn runs at, so a Viewer that adopts it knows. */
  accept(turn: string, effort: string): void {
    this.accepted = { turn, effort };
    if (this.turn === turn) this.persist(true);
  }
  effortOf(turn: string | null): string | null {
    return turn !== null && this.accepted?.turn === turn ? this.accepted.effort : null;
  }

  activityAtFor(turn: string | null): number | undefined {
    return turn !== null && this.turn === turn ? this.activityAt : undefined;
  }

  captureCodexReceipt(): CodexSilenceReceipt {
    return { wallAt: this.now(), elapsedAt: this.elapsedNow(), bootEpoch: this.bootEpoch };
  }

  restoreCodexEvents(turn: string, ledger: readonly RuntimeEvent[], snapshot: readonly unknown[], beforeBuffer: number): void {
    if (this.ports.engine !== "codex" || this.turn !== turn || !this.current()) return;
    const adoption = this.captureCodexReceipt();
    const revision = this.revision;
    const observedBefore = this.observedThrough;
    const beforeTools = [...this.tools];
    const completedTools = new Set<string>();
    const completedSleeps = new Set<string>();
    for (const value of snapshot) {
      const item = object(value);
      if (!toolKind(item.type) || typeof item.id !== "string") continue;
      if (running(item)) this.tools.add(item.id);
      else completedTools.add(item.id);
    }
    for (const event of ledger) {
      if ((event.kind !== "item" && event.kind !== "delta") || event.turnId !== turn) continue;
      const item: Record<string, unknown> = event.kind === "item" ? object(event.item) : {};
      if (!event.codexSilence && !(event.kind === "item" && event.accountingAt)) continue;
      if (event.kind === "item" && event.phase === "completed" && typeof item.id === "string") {
        if (item.type === "sleep") completedSleeps.add(item.id);
        else if (toolKind(item.type) && !running(item)) completedTools.add(item.id);
      }
      if (event.seq <= this.observedThrough) continue;
      if (event.kind === "item" && event.phase === "started" && item.type === "sleep"
        && typeof item.id === "string" && completedSleeps.has(item.id)) continue;
      if (item.type === "sleep" || event.codexSilence) {
        this.observe(event, "adoption", event.seq > beforeBuffer ? this.receipt(event.codexSilence, adoption) : adoption);
      }
    }
    for (const id of completedTools) this.tools.delete(id);

    // The pinned snapshot has bare sleeps. An active turn's snapshot can
    // supply a missing start. Native completions in the ledger take precedence.
    for (const value of snapshot) {
      const item = object(value);
      if (item.type !== "sleep" || item.completedAtMs == null) continue;
      if (this.observeSleep(item, "completed", adoption)) this.revision++;
    }
    for (const value of snapshot) {
      const item = object(value);
      if (item.type === "sleep" && item.completedAtMs == null && typeof item.id === "string"
        && !completedSleeps.has(item.id) && this.observeSleep(item, "started", adoption)) {
        this.revision++;
        if (this.observedThrough === observedBefore) this.lastItemKind = "sleep";
      }
    }
    if (this.tools.size + this.background.size > 1024) { this.tools.clear(); this.background.clear(); this.overflow = true; }
    if (beforeTools.length !== this.tools.size || beforeTools.some(id => !this.tools.has(id))) {
      this.revision++;
      this.holding = "restored tool inventory awaiting ownership verification";
    }
    if (this.revision !== revision || this.observedThrough !== observedBefore) this.checkpointAndArm();
  }

  observe(event: Event, source: "live" | "adoption" = "live", sleepReceipt?: CodexSilenceReceipt): void {
    if (source === "live" && !this.current()) { this.stop(); return; }
    if (event.kind === "turn-started") {
      if (this.turn === event.turnId) return;
      this.stop(); this.turn = event.turnId;
      this.resetProgress();
      this.provenAt = this.progressAt;
      this.activityAt = this.progressWallAt;
      this.checkpoint = checkpointPath(this.ports.engine, this.ports.state().sessionKey);
      try {
        const saved = JSON.parse(fs.readFileSync(this.checkpoint, "utf8"));
        if (saved.version !== 1 || typeof saved.turn !== "string" || !Number.isFinite(saved.progressAt)
          || saved.activityAt !== undefined && !Number.isFinite(saved.activityAt)
          || saved.waiting !== undefined && typeof saved.waiting !== "boolean"
          || !Array.isArray(saved.tools) || !Array.isArray(saved.background)
          || [...saved.tools, ...saved.background].some(id => typeof id !== "string") || saved.tools.length + saved.background.length > 1024) throw new Error("invalid checkpoint");
        if (saved.turn === this.turn) {
          if (typeof saved.effort === "string" && !this.effortOf(this.turn)) this.accepted = { turn: this.turn, effort: saved.effort };
          // Checkpoints are coalesced for 30 seconds. Retain that fixed
          // allowance across repeated adoption without moving the checkpoint.
          const elapsed = this.elapsedNow();
          // Wall timestamps remain available to activity readers and legacy
          // checkpoints. Same-boot watchdog decisions use elapsed time.
          const sameBoot = this.bootEpoch !== null && saved.elapsed?.bootEpoch === this.bootEpoch
            && timestamp(saved.elapsed.progressAt, elapsed);
          this.checkpointProgressAt = sameBoot ? saved.elapsed.progressAt
            : this.bootEpoch ? Math.max(0, elapsed - Math.max(0, this.now() - saved.progressAt)) : saved.progressAt;
          this.progressWallAt = saved.progressAt;
          this.activityAt = saved.activityAt === undefined ? saved.progressAt : saved.activityAt;
          if (timestamp(saved.observedThrough, Number.MAX_SAFE_INTEGER)) this.observedThrough = saved.observedThrough;
          // A receipt-backed Codex checkpoint can recover newer ledger events
          // by sequence. Its already applied activity keeps the exact deadline.
          this.progressAt = Math.min(this.progressAt, this.checkpointProgressAt + (this.observedThrough ? 0 : 30_000));
          this.persistedAt = this.checkpointProgressAt;
          this.provenAt = this.progressAt - TURN_SILENCE_MS;
          this.holding = saved.waiting === true ? "restored wait awaiting ownership verification" : null;
          for (const id of saved.tools) this.tools.add(id);
          for (const id of saved.background) this.background.add(id);
          if (itemKind(saved.lastItemKind)) this.lastItemKind = saved.lastItemKind;
          const sleeps = sameBoot ? saved.elapsed.sleeps : !this.bootEpoch ? saved.sleeps : undefined;
          if (this.ports.engine === "codex" && Array.isArray(sleeps) && sleeps.length <= MAX_SLEEP_ITEMS) {
            for (const entry of sleeps) {
              if (!Array.isArray(entry) || entry.length !== 2) continue;
              const [id, deadline] = entry;
              if (typeof id === "string" && id.length > 0 && id.length <= MAX_SLEEP_ID_LENGTH
                && timestamp(deadline, elapsed + CODEX_SLEEP_MAX_MS + CODEX_SLEEP_GRACE_MS)) this.sleeps.set(id, deadline);
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !tornByEarlierBoot(this.checkpoint, error)) { this.overflow = true; this.ports.hold(this.turn, "silence checkpoint unavailable; ownership retained"); }
      }
      this.persist(); this.arm(this.holding !== null ? 0 : undefined); return;
    }
    if (event.kind === "turn-ended" && event.turnId === this.turn
      || event.kind === "session-status" && ["dead", "unhosted"].includes(event.status)) { this.stop(); return; }
    if (this.turn && event.kind === "attention-resolved") {
      this.resetProgress(); this.holding = null; this.revision++; this.persist(true); this.arm(); return;
    }
    if (!this.turn || event.kind !== "item" && event.kind !== "delta" || event.turnId !== this.turn) return;
    const adoption = source === "adoption";
    if (event.seq !== undefined) this.observedThrough = Math.max(this.observedThrough, event.seq);
    const beforeWait = this.tools.size + ":" + this.background.size;
    const wasHolding = this.holding !== null;
    let progress = event.kind === "delta" && (event.codexSilence?.output === true || !!event.text.trim());
    let kindChanged = false;
    if (this.ports.engine === "codex" && progress) kindChanged = this.rememberItemKind("agentMessage");
    if (event.kind === "item") {
      const item = object(event.item);
      if (this.ports.engine === "codex" && item.type === "sleep") {
        const now = this.captureCodexReceipt();
        const receipt = sleepReceipt ?? this.receipt(event.codexSilence, now);
        if (this.observeSleep(item, event.phase, receipt)) {
          this.lastItemKind = "sleep";
          this.recordProgress(event.phase === "started" ? receipt : this.receipt(event.codexSilence, now));
          if (!adoption) this.checkpointAndArm();
        }
        return;
      }
      const message = object(item.message);
      const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
      // Claude provider failures have assistant-shaped envelopes too.
      if (item.type === "assistant" && item.error == null && !item.isApiErrorMessage) {
        for (const block of blocks) if (block.type === "tool_use" && typeof block.id === "string" && block.id) {
          progress = true; this.tools.add(block.id);
        }
      }
      for (const block of blocks) if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        progress = true; this.tools.delete(block.tool_use_id);
      }
      const type = item.sessionUpdate ?? item.type;
      const id = item.toolCallId ?? item.id;
      if (toolKind(type) && typeof id === "string") {
        progress = true;
        if (event.phase === "completed" && !running(item)) this.tools.delete(id); else this.tools.add(id);
      }
      progress ||= event.codexSilence?.output === true || meaningfulModelProgress(item);
      if (progress || this.ports.engine === "codex" && (event.codexSilence || event.accountingAt !== undefined)) {
        kindChanged = this.rememberItemKind(type);
      }
      if (item.type === "system" && typeof item.task_id === "string") {
        if (item.subtype === "task_started") this.background.add(item.task_id);
        if (item.subtype === "task_notification") this.background.delete(item.task_id);
      }
      if (this.tools.size + this.background.size > 1024) { this.tools.clear(); this.background.clear(); this.overflow = true; }
    }
    if (progress || beforeWait !== this.tools.size + ":" + this.background.size) {
      this.recordProgress(this.receipt(event.codexSilence, this.captureCodexReceipt()));
      if (!adoption) this.arm();
    }
    if (!adoption) {
      // The ledger already records native item kinds. An empty start must
      // leave room to checkpoint the output that follows it.
      this.persist(kindChanged && progress && this.ports.engine === "codex"
        || beforeWait !== this.tools.size + ":" + this.background.size || wasHolding && progress);
    }
  }

  private rememberItemKind(kind: unknown): boolean {
    if (!itemKind(kind) || this.lastItemKind === kind) return false;
    this.lastItemKind = kind;
    return true;
  }

  private resetProgress(): void {
    this.unverified = 0;
    this.progressWallAt = this.now();
    this.progressAt = this.checkpointProgressAt = this.elapsedNow();
  }

  private receipt(value: CodexSilenceReceipt | undefined, now: CodexSilenceReceipt): CodexSilenceReceipt {
    return value && value.bootEpoch === this.bootEpoch && timestamp(value.elapsedAt, now.elapsedAt)
      && timestamp(value.wallAt, Number.MAX_SAFE_INTEGER) ? value : now;
  }

  private recordProgress(receipt: CodexSilenceReceipt): void {
    this.revision++;
    this.unverified = 0;
    this.ambiguous = false;
    this.provenAt = Math.max(this.provenAt, receipt.elapsedAt);
    if (receipt.elapsedAt < this.checkpointProgressAt) return;
    this.activityAt = this.progressWallAt = receipt.wallAt;
    this.progressAt = Math.max(this.progressAt, receipt.elapsedAt);
    this.checkpointProgressAt = receipt.elapsedAt;
    this.holding = null;
  }

  private observeSleep(item: Record<string, unknown>, phase: "started" | "completed", receipt: CodexSilenceReceipt): boolean {
    const { id, startedAtMs, durationMs, completedAtMs } = item;
    if (typeof id !== "string" || !id || id.length > MAX_SLEEP_ID_LENGTH) return false;
    const previous = this.sleeps.get(id);
    if (previous === 0 || phase === "started" && previous !== undefined) return false;

    let deadline = 0;
    if (phase === "started") {
      if (startedAtMs !== undefined && !timestamp(startedAtMs, Number.MAX_SAFE_INTEGER)
        || typeof durationMs !== "number" || !Number.isInteger(durationMs) || durationMs < 0
        || completedAtMs != null) return false;
      deadline = receipt.elapsedAt + Math.min(durationMs, CODEX_SLEEP_MAX_MS) + CODEX_SLEEP_GRACE_MS;
    }

    if (previous === undefined && this.sleeps.size >= MAX_SLEEP_ITEMS) {
      for (const [oldId, wakeAt] of this.sleeps) {
        if (wakeAt > receipt.elapsedAt) continue;
        this.sleeps.delete(oldId);
        break;
      }
      if (this.sleeps.size >= MAX_SLEEP_ITEMS) return false;
    }
    this.sleeps.set(id, deadline);
    return true;
  }

  private checkpointAndArm(): void {
    this.persist(true);
    this.arm(this.holding === null ? undefined : 0);
  }

  private persist(force = false): void {
    if (this.overflow || !this.checkpoint || !this.turn) return;
    const now = this.elapsedNow();
    if (!force && this.persistedAt !== null
      && (this.checkpointProgressAt <= this.persistedAt || now - this.persistedAt < 30_000)) return;
    const sleeps = this.sleeps.size ? [...this.sleeps] : undefined;
    // Written at every tool boundary. It hands a live turn to the next Viewer
    // process, which reads it from the page cache; the event ledger is durable.
    try { writeJsonDurably(this.checkpoint, { version: 1, turn: this.turn, progressAt: this.progressWallAt, activityAt: this.activityAt,
      waiting: this.holding !== null, tools: [...this.tools], background: [...this.background], lastItemKind: this.lastItemKind,
      ...(this.observedThrough ? { observedThrough: this.observedThrough } : {}),
      ...(this.effortOf(this.turn) ? { effort: this.effortOf(this.turn) } : {}),
      ...(this.bootEpoch ? { elapsed: { bootEpoch: this.bootEpoch, progressAt: this.checkpointProgressAt, sleeps } } : { sleeps }),
    }, { sync: false }); this.persistedAt = now; }
    catch { this.overflow = true; this.ports.hold(this.turn, "silence checkpoint unavailable; ownership retained"); }
  }
  private current(): boolean { try { return this.ports.current(); } catch { return false; } }
  private deadline(): number {
    let deadline = this.progressAt + TURN_SILENCE_MS;
    for (const wakeAt of this.sleeps.values()) deadline = Math.max(deadline, wakeAt);
    return deadline;
  }
  private arm(delay = Math.max(0, this.deadline() - this.elapsedNow())): void {
    this.cancel?.();
    this.cancel = this.schedule(() => this.check(), delay);
  }
  async check(): Promise<void> {
    this.cancel?.(); this.cancel = null;
    const turn = this.turn;
    if (!turn || !this.current()) { this.stop(); return; }
    const revision = this.revision;
    let recordedBackground: "absent" | "pending" | "unknown" = "absent";
    const transcript = this.ports.artifactPath();
    if (transcript) {
      if (!this.backgroundRead) {
        const read = (async (): Promise<"absent" | "pending" | "unknown"> => {
          try {
            await fs.promises.stat(transcript);
            const work = await verifiedBackgroundWork(transcript, this.now());
            return work.state === "unreadable" ? "unknown" : work.names.length ? "pending" : "absent";
          } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown"; }
        })();
        this.backgroundRead = read;
        void read.then(() => { if (this.backgroundRead === read) this.backgroundRead = null; });
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        recordedBackground = await Promise.race([this.backgroundRead, new Promise<"unknown">(resolve => {
          timer = setTimeout(() => resolve("unknown"), 30_000); timer.unref?.();
        })]);
      } finally { if (timer) clearTimeout(timer); }
      if (!this.current() || this.turn !== turn || revision !== this.revision) return;
    }
    const state = this.ports.state();
    if (state.activeTurnRef !== turn || ["dead", "unhosted"].includes(state.status)) { this.stop(); return; }
    const retryAt = Date.parse(state.providerRetry?.retryAt ?? "");
    const waiting = this.overflow ? "tool ownership inventory unavailable"
      : state.pendingAttention.length ? "permission or question pending"
      : this.tools.size ? "foreground tool awaiting its result"
      : recordedBackground === "unknown" ? "background ownership evidence unavailable"
      : recordedBackground === "pending" || this.background.size ? "recorded background task awaiting completion; owner deadline unavailable"
      : retryAt > this.now() ? "provider retry deadline pending" : null;
    if (waiting) {
      if (this.holding !== waiting) { this.holding = waiting; this.ports.hold(turn, waiting); }
      this.resetProgress(); this.persist();
      if (this.elapsedNow() - this.provenAt >= TURN_SILENCE_MS) {
        const verdict = await this.ports.stillWorking?.(turn, this.effortOf(turn), true) ?? "working";
        if (!this.current() || this.turn !== turn || revision !== this.revision) return;
        if (verdict === "ended") { this.end(turn); return; }
        if (verdict === "working") this.provenAt = this.elapsedNow();
      }
      this.arm(30_000); return;
    }
    if (this.holding !== null) {
      this.holding = null; this.resetProgress(); this.persist(true); this.arm(); return;
    }
    const remaining = this.deadline() - this.elapsedNow();
    if (remaining > 0) { this.arm(remaining); return; }
    const verdict = await this.ports.stillWorking?.(turn, this.effortOf(turn), false) ?? "ended";
    if (!this.current() || this.turn !== turn || revision !== this.revision) return;
    if (verdict === "working") { this.ambiguous = false; this.resetProgress(); this.provenAt = this.progressAt; this.persist(); this.arm(); return; }
    if (verdict === "ambiguous") {
      // The engine answers, so this is no wedge: the turn stays, unproven, and is asked about again.
      this.unverified = 0;
      if (!this.ambiguous) { this.ambiguous = true; this.ports.hold(turn, AMBIGUOUS_TURN); }
      this.arm(UNVERIFIED_TURN_RETRY_MS); return;
    }
    if (verdict === "unverified" && ++this.unverified < UNVERIFIED_TURN_READS) { this.arm(UNVERIFIED_TURN_RETRY_MS); return; }
    this.end(turn);
  }
  private end(turn: string): void {
    // All checks and the terminal transition are synchronous: no await can
    // replace the turn or writer between the fence and termination.
    if (this.current() && this.ports.state().activeTurnRef === turn) this.ports.expire(turn, this.lastItemKind);
    this.stop();
  }
  stop(): void {
    this.cancel?.(); this.cancel = null; this.turn = null; this.revision++; this.persistedAt = null; this.checkpoint = null;
    this.tools.clear(); this.background.clear(); this.sleeps.clear(); this.lastItemKind = null; this.observedThrough = 0;
    this.overflow = false; this.holding = null; this.ambiguous = false;
  }
}
