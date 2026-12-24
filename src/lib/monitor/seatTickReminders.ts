import { redactMonitorText } from "./redact";
import type { OverdueTaskCursor } from "@/lib/state/sqliteStateStore";
import { createHash } from "node:crypto";
import { LANE_STUCK_AFTER_MS } from "@/lib/pipelines/laneMovement";
import { pauseReminderDue } from "@/lib/pipelines/pauseReminder";
import { TASK_DUE_LIMIT_MOVE, TASK_DUE_STEP_MOVE } from "@/lib/tasks/dueStep";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { SeatTickCheckInput, SeatTickItem, SeatTickTaskInput, SeatTickPipelineInput, SeatTickTaskPage, SeatTickLanePage } from "./types";

export const SEAT_REMINDER_AFTER_MS = 60 * 60_000;
export const SEAT_REMINDER_REPEAT_MS = 24 * SEAT_REMINDER_AFTER_MS;
/** A lane standing longer than this is summed up in the daily summary item. */
export const SEAT_STOPPED_SUMMARY_AFTER_MS = SEAT_REMINDER_REPEAT_MS;
/** The summary names this many lanes and counts the rest. */
const STOPPED_SUMMARY_NAMED = 8;
const STOPPED_PAGE_ROWS = 10;
const STOPPED_PAGE_CHARS = 1_800;
const PREFIX = "reminder:";
export const SEAT_TASK_REPEAT_KEY = `${PREFIX}seat-task-repeat`;

/** The existing delivered-item ledger owns these stamps, including after restart. */
export function reminderDeliveredVersion(version: string, receivedAt: number): string {
  const [key, , ...metadata] = version.split("@");
  return version.startsWith(PREFIX) ? [key, receivedAt, ...metadata].join("@") : version;
}

export function isReminderVersion(version: string): boolean { return version.startsWith(PREFIX); }

export function recentReminderVersion(version: string, now: number): boolean {
  if (!isReminderVersion(version)) return false;
  const stamp = Number(version.split("@")[1]);
  return Number.isFinite(stamp) && now - stamp < SEAT_REMINDER_REPEAT_MS;
}

/** Recover delivered service task keys before selecting the next page.
 * Unstarted rows answer `t:<id>`. An elapsed hold answers `t:<id>:<until ms>`,
 * so a renewed hold that elapses again is a new reminder. */
export function shownLegatusWaitingTasks(versions: readonly string[], now: number, kind: "task" | "waiting"): string[] {
  return versions.flatMap(version => {
    if (!version.startsWith(`${PREFIX}${kind}:`) || !recentReminderVersion(version, now)) return [];
    const [key = "", , encoded] = version.split("@");
    const id = encoded && Buffer.from(encoded, "base64url").toString();
    if (!id) return [];
    const base = taskKey(id, kind);
    if (kind === "task") return key === base ? [`t:${id}`] : [];
    const deadline = key.startsWith(`${base}:`) ? key.slice(base.length + 1) : "";
    return /^-?\d+$/.test(deadline) ? [`t:${id}:${deadline}`] : [];
  });
}

export function pauseReminderReady(pipeline: SeatTickPipelineInput, now: number): boolean {
  if (!pipeline.pausedBy || pipeline.pausedBy === "operator" || pipeline.state === "terminal") return false;
  return pauseReminderDue(pipeline.pause, pipeline.pausedAt ?? pipeline.updatedAt, now, pipeline.pauseConditionMet);
}

export function taskHasBlocker(task: SeatTickTaskInput, now: number): boolean {
  const hold = task.hold;
  return !!hold && hold.kind !== "unstated" && !!hold.note.trim()
    && (!hold.until || !Number.isFinite(Date.parse(hold.until)) || Date.parse(hold.until) > now);
}

export function taskIsOverdue(task: SeatTickTaskInput, now: number): boolean {
  return task.status !== "done" && !task.runsOn && !!task.dueAt && Date.parse(task.dueAt) <= now
    && !(task.hold?.until && Date.parse(task.hold.until) > now);
}

function age(ms: number): string {
  const hours = Math.max(0, Math.floor(ms / SEAT_REMINDER_AFTER_MS));
  return hours >= 24 ? `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}` : `${hours}h`;
}

/** What the next move of a task that has already slipped `moved` times has to
    carry (`taskDuePatch`). */
function dueMoveAdvice(moved: number): string {
  if (moved + 1 >= TASK_DUE_LIMIT_MOVE) return ": the date cannot move again; finish the task or close it";
  if (moved + 1 >= TASK_DUE_STEP_MOVE) return ": the next move needs a dueStep (launch, merge or close)";
  return "";
}

function stoppedKey(pipeline: SeatTickPipelineInput): string {
  return `${PREFIX}stopped:${createHash("sha256").update(JSON.stringify([pipeline.id, pipeline.stopped!.since])).digest("hex")}`;
}

function pauseKey(pipeline: SeatTickPipelineInput): string {
  const since = pipeline.pausedAt ?? pipeline.updatedAt;
  return `${PREFIX}pause:${createHash("sha256").update(`${pipeline.id}:${pipeline.pauseGeneration ?? since ?? "legacy"}`).digest("hex")}`;
}

/** The latest of the delivered stamps given, or undefined when there is none. */
function latestStamp(...stamps: (number | undefined)[]): number | undefined {
  const known = stamps.filter((stamp): stamp is number => stamp !== undefined);
  return known.length ? Math.max(...known) : undefined;
}

/** The newest delivered stamp of each reminder key. */
export function reminderStamps(versions: readonly string[]): Map<string, number> {
  const shown = new Map<string, number>();
  for (const version of versions) {
    if (!isReminderVersion(version)) continue;
    const [key, stamp] = version.split("@");
    if (Number.isFinite(Number(stamp))) shown.set(key!, Number(stamp));
  }
  return shown;
}

/** The lanes that have stood stopped past the stuck bound, oldest first. */
function stuckLanes(input: SeatTickCheckInput): { pipeline: SeatTickPipelineInput; since: number }[] {
  return input.pipelines.flatMap(pipeline => {
    const since = Date.parse(pipeline.stopped?.since ?? "");
    return pipeline.state !== "terminal" && Number.isFinite(since) && input.now - since > LANE_STUCK_AFTER_MS ? [{ pipeline, since }] : [];
  }).sort((a, b) => a.since - b.since || a.pipeline.id.localeCompare(b.pipeline.id));
}

function overdueReminderKey(id: string, dueAt: string): string {
  return `${PREFIX}overdue:${createHash("sha256").update(JSON.stringify([id, new Date(dueAt).toISOString()])).digest("hex")}`;
}

/** Credits share the exact rendered bullet with the hashed reminder version.
 * Only delivery records them, so selection cannot skip an unseen task. */
function overdueDateVersion(id: string, dueAt: string, now: number): string {
  return `${PREFIX}overdue-date:${Buffer.from(JSON.stringify([id, Date.parse(dueAt)])).toString("base64url")}@${now}`;
}

/** Recent credits suppress repeats. Historical credits keep the discovery
 * head for unseen dates while the cursor drains older daily repeats. */
export function shownOverdueDates(versions: readonly string[], now: number, includeExpired = false): string[] {
  return versions.flatMap(version => {
    if (!version.startsWith(`${PREFIX}overdue-date:`) || !includeExpired && !recentReminderVersion(version, now)) return [];
    const stamp = version.split("@")[1];
    if (!stamp || !Number.isFinite(Number(stamp))) return [];
    try {
      const pair: unknown = JSON.parse(Buffer.from(version.split("@")[0]!.slice(`${PREFIX}overdue-date:`.length), "base64url").toString());
      return Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && Number.isFinite(pair[1])
        ? [`t:${pair[0]}:${pair[1]}`] : [];
    } catch { return []; }
  });
}

/** One recent cursor, replaced only by a complete delivered sweep bullet. */
export function overdueSweepCursor(versions: readonly string[], now: number): OverdueTaskCursor | null {
  for (const version of [...versions].reverse()) {
    if (!version.startsWith(`${PREFIX}overdue-sweep@`) || !recentReminderVersion(version, now)) continue;
    try {
      const value: unknown = JSON.parse(Buffer.from(version.split("@")[2] ?? "", "base64url").toString());
      if (Array.isArray(value) && value.length === 3 && [0, 1, 2].includes(value[0]) && Number.isFinite(value[1]) && typeof value[2] === "string") return [value[0], value[1], value[2]];
    } catch { /* Malformed metadata grants no cursor. */ }
  }
  return null;
}

type WaitingCursor = readonly [number, number, string];
function waitingSweep(versions: readonly string[]): { cursor: WaitingCursor; version: string } | null {
  for (const version of [...versions].reverse()) {
    if (!version.startsWith(`${PREFIX}waiting-sweep@`) || version.length > 16_384) continue;
    try {
      const parts = version.split("@");
      if (parts.length !== 3 || !parts[1] || !Number.isFinite(Number(parts[1]))) continue;
      const value: unknown = JSON.parse(Buffer.from(parts[2] ?? "", "base64url").toString());
      if (Array.isArray(value) && value.length === 3 && [0, 1, 2].includes(value[0]) && Number.isFinite(value[1]) && typeof value[2] === "string" && value[2].length > 0 && value[2].length <= 1500) return { cursor: value as unknown as WaitingCursor, version };
    } catch { /* Malformed metadata grants no position. */ }
  }
  return null;
}
/** One bounded position survives ordinary history eviction and daily expiry. */
export const retainedWaitingSweepVersion = (versions: readonly string[]): string | undefined => waitingSweep(versions)?.version;
export function elapsedHoldCursor(versions: readonly string[]): readonly [number, string] | null {
  const cursor = waitingSweep(versions)?.cursor;
  return cursor?.[0] === 0 ? [cursor[1], `t:${cursor[2]}`] : null;
}
const compareWaiting = (a: WaitingCursor, b: WaitingCursor) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]);

/** One lookup per check over the already bounded delivered agenda. */
export function seatTickReminders(input: SeatTickCheckInput): SeatTickItem[] {
  const shown = reminderStamps(input.state.itemsShown ?? []);
  const items: { dueAt: number; item: SeatTickItem }[] = [];
  const overdueItems: SeatTickItem[] = [];
  const overdue = (input.overdueTasks ?? []).filter(task => taskIsOverdue(task, input.now));
  const overdueIds = new Set(overdue.map(task => task.id));
  const priority = (task: SeatTickTaskInput) => task.priority === "high" ? 0 : task.priority === "low" ? 2 : 1;
  for (const task of [...overdue].sort((a, b) => priority(a) - priority(b) || Date.parse(a.dueAt!) - Date.parse(b.dueAt!) || a.id.localeCompare(b.id))) {
    const key = overdueReminderKey(task.id, task.dueAt!);
    const last = shown.get(key);
    if (last !== undefined && input.now - last < SEAT_REMINDER_REPEAT_MS) continue;
    const history = task.dueHistory;
    const moved = history?.slips ?? 0;
    const first = new Date(history?.firstAt ?? task.dueAt!).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const action = dueMoveAdvice(moved);
    const opened = Date.parse(task.createdAt ?? task.waitingSince ?? task.updatedAt ?? "");
    overdueItems.push({
      kind: "task", reminderKind: "overdue", id: task.id, occurredAt: task.dueAt,
      itemVersion: `${key}@${input.now}`,
      creditVersions: [overdueDateVersion(task.id, task.dueAt!, input.now),
        ...(task.overdueSweep ? [`${PREFIX}overdue-sweep@${input.now}@${task.overdueSweep}`] : [])],
      label: `overdue ${age(input.now - Date.parse(task.dueAt!))} · open ${Number.isFinite(opened) ? age(input.now - opened) : "unknown"} · ${task.priority ?? "normal"} · moved ${moved}×${action} (first due ${first}) · ${task.owned ? "lane running" : "no lane"} — ${task.title}`,
    });
  }
  for (const task of input.tasks) {
    if (overdueIds.has(task.id) || taskIsOverdue(task, input.now)) continue;
    if (!task.accepted || !["inbox", "assigned"].includes(task.status) || task.owned || task.runsOn || task.hold) continue;
    const since = Date.parse(task.waitingSince ?? task.updatedAt ?? "");
    if (!Number.isFinite(since) || input.now - since < SEAT_REMINDER_AFTER_MS) continue;
    const key = `${PREFIX}task:${createHash("sha256").update(task.id).digest("hex")}`;
    const last = shown.get(key);
    if (last !== undefined && input.now - last < SEAT_REMINDER_REPEAT_MS) continue;
    const metadata = isLegatusProject(input.project) ? `@${Buffer.from(task.id).toString("base64url")}` : "";
    items.push({ dueAt: last === undefined ? since : Math.max(since, last + SEAT_REMINDER_REPEAT_MS), item: {
      kind: "task", reminderKind: "task", id: task.id, occurredAt: new Date(since).toISOString(),
      itemVersion: `${key}@${input.now}${metadata}`,
      label: `Accepted work, no open lane; waited ${Math.floor((input.now - since) / SEAT_REMINDER_AFTER_MS)}h — ${task.title}` } });
  }
  for (const pipeline of input.pipelines) {
    if (!pauseReminderReady(pipeline, input.now)) continue;
    const since = pipeline.pausedAt ?? pipeline.updatedAt;
    const key = pauseKey(pipeline);
    /* A stopped row names this lane too, so its showing counts here. A met resume
       condition is news of its own: only a showing from after the date passed
       carried it, and an account's recovery has no date to compare with. */
    const condition = pipeline.pause?.resumeCondition;
    const carriedFrom = condition?.kind === "date" ? Date.parse(condition.at) : condition ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    const row = pipeline.stopped ? shown.get(stoppedKey(pipeline)) : undefined;
    const last = latestStamp(shown.get(key), row !== undefined && row >= carriedFrom ? row : undefined);
    if (last !== undefined && input.now - last < SEAT_REMINDER_REPEAT_MS) continue;
    const parsed = Date.parse(since ?? "");
    const firstDue = Number.isFinite(parsed) ? parsed : input.now;
    const waiting = input.pauseWaitingTasks?.[pipeline.id] ?? [];
    const taskLine = waiting.length ? `Waiting task(s) ${waiting.map(id => `\`${id}\``).join(", ")}: re-send or clear their holds when you resolve the pause. ` : "";
    const stoppedSince = Date.parse(pipeline.stopped?.since ?? "");
    const stoppedFor = Number.isFinite(stoppedSince) ? `; stopped ${age(input.now - stoppedSince)}` : "";
    items.push({ dueAt: last === undefined ? firstDue : Math.max(firstDue, last + SEAT_REMINDER_REPEAT_MS), item: {
      kind: "pipeline", reminderKind: "pause", id: pipeline.id, occurredAt: since,
      itemVersion: `${key}@${input.now}`,
      /* One showing of this lane also pays its stopped-age re-raise. */
      ...(pipeline.stopped ? { creditVersions: [`${stoppedKey(pipeline)}@${input.now}`] } : {}),
      label: taskLine + `${pipeline.title} — paused; reason: ${pipeline.pause?.reason ?? "not recorded"}; ${pipeline.pause?.resumeCondition ? "resume condition is met" : "no resume condition recorded; review the pause"}; use pipeline_action resume when ready${stoppedFor}` } });
  }
  return [...overdueItems, ...items.sort((a, b) => a.dueAt - b.dueAt || a.item.id.localeCompare(b.item.id) || a.item.kind.localeCompare(b.item.kind))
    .map(entry => entry.item)];
}

const singleLine = (text: string, max: number) => redactMonitorText(text).replace(/\s+/g, " ").slice(0, max);
export const taskKey = (id: string, kind: "task" | "waiting" | "seat-ask") => `${PREFIX}${kind}:${createHash("sha256").update(id).digest("hex")}`;

/** The delivered reminder ledger is the page cursor. No selection earns credit. */
export function seatTickTaskPage(input: SeatTickCheckInput, legacy: readonly SeatTickTaskInput[] = []): SeatTickTaskPage | undefined {
  const fresh = { ...input, state: { ...input.state, itemsShown: [] } };
  const all = seatTickReminders(fresh).filter(item => item.kind === "task");
  const tasks = new Map([...input.tasks, ...(input.overdueTasks ?? [])].map(task => [task.id, task]));
  const used = new Set(all.map(item => item.id));
  for (const task of legacy) {
    if (used.has(task.id) || task.status === "blocked" || task.hold) continue;
    used.add(task.id);
    all.push({ kind: "task", reminderKind: "task", id: task.id, label: task.title, itemVersion: `${taskKey(task.id, "task")}@${input.now}` });
  }
  const carried = new Set((input.workerAsks ?? []).flatMap(ask => ask.waitingTaskIds ?? []));
  for (const ids of Object.values(input.pauseWaitingTasks ?? {})) for (const id of ids) carried.add(id);
  const waiting = input.tasks.filter(task => !used.has(task.id) && !carried.has(task.id) && !taskIsOverdue(task, input.now) && task.status !== "done" && !task.owned && !task.runsOn && (task.status === "blocked" || !!task.hold));
  const rank = (task: SeatTickTaskInput) => task.hold?.until && Date.parse(task.hold.until) <= input.now ? 0 : !taskHasBlocker(task, input.now) ? 1 : 2;
  const position = (task: SeatTickTaskInput): WaitingCursor => [rank(task), Date.parse(task.hold?.since ?? task.waitingSince ?? task.updatedAt ?? "") || 0, task.id];
  waiting.sort((a, b) => compareWaiting(position(a), position(b)));
  const cursor = waitingSweep(input.state.itemsShown ?? [])?.cursor;
  const ordered = cursor ? [...waiting.filter(task => compareWaiting(position(task), cursor) > 0), ...waiting.filter(task => compareWaiting(position(task), cursor) <= 0)] : waiting;
  for (const task of ordered) {
    // A row composed before expiry can land afterwards. Credit the state the
    // seat actually saw, with a separate reminder for each elapsed deadline.
    const until = Date.parse(task.hold?.until ?? "");
    const deadline = until <= input.now ? `:${until}` : "";
    const key = taskKey(task.id, "waiting");
    // A service-task row carries its id so the bounded read can skip it.
    const metadata = isLegatusProject(input.project) ? `@${Buffer.from(task.id).toString("base64url")}` : "";
    all.push({ kind: "task", reminderKind: "waiting", id: task.id, label: task.title,
      itemVersion: `${key}${deadline}@${input.now}${metadata}`,
      // Showing an expiry also counts as today's reminder if the hold is renewed.
      ...(deadline ? { creditVersions: [`${key}@${input.now}`] } : {}) });
  }
  const knownOverdue = [...tasks.values()].filter(task => taskIsOverdue(task, input.now));
  if (!all.length && !knownOverdue.length) return undefined;
  const shown = new Set((input.state.itemsShown ?? []).filter(version => recentReminderVersion(version, input.now)).map(version => version.split("@")[0]));
  const lastShown = new Map((input.state.itemsShown ?? []).map(version => [version.split("@")[0]!, Number(version.split("@")[1])]));
  const owedAt = (item: SeatTickItem) => {
    const task = tasks.get(item.id)!;
    const since = Date.parse(task.waitingSince ?? task.updatedAt ?? "") || 0;
    const stamp = lastShown.get(item.itemVersion!.split("@")[0]!);
    return stamp !== undefined && Number.isFinite(stamp) ? Math.max(since, stamp + SEAT_REMINDER_REPEAT_MS) : since;
  };
  const rowClass = (item: SeatTickItem) => item.reminderKind === "overdue" ? 0 : item.reminderKind === "task" ? 1 : 2;
  const due = all.filter(item => !shown.has(item.itemVersion!.split("@")[0])).sort((a, b) =>
    rowClass(a) - rowClass(b) || (a.reminderKind === "task" ? owedAt(a) - owedAt(b) || a.id.localeCompare(b.id) : 0));
  // A recurring overdue/unstarted backlog must not occupy every page forever.
  // Reserve one waiting slot per delivered page; its sweep cursor is still
  // credited only when that row survives rendering and delivery.
  const waitingIndex = due.findIndex(item => item.reminderKind === "waiting");
  if (waitingIndex > 0) due.unshift(...due.splice(waitingIndex, 1));
  const counts = (kind: SeatTickItem["reminderKind"]) => all.filter(item => item.reminderKind === kind).length;
  const rows: SeatTickTaskPage["rows"] = [];
  let length = 0;
  for (const item of due) {
    const task = tasks.get(item.id)!;
    const hold = task.hold;
    const since = Date.parse(hold?.since ?? task.waitingSince ?? task.updatedAt ?? "");
    const holdText = !hold ? "none" : `${hold.until && Date.parse(hold.until) <= input.now ? `lapsed ${hold.until.slice(0, 10)} ` : ""}${hold.kind} by ${hold.by}${hold.until ? ` until ${hold.until.slice(0, 10)}` : hold.since ? ` since ${hold.since.slice(0, 10)}` : ""}: ${singleLine(hold.note, 90)}`;
    const meta = item.reminderKind === "overdue"
      ? `overdue ${age(input.now - Date.parse(task.dueAt!))} | ${task.priority ?? "normal"} · moved ${task.dueHistory?.slips ?? 0}× · ${task.owned ? "lane running" : "no lane"}`
      : `${item.reminderKind === "waiting" ? "waiting" : "unstarted"} ${Number.isFinite(since) ? age(input.now - since) : "age unknown"}`;
    const line = `- ${task.id} | ${meta} | due ${task.dueAt?.slice(0, 10) ?? "none"} | hold: ${holdText} | ${singleLine(task.title, 70)}`;
    if (rows.length === 10 || length + line.length + 1 > 1500) break; // 300 reserved for counts and the read command
    if (item.reminderKind === "waiting") item.creditVersions = [...(item.creditVersions ?? []), `${PREFIX}waiting-sweep@${input.now}@${Buffer.from(JSON.stringify(position(task))).toString("base64url")}`];
    rows.push({ item, line });
    length += line.length + 1;
  }
  const namedOverdue = knownOverdue.filter(task => shown.has(overdueReminderKey(task.id, task.dueAt!))).length;
  const other = all.filter(item => item.reminderKind !== "overdue");
  const namedOther = other.filter(item => shown.has(item.itemVersion!.split("@")[0])).length;
  const named = namedOverdue + namedOther;
  const pending = knownOverdue.length + other.length - named;
  const header = `Tasks: overdue ${knownOverdue.length}${(input.overdueTasks?.length ?? 0) >= 51 ? "+" : ""}, unstarted ${counts("task")}, waiting ${counts("waiting")}. This page: ${rows.length}. Not yet named in the last 24 h: ${Math.max(0, pending - rows.length)} more, on later wakes. Named in the last 24 h: ${named}. get_task <id> reads a task in full.`;
  return { lines: [header, ...rows.map(row => row.line)], rows, due: due.length };
}

/**
 * The stopped lanes a wake owes: each lane past the stuck bound once and then
 * daily, with its age and reason, as a bounded page, and one summary item a day
 * for those standing more than a day. The delivered-item ledger is the page
 * cursor, so a restart neither repeats nor forgets a showing, and no selection
 * earns credit. A lane a pause reminder is about to name is left to that line.
 */
export function seatTickStoppedLanes(input: SeatTickCheckInput, reminders: readonly SeatTickItem[]): { summary: SeatTickItem | null; page?: SeatTickLanePage } {
  const stuck = stuckLanes(input);
  if (!stuck.length) return { summary: null };
  const shown = reminderStamps(input.state.itemsShown ?? []);
  const recent = (last: number | undefined) => last !== undefined && input.now - last < SEAT_REMINDER_REPEAT_MS;
  /* A pause reminder names the lane too, so its showing counts for the row. */
  const lastNamed = (pipeline: SeatTickPipelineInput) => latestStamp(shown.get(stoppedKey(pipeline)),
    pipeline.stopped!.state === "paused" ? shown.get(pauseKey(pipeline)) : undefined);
  const long = stuck.filter(entry => input.now - entry.since > SEAT_STOPPED_SUMMARY_AFTER_MS);
  const summaryKey = `${PREFIX}stopped-summary:${createHash("sha256").update(input.project).digest("hex")}`;
  const summary: SeatTickItem | null = long.length && !recent(shown.get(summaryKey)) ? {
    kind: "signal", id: "stopped-lanes", reminderKind: "stopped", itemVersion: `${summaryKey}@${input.now}`,
    label: `${long.length} ${long.length === 1 ? "lane stands" : "lanes stand"} > 24 h, oldest first: ${long.slice(0, STOPPED_SUMMARY_NAMED)
      .map(({ pipeline, since }) => `${pipeline.id} (${pipeline.stopped!.state} ${age(input.now - since)})`).join("; ")}${long.length > STOPPED_SUMMARY_NAMED ? `; and ${long.length - STOPPED_SUMMARY_NAMED} more` : ""}`,
  } : null;

  const paused = new Set(reminders.flatMap(item => item.reminderKind === "pause" ? [item.id] : []));
  const owedAt = (entry: { pipeline: SeatTickPipelineInput; since: number }) =>
    Math.max(entry.since + LANE_STUCK_AFTER_MS, (lastNamed(entry.pipeline) ?? Number.NEGATIVE_INFINITY) + SEAT_REMINDER_REPEAT_MS);
  const due = stuck.filter(entry => !paused.has(entry.pipeline.id) && !recent(lastNamed(entry.pipeline)))
    .sort((a, b) => owedAt(a) - owedAt(b) || a.since - b.since || a.pipeline.id.localeCompare(b.pipeline.id));
  const rows: SeatTickLanePage["rows"] = [];
  let length = 0;
  for (const { pipeline, since } of due) {
    const label = `${pipeline.stopped!.state} ${age(input.now - since)} | ${singleLine(pipeline.stopped!.reason, 120)} | ${singleLine(pipeline.title, 70)}`;
    const line = `- ${pipeline.id} | ${label}`;
    if (rows.length === STOPPED_PAGE_ROWS || length + line.length + 1 > STOPPED_PAGE_CHARS) break;
    rows.push({ line, item: { kind: "pipeline", reminderKind: "stopped", id: pipeline.id, occurredAt: pipeline.stopped!.since,
      itemVersion: `${stoppedKey(pipeline)}@${input.now}`, label } });
    length += line.length + 1;
  }
  if (!rows.length) return { summary };
  const header = `Stopped lanes: ${stuck.length} stopped over 6 h. This page: ${rows.length}, ${due.length - rows.length} more on later wakes. Answer, retry, resume or close each one, or record why it waits; get_pipeline <id> reads it.`;
  return { summary, page: { lines: [header, ...rows.map(row => row.line)], rows, due: due.length } };
}
