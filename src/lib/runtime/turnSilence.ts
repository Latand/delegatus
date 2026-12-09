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

export interface TurnSilenceOptions {
  now?: () => number;
  elapsedClock?: { bootEpoch: string; now: () => number };
  schedule?: (callback: () => Promise<void>, delay: number) => () => void;
}
export interface CodexSleepObservation {
  wallAt: number;
  elapsedAt: number;
  bootEpoch: string | null;
}
export interface CodexSleepEvent {
  phase: "started" | "completed";
  item: Record<string, unknown>;
  observation?: CodexSleepObservation;
  legacyReceivedAt?: string;
}
type Event = RuntimeEvent extends infer E ? E extends RuntimeEvent ? Omit<E, "seq"> : never : never;
type ObservationSource = "live" | "history" | "buffered";
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const itemKind = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(value);
const timestamp = (value: unknown, now: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= now;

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
  private overflow = false;
  private holding: string | null = null;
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
  activityAtFor(turn: string | null): number | undefined {
    return turn !== null && this.turn === turn ? this.activityAt : undefined;
  }

  captureCodexSleepObservation(): CodexSleepObservation {
    return { wallAt: this.now(), elapsedAt: this.elapsedNow(), bootEpoch: this.bootEpoch };
  }

  restoreCodexSleeps(turn: string, items: readonly CodexSleepEvent[]): void {
    if (this.ports.engine !== "codex" || this.turn !== turn || !this.current()) return;
    const revision = this.revision;
    for (const event of items) this.observeSleep(event, "history");
    if (this.revision !== revision) this.checkpointAndArm();
  }

  observeBufferedCodexEvents(turn: string, events: readonly Event[]): void {
    if (this.ports.engine !== "codex" || this.turn !== turn || !this.current()) return;
    const revision = this.revision;
    const lastItemKind = this.lastItemKind;
    for (const event of events) this.observe(event, "buffered");
    if (this.turn === turn && (this.revision !== revision || this.lastItemKind !== lastItemKind)) this.checkpointAndArm();
  }

  observe(event: Event, source: ObservationSource = "live"): void {
    const restored = source === "history";
    if (!this.current()) { this.stop(); return; }
    if (event.kind === "turn-started") {
      if (this.turn === event.turnId) return;
      this.stop(); this.turn = event.turnId;
      this.resetProgress();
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
          this.progressAt = Math.min(this.progressAt, this.checkpointProgressAt + 30_000);
          this.persistedAt = this.checkpointProgressAt;
          this.holding = saved.waiting === true ? "restored wait awaiting ownership verification" : null;
          for (const id of saved.tools) this.tools.add(id);
          for (const id of saved.background) this.background.add(id);
          if (itemKind(saved.lastItemKind)) this.lastItemKind = saved.lastItemKind;
          const sleeps = sameBoot ? saved.elapsed.sleeps : saved.sleeps;
          if (this.ports.engine === "codex" && Array.isArray(sleeps) && sleeps.length <= MAX_SLEEP_ITEMS) {
            for (const entry of sleeps) {
              if (!Array.isArray(entry) || entry.length !== 2) continue;
              const [id, deadline] = entry;
              if (typeof id === "string" && id.length > 0 && id.length <= MAX_SLEEP_ID_LENGTH
                && timestamp(deadline, (sameBoot ? elapsed : saved.progressAt) + CODEX_SLEEP_MAX_MS + CODEX_SLEEP_GRACE_MS)) {
                const wakeAt = sameBoot || !this.bootEpoch ? deadline : elapsed + deadline - this.now();
                if (deadline === 0 || wakeAt > 0) this.sleeps.set(id, deadline === 0 ? 0 : wakeAt);
              }
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { this.overflow = true; this.ports.hold(this.turn, "silence checkpoint unavailable; ownership retained"); }
      }
      this.persist(); this.arm(this.holding !== null ? 0 : undefined); return;
    }
    if (event.kind === "turn-ended" && event.turnId === this.turn
      || event.kind === "session-status" && ["dead", "unhosted"].includes(event.status)) { this.stop(); return; }
    if (this.turn && event.kind === "attention-resolved") {
      this.resetProgress(); this.holding = null; this.revision++; this.persist(true); this.arm(); return;
    }
    if (!this.turn || event.kind !== "item" && event.kind !== "delta" || event.turnId !== this.turn) return;
    const beforeWait = this.tools.size + ":" + this.background.size;
    const wasHolding = this.holding !== null;
    let progress = event.kind === "delta" && !!event.text.trim();
    let kindChanged = false;
    if (!restored && this.ports.engine === "codex" && progress) kindChanged = this.rememberItemKind("agentMessage");
    if (event.kind === "item") {
      const item = object(event.item);
      if (this.ports.engine === "codex" && item.type === "sleep") {
        if (!restored) this.observeSleep({
          item, phase: event.phase, observation: event.codexSleepObservation ?? this.captureCodexSleepObservation(),
        }, source);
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
      const tool = ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch", "imageView", "imageGeneration", "tool_call", "tool_call_update"].includes(String(type));
      const id = item.toolCallId ?? item.id;
      if (tool && typeof id === "string") {
        progress = true;
        if (event.phase === "completed" && !["inProgress", "in_progress", "running", "pending"].includes(String(item.status))) this.tools.delete(id); else this.tools.add(id);
      }
      progress ||= meaningfulModelProgress(item);
      if (!restored && (progress || this.ports.engine === "codex" && (source === "buffered" || event.accountingAt !== undefined))) {
        kindChanged = this.rememberItemKind(type);
      }
      if (item.type === "system" && typeof item.task_id === "string") {
        if (item.subtype === "task_started") this.background.add(item.task_id);
        if (item.subtype === "task_notification") this.background.delete(item.task_id);
      }
      if (this.tools.size + this.background.size > 1024) { this.tools.clear(); this.background.clear(); this.overflow = true; }
    }
    if (restored) {
      if (beforeWait !== this.tools.size + ":" + this.background.size) {
        this.revision++; this.holding = "restored tool inventory awaiting ownership verification"; this.persist(true); this.arm(0);
      }
      return;
    }
    if (progress || beforeWait !== this.tools.size + ":" + this.background.size) {
      this.revision++; this.resetProgress(); this.activityAt = this.progressWallAt; this.holding = null;
      if (source !== "buffered") this.arm();
    }
    if (source !== "buffered") {
      this.persist(kindChanged && this.ports.engine === "codex" || beforeWait !== this.tools.size + ":" + this.background.size || wasHolding && progress);
    }
  }

  private rememberItemKind(kind: unknown): boolean {
    if (!itemKind(kind) || this.lastItemKind === kind) return false;
    this.lastItemKind = kind;
    return true;
  }

  private resetProgress(): void {
    this.progressWallAt = this.now();
    this.progressAt = this.checkpointProgressAt = this.elapsedNow();
  }

  private observeSleep({ item, phase, observation, legacyReceivedAt }: CodexSleepEvent, source: ObservationSource): void {
    const restored = source === "history";
    const { id, startedAtMs, durationMs, completedAtMs } = item;
    if (typeof id !== "string" || !id || id.length > MAX_SLEEP_ID_LENGTH) return;
    const previous = this.sleeps.get(id);
    if (previous === 0 || phase === "started" && previous !== undefined) return;

    const clock = this.captureCodexSleepObservation();
    const now = clock.elapsedAt;
    let wallAt: number;
    let elapsedAt: number;
    if (observation) {
      if (observation.bootEpoch !== this.bootEpoch || !timestamp(observation.elapsedAt, now)
        || !timestamp(observation.wallAt, Number.MAX_SAFE_INTEGER)) return;
      // The native wall clock can step before receipt. A native notification
      // grants its bounded interval from its original Viewer receipt.
      ({ wallAt, elapsedAt } = observation);
    } else {
      // Older ledgers kept a wall receipt only. A resume snapshot that lacks
      // both receipt provenance and lifecycle timestamps cannot start a wait.
      const nativeAt = phase === "started" ? startedAtMs : completedAtMs;
      const at = legacyReceivedAt === undefined ? nativeAt : Date.parse(legacyReceivedAt);
      if (!timestamp(at, legacyReceivedAt === undefined ? clock.wallAt : Number.MAX_SAFE_INTEGER)) return;
      wallAt = at;
      elapsedAt = now - Math.max(0, clock.wallAt - wallAt);
    }

    let deadline = 0;
    if (phase === "started") {
      if (startedAtMs !== undefined && !timestamp(startedAtMs, Number.MAX_SAFE_INTEGER)
        || typeof durationMs !== "number" || !Number.isInteger(durationMs) || durationMs < 0
        || completedAtMs != null) return;
      deadline = elapsedAt + Math.min(durationMs, CODEX_SLEEP_MAX_MS) + CODEX_SLEEP_GRACE_MS;
      if (deadline <= 0) return;
    }

    if (previous === undefined && this.sleeps.size >= MAX_SLEEP_ITEMS) {
      for (const [oldId, wakeAt] of this.sleeps) {
        if (wakeAt > now) continue;
        this.sleeps.delete(oldId);
        break;
      }
      if (this.sleeps.size >= MAX_SLEEP_ITEMS) return;
    }
    this.sleeps.set(id, deadline);
    this.revision++;
    if (!restored || this.lastItemKind === null || elapsedAt > this.checkpointProgressAt) {
      this.lastItemKind = "sleep";
    }
    if (elapsedAt >= this.checkpointProgressAt) {
      this.activityAt = this.progressWallAt = wallAt;
      this.progressAt = Math.max(this.progressAt, elapsedAt);
      this.checkpointProgressAt = elapsedAt;
      if (!restored) this.holding = null;
    }
    if (source === "live") this.checkpointAndArm();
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
    try { writeJsonDurably(this.checkpoint, { version: 1, turn: this.turn, progressAt: this.progressWallAt, activityAt: this.activityAt,
      waiting: this.holding !== null, tools: [...this.tools], background: [...this.background], lastItemKind: this.lastItemKind,
      ...(this.bootEpoch ? { elapsed: { bootEpoch: this.bootEpoch, progressAt: this.checkpointProgressAt, sleeps } } : { sleeps }),
    }); this.persistedAt = now; }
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
      this.resetProgress(); this.persist(); this.arm(30_000); return;
    }
    if (this.holding !== null) {
      this.holding = null; this.resetProgress(); this.persist(true); this.arm(); return;
    }
    const remaining = this.deadline() - this.elapsedNow();
    if (remaining > 0) { this.arm(remaining); return; }
    // All checks and the terminal transition are synchronous: no await can
    // replace the turn or writer between the fence and termination.
    if (this.current() && this.ports.state().activeTurnRef === turn) this.ports.expire(turn, this.lastItemKind);
    this.stop();
  }
  stop(): void {
    this.cancel?.(); this.cancel = null; this.turn = null; this.revision++; this.persistedAt = null; this.checkpoint = null;
    this.tools.clear(); this.background.clear(); this.sleeps.clear(); this.lastItemKind = null; this.overflow = false; this.holding = null;
  }
}
