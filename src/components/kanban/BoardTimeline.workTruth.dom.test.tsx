import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { TranscriptWork } from "@/lib/board/attemptWork";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import { groupKey, type TimelinePreference } from "./boardTimelineStore";
import type { WorkBatchAnswer, WorkBatchRequest, WorkLoader } from "./useAttemptWork";

/* The chart rendered by React over invented tasks, lanes and scripted work reads: what is thick, what the
   start words say, how slips and lateness read, and where the day lines stand. No route and no state
   directory is touched; layout-dependent geometry has its own browser block. */

const dom = new Window({ url: "http://localhost/" });
Object.defineProperty(dom.HTMLElement.prototype, "animate", { configurable: true, writable: true, value: undefined });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { BoardTimeline } = await import("./BoardTimeline");
const { buildPipeline } = await import("@/lib/pipelines/store");
const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
const { translate } = await import("@/lib/i18n");

const roots: Root[] = [];
afterEach(() => { for (const root of roots.splice(0)) flushSync(() => root.unmount()); document.body.replaceChildren(); });

const HOUR = 3_600_000, MIN = 60_000;
const NOW = Date.parse("2026-11-28T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const settle = () => new Promise(resolve => setTimeout(resolve, 15));

function task(id: string, extra: Partial<BoardTask> = {}): BoardTask {
  return { id, project: "fixture", text: `Task ${id}`, status: "assigned", placement: "unplaced", assignments: [], createdAt: iso(NOW - 40 * HOUR), updatedAt: iso(NOW - HOUR),
    revision: `task-v1:00000000-0000-4000-8000-${"1".padStart(12, "0")}`, ...extra } as BoardTask;
}
const card = (owner: BoardTask, group: "working" | "needs-you" | "still") => ({ id: `task:${owner.id}`, project: "fixture", task: owner, working: group === "working" ? 1 : 0,
  workingSinceMs: group === "working" ? NOW - 20 * MIN : null, lastAgentWorkAtMs: NOW - 2 * HOUR, motion: { key: group === "needs-you" ? "needs-you" : "working" } }) as never;

interface AttemptSpec { n: number; from: number; to: number | null; conversationId: string }
/** A lane of one fix stage whose attempts ran in their own conversations. */
function lane(id: string, owner: BoardTask, attempts: AttemptSpec[], state: Pipeline["state"] = "paused"): Pipeline {
  const role = { roleId: "builder" as const };
  const resolved = resolvePipelineRole({ role, engine: "claude", model: null, effort: "high", access: "read-write" }, "run", pipelineRoleLookup);
  if (!resolved.role) throw new Error(resolved.error);
  const built = buildPipeline({ id, task: owner.text, project: "fixture", taskIds: [owner.id], repoDir: "/fixture", srcPath: null, srcConversationId: null,
    now: iso(NOW - 30 * HOUR), stages: [{ id: "fix", kind: "run", next: null, prompt: "Fix", role, effectiveRole: resolved.role }] });
  built.state = state;
  built.cursor = state === "running" ? { stageId: "fix", state: "running", input: null, activatedBy: null } : null;
  for (const spec of attempts) {
    built.runs[0]!.attempts.push({ n: spec.n, state: spec.to === null ? "running" : "passed", effectiveRole: resolved.role, launchId: null, conversationId: spec.conversationId, sessionId: null, agentPath: null,
      paneId: null, flowId: null, startedAt: iso(spec.from), completedAt: spec.to === null ? null : iso(spec.to), input: null, output: null, activatedBy: null, verdict: null, error: null });
  }
  return built;
}

const turns = (...windows: Array<[number, number | null]>): TranscriptWork => ({ windows, lastRecordAt: NOW - HOUR, complete: true });

function scripted(work: Record<string, TranscriptWork | null>, starts: Record<string, number | null> = {}) {
  const requests: WorkBatchRequest[] = [];
  const load: WorkLoader = async request => {
    requests.push({ identities: [...request.identities], taskIds: [...request.taskIds] });
    const answer: WorkBatchAnswer = { work: {}, tasks: {} };
    for (const identity of request.identities) answer.work[identity] = work[identity] ?? null;
    for (const taskId of request.taskIds) answer.tasks[taskId] = taskId in starts ? { firstStartedAtMs: starts[taskId] ?? null } : null;
    return answer;
  };
  return { load, requests };
}

function mount(props: { cards: unknown[]; pipelines: Pipeline[]; load: WorkLoader; preference?: Partial<TimelinePreference>; members?: Array<{ taskId: string; file: unknown }> }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const preference = (extra?: Partial<TimelinePreference>): TimelinePreference => ({ view: "timeline", hours: 24, expanded: {}, ...props.preference, ...extra });
  const render = (next: { cards?: unknown[]; pipelines?: Pipeline[]; preference?: Partial<TimelinePreference>; members?: Array<{ taskId: string; file: unknown }> } = {}) => flushSync(() => root.render(
    <BoardTimeline project="fixture" cards={(next.cards ?? props.cards) as never} pipelines={next.pipelines ?? props.pipelines} members={(next.members ?? props.members ?? []) as never} nowMs={NOW}
      preference={preference(next.preference)} onPreference={() => {}} loadWork={props.load} />));
  render();
  return { host, render };
}

const segments = (host: Element) => [...host.querySelectorAll<HTMLElement>("[data-timeline-segment]:not([data-timeline-tick])")].map(item => [Number(item.dataset.startMs), Number(item.dataset.endMs)] as const);

test("thick segments come only from the turn intervals of the transcript, never from the 25-hour lifecycle", async () => {
  const owner = task("t1");
  const from = NOW - 26 * HOUR, to = NOW - HOUR;
  const first = NOW - 20 * HOUR, second = NOW - 5 * HOUR;
  const work = scripted({ conversation_fix4: turns([first, first + 20 * MIN], [second, second + 20 * MIN]) });
  const { host } = mount({ cards: [card(owner, "working")], pipelines: [lane("l1", owner, [{ n: 4, from, to, conversationId: "conversation_fix4" }], "running")], load: work.load, preference: { hours: 72 } });
  // Until the first read answers the task row holds the thin line and no thick shape.
  expect(host.querySelectorAll("[data-timeline-line]")).toHaveLength(1);
  expect(segments(host)).toEqual([]);
  await settle();
  expect(segments(host)).toEqual([[first, first + 20 * MIN], [second, second + 20 * MIN]]);
  for (const [start, end] of segments(host)) expect(end - start).toBe(20 * MIN);
  expect(segments(host).some(([start, end]) => start <= from + MIN && end >= to - MIN)).toBe(false);
  // The title says the worked time first and the calendar span after it.
  const title = host.querySelector<HTMLElement>("[data-timeline-segment]")!.getAttribute("title")!;
  expect(title).toContain(translate("en", "timeline.worked" as never, { duration: "40m" } as never));
  expect(title).toContain(translate("en", "timeline.elapsed" as never, { duration: "1d" } as never).slice(0, 8));
});

test("an attempt whose transcript is unread, or holds no turn, stays on the thin line, and a standing overdue task is not drawn as work", async () => {
  const standing = task("standing", { dueAt: iso(NOW - 18 * HOUR - 6 * MIN), dueTz: "UTC" });
  const unread = task("unread");
  const work = scripted({ conversation_old: turns([NOW - 50 * HOUR, NOW - 49 * HOUR]), conversation_gone: null });
  const { host } = mount({
    cards: [card(standing, "needs-you"), card(unread, "working")],
    pipelines: [lane("l-standing", standing, [{ n: 1, from: NOW - 30 * HOUR, to: NOW - 6 * HOUR, conversationId: "conversation_old" }]),
      lane("l-unread", unread, [{ n: 1, from: NOW - 10 * HOUR, to: NOW - 2 * HOUR, conversationId: "conversation_gone" }], "running")],
    load: work.load, preference: { expanded: { [groupKey("needs-you")]: true } },
  });
  await settle();
  for (const id of ["standing", "unread"]) {
    const row = host.querySelector(`[data-timeline-task="${id}"]`)!;
    expect(row.querySelectorAll("[data-timeline-segment]:not([data-timeline-tick])")).toHaveLength(0);
    expect(row.querySelectorAll("[data-timeline-line]")).toHaveLength(1);
  }
});

test("the same chart reopened asks nothing again for a settled attempt, and a collapsed row still reads the attempts it draws", async () => {
  const owner = task("t2");
  const from = NOW - 9 * HOUR, to = NOW - 3 * HOUR;
  const work = scripted({ conversation_a: turns([from + HOUR, from + 2 * HOUR]) }, { t2: NOW - 30 * HOUR });
  const pipelines = [lane("l2", owner, [{ n: 1, from, to, conversationId: "conversation_a" }], "running")];
  const { host, render } = mount({ cards: [card(owner, "working")], pipelines, load: work.load });
  await settle();
  // A collapsed task needs no expansion for its thick segments: the read is for what the row draws.
  expect(work.requests.flatMap(request => request.identities)).toEqual(["conversation_a"]);
  expect(segments(host)).toEqual([[from + HOUR, from + 2 * HOUR]]);
  // Opening the task, and closing it again, repeat nothing: the attempt settled and its answer is kept.
  render({ preference: { expanded: { t2: true } } });
  await settle();
  render({ preference: { expanded: { t2: false } } });
  await settle();
  expect(work.requests.flatMap(request => request.identities)).toEqual(["conversation_a"]);
  expect(work.requests.flatMap(request => request.taskIds)).toEqual(["t2"]);
});

test("a stage row's lifecycle is the thin line, and the agent's turns are its only fill", async () => {
  const owner = task("t3");
  const from = NOW - 9 * HOUR, to = NOW - 3 * HOUR;
  const work = scripted({ conversation_a: turns([from + HOUR, from + 2 * HOUR]) });
  const { host } = mount({ cards: [card(owner, "working")], pipelines: [lane("l3", owner, [{ n: 1, from, to, conversationId: "conversation_a" }], "running")], load: work.load, preference: { expanded: { t3: true }, hours: 24 } });
  await settle();
  const bar = host.querySelector<HTMLElement>("[data-timeline-bar]")!;
  expect(bar.dataset.startMs).toBe(String(from));
  expect(bar.dataset.endMs).toBe(String(to));
  // The lifecycle element carries no outline box and no fill of its own; the stylesheet draws the 2 px line (a browser case measures it).
  expect(bar.style.background).toBe("");
  expect(bar.style.borderColor).toBe("");
  expect([...host.querySelectorAll<HTMLElement>("[data-timeline-work]")].map(item => [Number(item.dataset.startMs), Number(item.dataset.endMs)])).toEqual([[from + HOUR, from + 2 * HOUR]]);
});

test("a task's start is its first recorded start and does not move when its lane archives or its member's turn closes", async () => {
  const owner = task("t4");
  const first = NOW - 13 * 24 * HOUR;
  const member = { taskId: "t4", file: { path: "/fixture/member.jsonl", conversationId: "conversation_member", title: "m", project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude",
    mtime: NOW / 1000, size: 1, activity: "live", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: "m",
    lastTurn: { startedAt: NOW - 6 * MIN, endedAt: null }, lastAgentWorkAt: NOW - 30_000 } };
  const work = scripted({}, { t4: first });
  const words = (host: Element) => host.querySelector("[data-timeline-since]")!.textContent!;
  const { host, render } = mount({ cards: [card(owner, "working")], pipelines: [], members: [member], load: work.load });
  // Before the first answer the start words are an empty slot, never a time that would change a second later.
  expect(words(host).trim()).toBe("");
  await settle();
  const expected = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit" }).format(first);
  expect(words(host)).toContain(expected);
  expect(words(host)).not.toContain(translate("en", "timeline.startUnknown" as never));
  const before = words(host);
  // The member's turn closes and it leaves the chart: the row (the card still counts a working agent) keeps the same start.
  render({ members: [] });
  await settle();
  expect(words(host)).toBe(before);
  // A reload (a fresh mount) over the same durable record reads the same words, at a narrower preference too.
  const again = mount({ cards: [card(owner, "working")], pipelines: [], members: [], load: scripted({}, { t4: first }).load, preference: { hours: 6 } });
  await settle();
  expect(again.host.querySelector("[data-timeline-since]")!.textContent).toBe(before);
});

test("five or more slips stand out in danger ink and one slip does not; the count reads without colour", async () => {
  const loud = task("loud", { dueAt: iso(NOW + 5 * HOUR), dueTz: "UTC", dueHistory: { slips: 15 } as never });
  const quiet = task("quiet", { dueAt: iso(NOW + 6 * HOUR), dueTz: "UTC", dueHistory: { slips: 1 } as never });
  const { host } = mount({ cards: [card(loud, "working"), card(quiet, "working")], pipelines: [], load: scripted({}).load });
  await settle();
  const slips = (id: string) => host.querySelector<HTMLElement>(`[data-timeline-task="${id}"] [data-timeline-slips]`)!;
  expect(slips("loud").dataset.timelineSlips).toBe("loud");
  expect(slips("quiet").dataset.timelineSlips).toBe("quiet");
  expect(slips("loud").textContent).toBe(translate("en", "timeline.slips" as never, { count: 15 } as never));
  expect(slips("quiet").textContent).toBe(translate("en", "timeline.slips" as never, { count: 1 } as never));
  // The stylesheet gives the loud span the danger token and weight 600, and the quiet one neither.
  const css = await Bun.file(new URL("./boardTimeline.css", import.meta.url)).text();
  expect(css).toMatch(/\.bt-slips\[data-timeline-slips="loud"\]\s*\{[^}]*color: var\(--color-danger\)[^}]*font-weight: 600/);
  expect(css).toMatch(/\.bt-due-words \.bt-slips \{[^}]*color: var\(--color-secondary\)[^}]*font-weight: 400/);
  // The slips span sits beside the due words, so the due words keep their own ink.
  expect(host.querySelector('[data-timeline-task="loud"] [data-timeline-due]')!.textContent).toContain(translate("en", "timeline.slips" as never, { count: 15 } as never));
});

test("the overdue summary is written once: on the collapsed group's line, and only on the rows once the group is open; hour-scale lateness has no minutes", async () => {
  const late = task("late", { dueAt: iso(NOW - 18 * HOUR - 6 * MIN), dueTz: "UTC" });
  const cards = [card(late, "needs-you")];
  const pipelines = [lane("l-late", late, [{ n: 1, from: NOW - 30 * HOUR, to: NOW - 6 * HOUR, conversationId: "conversation_late" }])];
  const { host, render } = mount({ cards, pipelines, load: scripted({}).load });
  await settle();
  const notes = () => [...host.querySelectorAll("[data-timeline-group-overdue]")].map(node => node.textContent);
  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toBe(translate("en", "timeline.group.overdue" as never, { count: 1, duration: "18h" } as never));
  expect(notes()[0]).not.toMatch(/\d+m\b/);
  expect(host.querySelector("[data-timeline-head-overdue]")).toBeNull();
  render({ preference: { expanded: { [groupKey("needs-you")]: true } } });
  await settle();
  expect(notes()).toHaveLength(0);
  const row = host.querySelector('[data-timeline-task="late"] [data-timeline-due="overdue"]')!;
  expect(row.textContent).toContain(translate("en", "timeline.overdueBy" as never, { duration: "18h" } as never));
  expect(row.textContent).not.toMatch(/18h \d+m/);
  // Two overdue tasks in one group read as a maximum, not as the one task's lateness.
  const later = task("later", { dueAt: iso(NOW - 3 * HOUR), dueTz: "UTC" });
  const two = mount({ cards: [card(late, "needs-you"), card(later, "needs-you")], pipelines: [...pipelines, lane("l-later", later, [{ n: 1, from: NOW - 9 * HOUR, to: NOW - 6 * HOUR, conversationId: "conversation_later" }])], load: scripted({}).load });
  await settle();
  expect(two.host.querySelector("[data-timeline-group-overdue]")!.textContent).toBe(translate("en", "timeline.group.overdue" as never, { count: 2, duration: "18h" } as never));
});

test("each local midnight in the window gets a day line, at 72 hours and at a week", async () => {
  const owner = task("t5");
  for (const hours of [72, 168]) {
    const { host } = mount({ cards: [card(owner, "working")], pipelines: [], load: scripted({}).load, preference: { hours } });
    await settle();
    const lines = host.querySelectorAll("[data-timeline-task] [data-timeline-midnight]");
    const days = hours / 24;
    expect(lines.length).toBeGreaterThanOrEqual(days - 1);
    expect(lines.length).toBeLessThanOrEqual(days + 1);
    expect(host.querySelectorAll(".bt-axis [data-timeline-midnight]").length).toBe(lines.length);
    document.body.replaceChildren();
  }
});
