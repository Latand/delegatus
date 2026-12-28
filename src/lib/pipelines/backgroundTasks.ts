import { MeasuredCache } from "@/lib/cacheTelemetry";
import fs from "node:fs";
import readline from "node:readline";

import { claudeUserText, isClaudePrompt, isClaudeTranscriptOnlyTaskNotice } from "@/lib/claudeProtocolUser";
import { yieldToRuntime } from "@/lib/cooperative";
import { numberValue, recordValue, stringValue } from "@/lib/scanner/json";

type RecordLike = Record<string, unknown>;

/**
 * Harness-tracked background work a Claude conversation still holds (#1441).
 *
 * Claude Code can end an assistant turn while work it started keeps running,
 * and re-invokes the agent when that work reports. Between the two the
 * transcript shows a completed turn, which the pipeline controller used to
 * read as the stage's last word. These are the records that say otherwise, as
 * they appear in real stage transcripts:
 *
 *  - A background command (`Bash` with `run_in_background`, or a foreground
 *    command the harness moved to the background at its timeout): the
 *    `tool_result` user record carries `toolUseResult.backgroundTaskId`.
 *  - A `Monitor`: its `tool_result` carries `toolUseResult.taskId` with
 *    `timeoutMs` and `persistent`. A non-persistent monitor expires at
 *    `timeoutMs` even when its expiry notice is missing.
 *  - The report: a `<task-notification>` naming the `<task-id>` with a
 *    `<status>` (completed, failed, killed, stopped), delivered as a user record
 *    when the agent is idle or as a `queued_command` attachment mid-turn. A
 *    Monitor's per-event notices carry no `<status>` and end nothing. A
 *    `queue-operation` enqueue alone has not reached the agent yet, so the
 *    task is still owed a turn and stays pending.
 *  - `TaskStop`: its `tool_result` carries `toolUseResult.task_id`.
 *  - `ScheduleWakeup`: its `tool_result` carries `toolUseResult.scheduledFor`
 *    (epoch ms); any later `ScheduleWakeup` call replaces it, and one with
 *    `stop: true` cancels it.
 *  - Delegatus's own report: the continuation a restart or a release sends
 *    names the work that went down with the previous engine process
 *    ({@link killedBackgroundWorkNotice}). The harness that tracked the work
 *    died with it and may never write its notification, so the prompt that
 *    told the agent is the record that the work ended.
 *
 * Codex has no equivalent: its tools run inside the turn and nothing
 * re-invokes the agent after the turn ends, so a Codex conversation never
 * holds one.
 */
export type RunningBackgroundTask = {
  id: string;
  kind: "command" | "monitor" | "wakeup";
  /** Epoch ms of the record that started it. */
  startedAt: number;
  /** Epoch ms past which the harness itself has ended it (a monitor's timeout,
      a wakeup's firing time), or null when only its notification ends it. */
  expiresAt: number | null;
};

/** The fold of a transcript's background-task records, in file order. */
export type BackgroundTaskLedger = {
  running: Record<string, RunningBackgroundTask>;
  /** A stopped shell is no longer live. Only restart recovery needs to know
      that its transcript-only notice still awaits a provider response. */
  restartStopped?: string[];
  /** Tasks that already reported, so a start record written after its own
      notification cannot reopen one. */
  ended: string[];
  /** TaskStop tool-use ids paired with their requested task ids. An error
      result contains only text, so this keeps that terminal fact correlated. */
  taskStops: Record<string, string>;
  wakeup: RunningBackgroundTask | null;
  /** Epoch ms of the newest delivered completion notification or stop: the
      moment the agent last heard that background work ended. */
  lastReportedAt: number | null;
  /** Epoch ms of the newest notice that a task ran to its own end. A stop, a
      kill or a restart's word that the work is over does not move it. */
  lastFinishedAt?: number;
  wakeupClearedAt?: number;
};

const MAX_ENDED_IDS = 500;
const MAX_TASK_STOP_IDS = 500;

export function emptyBackgroundTaskLedger(): BackgroundTaskLedger {
  return { running: {}, ended: [], taskStops: {}, wakeup: null, lastReportedAt: null };
}

function recordTs(record: RecordLike): number {
  return Date.parse(String(record.timestamp ?? "")) || 0;
}

/** A restart reports every task the previous process left without a record in
    one notification: several `<task-id>` lines under one `<status>`, plus a
    scan marker with this prefix that names no task. */
const ORPHAN_SUMMARY_PREFIX = "__orphan_summary";

function taskNotifications(text: string): Array<{ id: string; terminal: boolean; finished: boolean; stopped: boolean }> {
  const trimmed = text.trim();
  if (!trimmed.startsWith("<task-notification")) return [];
  const found: Array<{ id: string; terminal: boolean; finished: boolean; stopped: boolean }> = [];
  for (const block of trimmed.matchAll(/<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/g)) {
    const body = block[1] ?? "";
    /* A Monitor's expiry is terminal for the watch even if the watched
       stream remains alive. Claude reports that notice without <status>. */
    const terminal = /<status>\s*(?:completed|failed|killed|stopped)\s*<\/status>/i.test(body)
      || /\[Monitor expired after\s+\d+(?:\.\d+)?\s*[smh]\b/i.test(body);
    const finished = /<status>\s*(?:completed|failed)\s*<\/status>/i.test(body);
    const stopped = /<status>\s*stopped\s*<\/status>/i.test(body);
    for (const match of body.matchAll(/<task-id>\s*([^<\s]+)\s*<\/task-id>/g)) {
      const id = match[1]!;
      if (!id.startsWith(ORPHAN_SUMMARY_PREFIX)) found.push({ id, terminal, finished, stopped });
    }
  }
  return found;
}

/** Whether a transcript record is a harness task notification: the prompt
    the CLI writes into a conversation when background work reports. */
export function isTaskNotificationRecord(record: RecordLike): boolean {
  if (record.type === "attachment") {
    const attachment = recordValue(record.attachment);
    return attachment?.type === "queued_command"
      && (stringValue(attachment.prompt) ?? "").trim().startsWith("<task-notification");
  }
  return record.type === "user"
    && claudeUserText(recordValue(record.message)?.content).trim().startsWith("<task-notification");
}

const KILLED_WORK_OPENING = "background work you started was still running (";
/* Older continuations say the restart stopped the work; recovery now
   leaves running commands in place. Both closings end the named work. */
const KILLED_WORK_CLOSINGS = ["). The restart ended your previous process", "). The restart stopped it with your previous process"];
const WAKEUP_NAME = "a scheduled wakeup";

export function backgroundTaskName(task: Pick<RunningBackgroundTask, "id" | "kind">): string {
  return task.kind === "wakeup" ? WAKEUP_NAME : `${task.kind === "monitor" ? "monitor" : "background task"} ${task.id}`;
}

/** The sentence of a continuation that tells an agent which of its background
    work a restart ended, by the names {@link verifiedBackgroundWork} gives. The
    fold reads the same sentence back as that work's end. */
export function killedBackgroundWorkNotice(names: readonly string[], descriptions: readonly string[] = []): string {
  return `Your turn had ended while ${KILLED_WORK_OPENING}${names.join(", ")}${KILLED_WORK_CLOSINGS[0]}.`
    + " A command the engine marked stopped on restart has ended and its completion notice will not arrive."
    + " Other commands may still be running. Check each process and its output file or log before rerunning"
    + " a command that ended without a result. Monitors and scheduled wakeups ended with the process."
    + (descriptions.length > 0 ? ` What they were: ${descriptions.join("; ")}.` : "");
}

const MAX_DESCRIPTION_CHARS = 200;

/** What the named background work was, one entry per task the transcript
    explains: the description its tool call carried, or its command line where
    it carried none. A task whose records cannot be found is left out; the
    notice still names it. Read once, when a cut is reported. */
export async function backgroundWorkDescriptions(transcriptPath: string, names: readonly string[]): Promise<string[]> {
  const nameById = new Map(names.flatMap(name => {
    const id = /^(?:background task|monitor) (\S+)$/.exec(name)?.[1];
    return id ? [[id, name] as const] : [];
  }));
  const scan = async (needles: string[], visit: (record: RecordLike) => void) => {
    const lines = readline.createInterface({ input: fs.createReadStream(transcriptPath, "utf8"), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!needles.some(needle => line.includes(needle))) continue;
        try { visit(recordValue(JSON.parse(line)) ?? {}); } catch { /* A torn line explains nothing. */ }
      }
    } finally { lines.close(); }
  };
  if (nameById.size === 0) return [];
  const nameByCall = new Map<string, string>();
  const described = new Map<string, string>();
  try {
    // The result names the task and its call; the call, written earlier, describes it.
    await scan([...nameById.keys()], record => {
      const result = recordValue(record.toolUseResult);
      const name = nameById.get(stringValue(result?.backgroundTaskId) ?? stringValue(result?.taskId) ?? "");
      const call = stringValue(contentParts(record).find(part => part.type === "tool_result")?.tool_use_id);
      if (name && call && !nameByCall.has(call)) nameByCall.set(call, name);
    });
    if (nameByCall.size > 0) await scan([...nameByCall.keys()], record => {
      if (record.type !== "assistant") return;
      for (const part of contentParts(record)) {
        const name = nameByCall.get(stringValue(part.id) ?? "");
        const input = recordValue(part.input);
        const text = (stringValue(input?.description) ?? stringValue(input?.command) ?? "").replace(/\s+/g, " ").trim();
        if (part.type === "tool_use" && name && text) described.set(name, text.slice(0, MAX_DESCRIPTION_CHARS));
      }
    });
  } catch { return []; }
  return names.flatMap(name => described.has(name) ? [`${name} was "${described.get(name)}"`] : []);
}

/** The work a prompt reports as ended by a restart: task ids, and whether the
    scheduled wakeup is among them. */
function killedBackgroundWork(text: string): { ids: string[]; wakeup: boolean } {
  const found = { ids: [] as string[], wakeup: false };
  let from = 0;
  for (;;) {
    const opening = text.indexOf(KILLED_WORK_OPENING, from);
    if (opening < 0) return found;
    const start = opening + KILLED_WORK_OPENING.length;
    const closing = Math.min(...KILLED_WORK_CLOSINGS.map(candidate => {
      const index = text.indexOf(candidate, start);
      return index < 0 ? Infinity : index;
    }));
    if (closing === Infinity) return found;
    for (const name of text.slice(start, closing).split(", ")) {
      if (name === WAKEUP_NAME) found.wakeup = true;
      const id = name.match(/^(?:background task|monitor) (\S+)$/)?.[1];
      if (id) found.ids.push(id);
    }
    from = closing;
  }
}

function contentParts(record: RecordLike): RecordLike[] {
  const content = recordValue(record.message)?.content;
  return Array.isArray(content) ? content.map((part) => recordValue(part) ?? {}) : [];
}

function toolResultText(record: RecordLike): string {
  return contentParts(record)
    .filter((part) => part.type === "tool_result")
    .map((part) => stringValue(part.content) ?? stringValue(part.text) ?? "")
    .join("\n");
}

function noTaskFoundId(text: string): string | null {
  return text.match(/\bNo task found with ID:\s*([^<\s]+)/i)?.[1] ?? null;
}

function end(ledger: BackgroundTaskLedger, id: string, ts: number, finished = false): void {
  delete ledger.running[id];
  if (finished) ledger.lastFinishedAt = Math.max(ledger.lastFinishedAt ?? 0, ts);
  if (!ledger.ended.includes(id)) ledger.ended = [...ledger.ended, id].slice(-MAX_ENDED_IDS);
  ledger.lastReportedAt = Math.max(ledger.lastReportedAt ?? 0, ts) || null;
}

/** Apply one Claude transcript record to the ledger. Pure over its inputs:
    the ledger passed in is copied, never mutated. */
export function foldBackgroundTaskRecord(ledger: BackgroundTaskLedger, record: RecordLike): BackgroundTaskLedger {
  const next: BackgroundTaskLedger = { ...ledger, running: { ...ledger.running }, taskStops: { ...ledger.taskStops } };
  const ts = recordTs(record);
  if (next.restartStopped && (isClaudePrompt(record)
    || record.type === "assistant" && record.isApiErrorMessage !== true && recordValue(record.message)?.model !== "<synthetic>")) {
    delete next.restartStopped;
  }
  if (record.type === "assistant") {
    for (const part of contentParts(record)) {
      if (part.type === "tool_use" && part.name === "ScheduleWakeup") {
        next.wakeup = null;
        next.wakeupClearedAt = ts;
      }
      if (part.type === "tool_use" && part.name === "TaskStop") {
        const callId = stringValue(part.id);
        const taskId = stringValue(recordValue(part.input)?.task_id);
        if (callId && taskId) {
          next.taskStops[callId] = taskId;
          const oldest = Object.keys(next.taskStops).slice(0, -MAX_TASK_STOP_IDS);
          for (const id of oldest) delete next.taskStops[id];
        }
      }
    }
    return next;
  }
  if (record.type === "attachment") {
    const attachment = recordValue(record.attachment);
    if (attachment?.type !== "queued_command") return next;
    const prompt = stringValue(attachment.prompt) ?? "";
    for (const notice of taskNotifications(prompt)) {
      if (notice.terminal) end(next, notice.id, ts, notice.finished);
    }
    const killed = killedBackgroundWork(prompt);
    for (const id of killed.ids) end(next, id, ts);
    if (killed.wakeup) { next.wakeup = null; next.wakeupClearedAt = ts; }
    return next;
  }
  if (record.type !== "user") return next;
  const parts = contentParts(record);
  if (parts.some((part) => part.type === "tool_result")) {
    const result = recordValue(record.toolUseResult);
    const toolResult = parts.find((part) => part.type === "tool_result");
    const stopCallId = stringValue(toolResult?.tool_use_id);
    const requestedStopId = stopCallId ? next.taskStops[stopCallId] ?? null : null;
    if (stopCallId) delete next.taskStops[stopCallId];
    const noTaskId = noTaskFoundId(toolResultText(record));
    const missingTask = requestedStopId === noTaskId ? noTaskId : null;
    if (!result) {
      if (missingTask) end(next, missingTask, ts);
      return next;
    }
    const backgroundId = stringValue(result.backgroundTaskId);
    const monitorId = stringValue(result.taskId);
    const stoppedId = stringValue(result.task_id);
    const scheduledFor = numberValue(result.scheduledFor);
    if (backgroundId && !next.ended.includes(backgroundId)) {
      next.running[backgroundId] = { id: backgroundId, kind: "command", startedAt: ts, expiresAt: null };
    } else if (monitorId && ("timeoutMs" in result || "persistent" in result) && !next.ended.includes(monitorId)) {
      const timeoutMs = numberValue(result.timeoutMs);
      next.running[monitorId] = {
        id: monitorId,
        kind: "monitor",
        startedAt: ts,
        expiresAt: result.persistent !== true && timeoutMs !== null ? ts + timeoutMs : null,
      };
    } else if (stoppedId && ("task_type" in result || /^Successfully stopped/.test(stringValue(result.message) ?? ""))) {
      end(next, stoppedId, ts);
    } else if (scheduledFor !== null) {
      next.wakeup = { id: `wakeup@${new Date(scheduledFor).toISOString()}`, kind: "wakeup", startedAt: ts, expiresAt: scheduledFor };
    }
    if (missingTask) end(next, missingTask, ts);
    return next;
  }
  const text = claudeUserText(recordValue(record.message)?.content);
  for (const notice of taskNotifications(text)) {
    if (notice.stopped && isClaudeTranscriptOnlyTaskNotice(record) && next.running[notice.id]?.kind === "command") {
      next.restartStopped = [...(next.restartStopped ?? []), backgroundTaskName(next.running[notice.id]!)].slice(-MAX_ENDED_IDS);
    }
    if (notice.terminal) end(next, notice.id, ts, notice.finished);
  }
  const killed = killedBackgroundWork(text);
  for (const id of killed.ids) end(next, id, ts);
  if (killed.wakeup) { next.wakeup = null; next.wakeupClearedAt = ts; }
  return next;
}

export function foldBackgroundTaskRecords(ledger: BackgroundTaskLedger, records: readonly RecordLike[]): BackgroundTaskLedger {
  return records.reduce(foldBackgroundTaskRecord, ledger);
}

/** Everything the ledger holds open, oldest first, expired or not. */
export function heldBackgroundTasks(ledger: BackgroundTaskLedger): RunningBackgroundTask[] {
  const tasks = Object.values(ledger.running);
  if (ledger.wakeup) tasks.push(ledger.wakeup);
  return tasks.sort((left, right) => left.startedAt - right.startedAt);
}

/** The held tasks the harness has not itself ended by `nowMs`. */
export function liveBackgroundTasks(tasks: readonly RunningBackgroundTask[], nowMs: number): RunningBackgroundTask[] {
  return tasks.filter((task) => task.expiresAt === null || task.expiresAt > nowMs);
}

/** What the ledger still holds at `nowMs`, oldest first. */
export function pendingBackgroundTasks(ledger: BackgroundTaskLedger, nowMs: number): RunningBackgroundTask[] {
  return liveBackgroundTasks(heldBackgroundTasks(ledger), nowMs);
}

/** One line naming the held tasks, for a state detail or a refusal. */
export function describeBackgroundTasks(tasks: readonly RunningBackgroundTask[]): string {
  return tasks.map((task) => task.kind === "wakeup"
    ? `a wakeup scheduled for ${new Date(task.expiresAt ?? 0).toISOString()}`
    : `${task.kind === "monitor" ? "monitor" : "background task"} ${task.id}`).join(", ");
}

/** How long a stage or a review flow waits, silent, on background work its
    agent started before it parks naming it (#1441). An hour covers the longest
    re-invocation the harness schedules itself (a wakeup clamps at 3600 s) and a
    long bench or CI wait; parking earlier would lose the work the task is doing.
    A host that died writes nothing more, so this bound covers it too. */
export const BACKGROUND_TASK_WAIT_CEILING_MS = 60 * 60_000;
/** The bound on the whole wait, however often the agent answers in between:
    a persistent monitor over a source that keeps emitting, or a wakeup the
    agent keeps re-arming, never lets the silence bound run out. */
export const BACKGROUND_TASK_WAIT_LIMIT_MS = 4 * 60 * 60_000;
export const BACKGROUND_TASK_WAIT_DETAIL_PREFIX = "waiting: ";

/** A wait on background work, as the stage attempt or the flow records it.
    `openedAt` is when the wait began and bounds it as a whole; `since` is when
    the reader first saw the transcript silent at `silentSince` (its newest
    record) with the work out. `until` is when the wait parks if the work never
    reports: the earlier of the silence bound and the whole-wait bound. */
export type BackgroundWait = {
  openedAt: string;
  since: string;
  until: string;
  silentSince: number | null;
  tasks: Array<{ id: string; kind: RunningBackgroundTask["kind"] }>;
};

/**
 * One step of a bounded wait on live background work, shared by the pipeline
 * controller and review flows. Any new record (a monitor event the agent
 * answered, a new task) restarts the silence bound; nothing restarts the
 * whole-wait bound. `expired` names the bound that ran out, and `reason` is
 * the park reason naming the work; otherwise `detail` is the visible state
 * detail for the wait.
 */
export function stepBackgroundWait(
  prior: BackgroundWait | undefined | null,
  live: readonly RunningBackgroundTask[],
  silentSince: number | null,
  now: string,
  settlesOn: string,
): { wait: BackgroundWait; expired: false; detail: string } | { wait: BackgroundWait; expired: true; reason: string } {
  const since = prior && prior.silentSince === silentSince ? prior.since : now;
  const openedAt = prior?.openedAt ?? now;
  const silenceBound = Date.parse(since) + BACKGROUND_TASK_WAIT_CEILING_MS;
  const wholeBound = Date.parse(openedAt) + BACKGROUND_TASK_WAIT_LIMIT_MS;
  const until = new Date(Math.min(silenceBound, wholeBound)).toISOString();
  const named = describeBackgroundTasks(live);
  const wait: BackgroundWait = { openedAt, since, until, silentSince, tasks: live.map((task) => ({ id: task.id, kind: task.kind })) };
  if (Date.parse(now) >= Date.parse(until)) {
    return {
      wait,
      expired: true,
      reason: silenceBound <= wholeBound
        ? `waiting for ${named} exceeded ${BACKGROUND_TASK_WAIT_CEILING_MS / 60_000} min without a notification; the agent and its work were left running`
        : `waiting for ${named} exceeded ${BACKGROUND_TASK_WAIT_LIMIT_MS / 3_600_000} h in all without the work reporting; the agent and its work were left running`,
    };
  }
  return { wait, expired: false, detail: `${BACKGROUND_TASK_WAIT_DETAIL_PREFIX}${named}; ${settlesOn}, and parks at ${until} if it never does` };
}

/**
 * Does this conversation hold a running background task? The one predicate the
 * pipeline controller, `stage_report` and review flows share: the harness-
 * tracked work (see {@link RunningBackgroundTask}) a Claude transcript started
 * and has not yet heard the end of, as of `nowMs`. Empty for Codex.
 */
export function runningBackgroundTasks(
  records: readonly RecordLike[],
  engine: "claude" | "codex",
  nowMs: number,
): RunningBackgroundTask[] {
  if (engine !== "claude") return [];
  return pendingBackgroundTasks(foldBackgroundTaskRecords(emptyBackgroundTaskLedger(), records), nowMs);
}

/** Lines that can move the ledger; everything else is skipped unparsed. */
const RELEVANT_LINE = /backgroundTaskId|task-notification|"taskId"|"task_id"|scheduledFor|"ScheduleWakeup"|No task found with ID:|background work you started was still running/i;
const READ_CHUNK_BYTES = 1 << 20;
/** Longer than every word RELEVANT_LINE looks for. */
const RELEVANT_OVERLAP = 64;
const MAX_CACHED_TRANSCRIPTS = 256;

type CachedLedger = { dev: bigint; ino: bigint; offset: number; ledger: BackgroundTaskLedger };
const cache = new MeasuredCache<string, CachedLedger>("transcripts", "pipelines/backgroundTasks");

/**
 * The ledger of one whole transcript, read incrementally: a task started
 * hours of output ago is still in it, which the bounded tail the turn reader
 * uses cannot promise. Only complete lines are consumed; a replaced or
 * truncated file starts over. Null when the file cannot be read.
 */
export async function readBackgroundTaskLedger(transcriptPath: string, options: { maxBytes?: number } = {}): Promise<BackgroundTaskLedger | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(transcriptPath, "r");
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return null;
    const size = Number(stat.size);
    const existing = cache.get(transcriptPath);
    const reused = existing !== undefined && existing.dev === stat.dev && existing.ino === stat.ino && existing.offset <= size;
    const cached = reused ? existing : { dev: stat.dev, ino: stat.ino, offset: 0, ledger: emptyBackgroundTaskLedger() };
    // Bounded observers can use the existing incremental ledger, but never
    // start an unbounded cold history read to classify one current turn.
    let { offset, ledger } = cached;
    const through = Math.min(size, offset + Math.max(0, options.maxBytes ?? Infinity));
    let carry = Buffer.alloc(0);
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    while (offset < through) {
      const read = await handle.read(buffer, 0, Math.min(READ_CHUNK_BYTES, through - offset), offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
      /* Split on the newline byte, so a multi-byte character across a chunk
         boundary is decoded whole. */
      const pending = carry.length ? Buffer.concat([carry, buffer.subarray(0, read.bytesRead)]) : buffer.subarray(0, read.bytesRead);
      const lastNewline = pending.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        carry = Buffer.from(pending);
        continue;
      }
      for (const line of pending.subarray(0, lastNewline).toString("utf8").split("\n")) {
        if (!ledger.restartStopped && !RELEVANT_LINE.test(line)) continue;
        try {
          const record = JSON.parse(line) as unknown;
          if (record && typeof record === "object" && !Array.isArray(record)) ledger = foldBackgroundTaskRecord(ledger, record as RecordLike);
        } catch {
          /* A torn or foreign line moves nothing. */
        }
      }
      carry = Buffer.from(pending.subarray(lastNewline + 1));
    }
    /* The unterminated tail is read again once its line is complete. */
    const consumed = offset - carry.length;
    if (reused && ledger === cached.ledger) {
      cached.offset = consumed;
      cache.touch(transcriptPath);
    } else {
      cache.delete(transcriptPath);
      cache.set(transcriptPath, { dev: stat.dev, ino: stat.ino, offset: consumed, ledger });
      while (cache.size > MAX_CACHED_TRANSCRIPTS) cache.delete(cache.keys().next().value!);
    }
    return options.maxBytes === undefined || consumed === size ? ledger : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** B of the restart cut decision (docs/design/restart-cut-recognition.md):
    the work a transcript still holds, each named for the message that tells
    its agent the work went down with a restart. */
export type VerifiedBackgroundWork =
  | { state: "read"; names: string[]; restartStopped?: string[] }
  | { state: "unreadable"; reason: string };

interface PreviousBackgroundObservation { names: readonly string[]; observedAt: number }

function verifiedNames(ledger: BackgroundTaskLedger, now: number, previous?: PreviousBackgroundObservation): VerifiedBackgroundWork {
  const names = new Set(pendingBackgroundTasks(ledger, now).map(backgroundTaskName));
  if (!previous) return { state: "read", names: [...names], ...(ledger.restartStopped && { restartStopped: ledger.restartStopped }) };
  for (const name of previous.names) {
    if (names.has(name)) continue;
    if (name === WAKEUP_NAME) {
      const endedAt = Math.max(ledger.wakeup?.expiresAt ?? 0, ledger.wakeupClearedAt ?? 0);
      if (endedAt <= previous.observedAt || endedAt > now) names.add(name);
    } else {
      const id = /^(?:background task|monitor) (.+)$/.exec(name)?.[1];
      // A monitor still in the fold can have expired by its own deadline.
      const task = id && Object.hasOwn(ledger.running, id) ? ledger.running[id] : null;
      const expired = task?.kind === "monitor" && backgroundTaskName(task) === name
        && task.expiresAt !== null && task.expiresAt > previous.observedAt && task.expiresAt <= now;
      if (!id || (!ledger.ended.includes(id) && !expired)) names.add(name);
    }
  }
  return { state: "read", names: [...names] };
}

/** Strict background evidence owned by one bounded cache. Unchanged versions
 * read no payload. Append reads fold a bounded suffix after validating the old
 * boundary; replacement, truncation and same-size edits start a fresh fold.
 * Incomplete recovery and invalid records never prove absence of work. */
interface VerifiedBackgroundRow {
  version: fs.BigIntStats;
  offset: number;
  ledger: BackgroundTaskLedger;
  edge: Buffer;
  lastAccessMs: number;
  refusal?: string;
  /** Inside a record longer than one read budget that has named no background
      work so far: the last characters scanned, so a word split between two
      reads is still seen. */
  skipping?: string;
}
const verifiedVersion = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const INCOMPLETE_ROW_IDLE_TTL_MS = 5 * 60_000;
const RECOVERY_PENDING = "background transcript recovery is pending";
const RECOVERY_PENDING_CAPACITY = "background transcript recovery is pending cache capacity";
export class VerifiedBackgroundWorkCache {
  private readonly rows = new Map<string, VerifiedBackgroundRow>();
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly capacity = 64, private readonly budget = 4 * 1024 * 1024) {}
  async acquire(transcriptPath: string, nowMs: number, previous?: PreviousBackgroundObservation): Promise<VerifiedBackgroundWork> {
    // Serialize a file's incremental cursor, while unrelated files progress.
    while (this.pending.has(transcriptPath)) await this.pending.get(transcriptPath);
    if (this.pending.size >= this.capacity) return { state: "unreadable", reason: "background read concurrency exceeds its bound" };
    let release!: () => void;
    this.pending.set(transcriptPath, new Promise<void>(resolve => { release = resolve; }));
    try { return await this.read(transcriptPath, nowMs, previous); }
    finally { this.pending.delete(transcriptPath); release(); }
  }
  private async read(transcriptPath: string, nowMs: number, previous?: PreviousBackgroundObservation): Promise<VerifiedBackgroundWork> {
    let handle: fs.promises.FileHandle | null = null;
    const refused = (reason: string): VerifiedBackgroundWork => ({ state: "unreadable", reason });
    try {
      handle = await fs.promises.open(transcriptPath, "r");
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) return refused("the transcript is no regular file");
      const size = Number(before.size);
      let cached = this.rows.get(transcriptPath);
      if (!cached && this.rows.size >= this.capacity) {
        // Recovery rows carry the only in-memory ledger/cursor for their
        // transcript version. Never evict one before it reaches EOF: doing so
        // lets a lexically early set of large files starve every later file.
        // A completed row is a safe LRU victim. A missing artifact has no
        // reader left to resume it, and an unvisited cursor expires after a
        // bounded idle window; active readers refresh lastAccessMs below.
        // This keeps abandoned recovery from permanently owning a slot.
        const completed = [...this.rows].find(([key, row]) => !this.pending.has(key)
          && (Boolean(row.refusal) || row.offset >= Number(row.version.size)));
        if (completed) this.rows.delete(completed[0]);
        else {
          let abandoned: string | undefined;
          for (const [key, row] of this.rows) {
            if (this.pending.has(key)) continue;
            let missing = false;
            try { await fs.promises.stat(key); }
            catch (error) { missing = (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR"; }
            // Recheck identity after stat: another request may have replaced
            // this cursor while the filesystem call was pending.
            if (this.pending.has(key) || this.rows.get(key) !== row) continue;
            if (missing || nowMs - row.lastAccessMs >= INCOMPLETE_ROW_IDLE_TTL_MS) { abandoned = key; break; }
          }
          if (!abandoned) return refused(RECOVERY_PENDING_CAPACITY);
          this.rows.delete(abandoned);
        }
      }
      const same = cached && verifiedVersion(cached.version) === verifiedVersion(before);
      const stable = async () => {
        const [after, named] = await Promise.all([handle!.stat({ bigint: true }), fs.promises.stat(transcriptPath, { bigint: true })]);
        return [after, named].every(stat => verifiedVersion(stat) === verifiedVersion(before));
      };
      if (same && (cached!.refusal || cached!.offset === size)) {
        if (!await stable()) return refused("the transcript changed under the read");
        cached!.lastAccessMs = nowMs;
        this.rows.delete(transcriptPath); this.rows.set(transcriptPath, cached!);
        return cached!.refusal ? refused(cached!.refusal)
          : verifiedNames(cached!.ledger, nowMs, previous);
      }
      if (!same && cached) {
        if (cached.version.dev !== before.dev || cached.version.ino !== before.ino
          || size <= Number(cached.version.size) || cached.refusal) cached = undefined;
        else {
          const edge = Buffer.alloc(cached.edge.length);
          const read = await handle.read(edge, 0, edge.length, cached.offset - edge.length);
          if (read.bytesRead !== edge.length || !edge.equals(cached.edge)) cached = undefined;
        }
      }
      let ledger = cached?.ledger ?? emptyBackgroundTaskLedger();
      let offset = cached?.offset ?? 0;
      const through = Math.min(size, offset + this.budget);
      let carry = Buffer.alloc(0);
      const buffer = Buffer.alloc(READ_CHUNK_BYTES);
      let refusal: string | undefined;
      let skipping = cached?.skipping;
      const oversized = "the transcript record exceeds the background read budget";
      while (offset < through && !refusal) {
        const read = await handle.read(buffer, 0, Math.min(READ_CHUNK_BYTES, through - offset), offset);
        if (read.bytesRead === 0) return refused("the transcript shrank under the read");
        offset += read.bytesRead;
        let chunk = buffer.subarray(0, read.bytesRead);
        if (skipping !== undefined) {
          const end = chunk.indexOf(0x0a);
          const scanned: string = skipping + (end < 0 ? chunk : chunk.subarray(0, end)).toString("latin1");
          if (RELEVANT_LINE.test(scanned)) { refusal = oversized; break; }
          if (end < 0) { skipping = scanned.slice(-RELEVANT_OVERLAP); continue; }
          skipping = undefined;
          chunk = chunk.subarray(end + 1);
        }
        const pending = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        const lastNewline = pending.lastIndexOf(0x0a);
        if (lastNewline < 0) { carry = Buffer.from(pending); continue; }
        for (const line of new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(0, lastNewline)).split("\n")) {
          if (!ledger.restartStopped && !RELEVANT_LINE.test(line)) continue;
          let record: unknown;
          try { record = JSON.parse(line); }
          catch { refusal = "the transcript holds a background work record that is not JSON"; break; }
          if (!record || typeof record !== "object" || Array.isArray(record)) {
            refusal = "the transcript holds a background work record that is no object"; break;
          }
          ledger = foldBackgroundTaskRecord(ledger, record as RecordLike);
          if (Object.keys(ledger.running).length > 1024 || JSON.stringify(ledger).length > 128 * 1024) {
            ledger = emptyBackgroundTaskLedger();
            refusal = "the background work summary exceeds its bound"; break;
          }
        }
        carry = Buffer.from(pending.subarray(lastNewline + 1));
      }
      offset -= carry.length;
      if ((carry.length || skipping !== undefined) && through === size) refusal ??= "the transcript ends on an unterminated record";
      if (offset === (cached?.offset ?? 0) && through < size && !refusal) {
        /* One record fills the whole budget. An engine writes such records for
           its own use (a request body with images), and one that names no
           background work moves no ledger, whatever its length: it is scanned
           to its end and passed over, as a short one is. */
        const scanned = carry.toString("latin1");
        if (RELEVANT_LINE.test(scanned)) refusal = oversized;
        else { skipping = scanned.slice(-RELEVANT_OVERLAP); offset += carry.length; }
      }
      const edge = Buffer.alloc(Math.min(256, offset));
      if (edge.length) {
        const read = await handle.read(edge, 0, edge.length, offset - edge.length);
        if (read.bytesRead !== edge.length) return refused("the transcript shrank under the read");
      }
      if (!await stable()) return refused("the transcript changed under the read");
      this.rows.delete(transcriptPath);
      this.rows.set(transcriptPath, { version: before, offset, ledger, edge, lastAccessMs: nowMs, ...(refusal ? { refusal } : {}), ...(skipping !== undefined ? { skipping } : {}) });
      return refusal ? refused(refusal) : offset < size ? refused(RECOVERY_PENDING)
        : verifiedNames(ledger, nowMs, previous);
    } catch (error) {
      return refused(`the transcript could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
    } finally { await handle?.close().catch(() => {}); }
  }
}
const verifiedCache = new VerifiedBackgroundWorkCache();
export async function verifiedBackgroundWork(transcriptPath: string, nowMs: number, previous?: PreviousBackgroundObservation): Promise<VerifiedBackgroundWork> {
  return verifiedCache.acquire(transcriptPath, nowMs, previous);
}

/** The transcript is still being folded, or waits for a cache row to fold it
    in. Nothing is wrong with its records: reading on answers it. */
export function backgroundRecoveryPending(work: VerifiedBackgroundWork): boolean {
  return work.state === "unreadable" && (work.reason === RECOVERY_PENDING || work.reason === RECOVERY_PENDING_CAPACITY);
}

/* Readers that take one slice at a time can hold every row of the shared
   cache for as long as they keep returning. A whole fold has rows of its own,
   and gives each one up as soon as it reaches the end of the file. */
const wholeFoldCache = new VerifiedBackgroundWorkCache();

/** Folds a transcript to its end, slice by slice, within `budgetMs`. Each
    slice keeps the cache's own read budget and gives the loop a turn before
    the next, so a transcript of any length costs the memory and the loop time
    one slice does. Out of budget it answers the pending refusal, and the next
    call goes on from there. */
export async function verifiedBackgroundWorkWhole(
  transcriptPath: string,
  nowMs: number,
  options: { budgetMs?: number; assertActive?: () => void; read?: typeof verifiedBackgroundWork } = {},
): Promise<VerifiedBackgroundWork> {
  const read = options.read ?? ((file, at) => wholeFoldCache.acquire(file, at));
  const until = performance.now() + (options.budgetMs ?? Infinity);
  for (;;) {
    const work = await read(transcriptPath, nowMs);
    /* A full cache is another reader's to empty; waiting on it here would
       spend the budget without folding anything. */
    if (work.state === "read" || work.reason !== RECOVERY_PENDING || performance.now() >= until) return work;
    await yieldToRuntime();
    options.assertActive?.();
  }
}
