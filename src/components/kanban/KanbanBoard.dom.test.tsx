import { afterEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import type { KanbanBoardProps } from "./KanbanBoard";
import type { TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";
import { earlierKey, timelineStorageKey } from "./boardTimelineStore";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* The board rendered by React against invented tasks and scripted task ports.
   No route, no store, no state directory is touched. */

const dom = new Window({ url: "http://localhost/" });
// These interaction tests commit synchronously; animation timing has its own suite.
Object.defineProperty(dom.HTMLElement.prototype, "animate", { configurable: true, writable: true, value: undefined });
Object.defineProperty(dom.HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: () => {} });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

// React detects input event support when it loads.
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard, kanbanColumnTracks, kanbanLayoutMode, kanbanLayoutModeBeside } = await import("./KanbanBoard");
const { DWELL_MS } = await import("./useColumnDwell");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function task(id: string, status: TaskStatus, text: string, extra: Partial<BoardTask> & { revision?: string } = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text,
    status,
    ...(status === "done" ? { doneAt: new Date(1_800_000_000 * 1000).toISOString() } : {}),
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-14T10:00:00.000Z",
    updatedAt: "2026-09-14T10:00:00.000Z",
    revision: REV(1),
    ...extra,
  } as BoardTask;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function mount(tasks: BoardTask[], ports: TaskMutationPorts, extra: Partial<KanbanBoardProps> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (next: BoardTask[]) => flushSync(() => root.render(
    <KanbanBoard
      project="fixture"
      groups={[]}
      manual={[]}
      files={[]}
      flows={[]}
      pipelines={[]}
      tasks={[]}
      allTasks={next}
      drafts={[]}
      now={1_800_000_000}
      loaded
      catalogFailures={0}
      selection={new Set()}
      onOpenConversations={() => {}}
      seatRefs={null}
      mutationPorts={ports}
      barTrail={testTrail}
      {...extra}
    />,
  ));
  render(tasks);
  return { host, render };
}

const columnOf = (host: HTMLElement, id: string) => host.querySelector(`.card[data-id="task:${id}"]`)?.closest<HTMLElement>(".column")?.dataset.status ?? null;
const receiptTexts = (host: HTMLElement) => [...host.querySelectorAll("[data-kanban-receipt] .msg")].map((node) => node.textContent);
/* The project's ⋯, as far as the board needs one: the control the Hidden tray opens under, and the board's own rows of it. */
const testTrail: NonNullable<React.ComponentProps<typeof KanbanBoard>["barTrail"]> = (_accountsInMenu, extra) => (
  <span><button type="button" data-bar-more="" />{extra.menuRows(() => {})}</span>
);
/* How many things Hidden counts: the count on its row of ⋯, or none when the row is not drawn. */
const hiddenCount = (host: HTMLElement) => host.querySelector("[data-bar-more-hidden]")?.lastElementChild?.textContent ?? null;
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};

/** One stage conversation linked to its task, with a lane whose single attempt ran in it. */
async function resumedLane(state: "completed" | "needs_decision") {
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const now = 1_800_000_000, stamp = (ago: number) => new Date((now - ago) * 1000).toISOString();
  const file = { path: "/fixture/conversation-301.jsonl", conversationId: "conversation_fixture_301", title: "Conversation 301", project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude",
    mtime: now - 600, size: 100, activity: "live", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: "conversation-301",
    lastTurn: { startedAt: (now - 120) * 1000, endedAt: null }, lastAgentWorkAt: (now - 30) * 1000 } as unknown as FileEntry;
  // The stage's conversation is linked to its task, as a launch records it; the chart takes «working» from the card, as the kanban counts it.
  const owner = task("resumed", "assigned", "Resume the build", { assignments: [{ path: file.path, conversationId: file.conversationId!, panePid: null, state: "delivered", error: null, at: stamp(1800) }] });
  const role = { roleId: "builder" as const };
  const resolved = resolvePipelineRole({ role, engine: "codex", model: null, effort: "high", access: "read-write" }, "run", pipelineRoleLookup);
  if (!resolved.role) throw new Error(resolved.error);
  const lane = buildPipeline({ id: "resumed-lane", task: owner.text, project: "fixture", taskIds: [owner.id], repoDir: "/fixture",
    srcPath: null, srcConversationId: null, now: stamp(3600), stages: [{ id: "build", kind: "run", next: null, prompt: "Build", role, effectiveRole: resolved.role }] });
  lane.state = state;
  lane.cursor = state === "completed" ? null : { stageId: "build", state: "running", input: null, activatedBy: null };
  lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: resolved.role, launchId: null, conversationId: file.conversationId!, sessionId: null,
    agentPath: file.path, paneId: null, flowId: null, startedAt: stamp(1800), completedAt: stamp(600), input: null, output: null, activatedBy: null, verdict: null, error: null });
  return { owner, file, lane };
}
/* A chart mounted alone takes the board's figures from its caller. */
const NO_WORK = { local: 0, cloud: 0, both: 0 };
const noWrites: TaskMutationPorts = { patch: async () => { throw new Error("unexpected write"); }, read: async () => null, changed: () => {} };

test("the column header, the top summary and the timeline say local and cloud cards as two figures", async () => {
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const { owner, file, lane: cloud } = await resumedLane("needs_decision");
    /* The same lane shape, still running, its stage sent to Claude Code cloud. */
    const sent = task("sent", "assigned", "Build in the cloud");
    cloud.id = "cloud-lane";
    cloud.taskIds = [sent.id];
    cloud.state = "running";
    cloud.stages[0]!.runtime = "claude-cloud";
    cloud.runs[0]!.attempts = [{ ...cloud.runs[0]!.attempts[0]!, state: "running", conversationId: null, agentPath: null, completedAt: null,
      executionRuntime: "cloud", definition: { runtime: "claude-cloud" } as never,
      cloud: { phase: "polling", taskId: "task_fixture", taskUrl: "https://example.com/task_fixture" } as never }];
    const waiting = task("quiet", "assigned", "Nothing runs here");
    const { host } = mount([owner, sent, waiting], noWrites, { files: [file], manual: [file], pipelines: [cloud], barTrail: undefined });

    const head = host.querySelector('.column[data-status="assigned"] > .col-head')!;
    expect(head.querySelector(".n")!.textContent).toBe("3");
    expect([...head.querySelectorAll("[data-work]")].map((figure) => [figure.getAttribute("data-work"), figure.querySelector(".ct")!.textContent]))
      .toEqual([["local", "1 local"], ["cloud", "1 cloud"]]);

    const summary = host.querySelector('[data-bar-group="status"]')!;
    expect([...summary.querySelectorAll("[data-bar-work]")].map((figure) => [figure.getAttribute("aria-label"), figure.textContent]))
      .toEqual([["1 local", "1"], ["1 cloud", "1"]]);
    expect(summary.getAttribute("title")).toBe("1 card works on this machine · 1 card works in the cloud");

    click(host.querySelector("[data-board-timeline-toggle]"));
    const counts = host.querySelector("[data-timeline-count]")!;
    expect([counts.getAttribute("data-working"), counts.getAttribute("data-cloud")]).toEqual(["1", "1"]);
    expect([...counts.querySelectorAll("[data-work]")].map((figure) => figure.textContent)).toEqual(["1 local", "1 cloud"]);
    /* The chart keeps the cloud task among the working rows, above the stopped ones. */
    expect(host.querySelector('[data-timeline-task="sent"]')!.getAttribute("data-timeline-group")).toBe("working");
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); }
});

/* Two lanes with a stage in Claude Code cloud, and a conversation no task owns. */
async function cloudBoard() {
  const sent = [task("alpha", "assigned", "Alpha in the cloud"), task("beta", "assigned", "Beta in the cloud")];
  const lanes = await Promise.all(sent.map(async (owner) => {
    const { lane } = await resumedLane("needs_decision");
    lane.id = `lane-${owner.id}`;
    lane.taskIds = [owner.id];
    lane.state = "running";
    lane.stages[0]!.runtime = "claude-cloud";
    lane.runs[0]!.attempts = [{ ...lane.runs[0]!.attempts[0]!, state: "running", conversationId: null, agentPath: null, completedAt: null,
      executionRuntime: "cloud", definition: { runtime: "claude-cloud" } as never,
      cloud: { phase: "polling", taskId: `task_${owner.id}`, taskUrl: "https://example.com/task" } as never }];
    return lane;
  }));
  return { sent, lanes };
}
const timelineFigures = (host: HTMLElement) => [...host.querySelectorAll("[data-timeline-count] [data-work]")].map((figure) => figure.textContent);
const summaryFigures = (host: HTMLElement) => [...host.querySelectorAll('[data-bar-group="status"] [data-bar-work]')].map((figure) => figure.getAttribute("aria-label"));

test("timeline and board agree with one working unlinked card", async () => {
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const { file } = await resumedLane("completed");
    const { host } = mount([], noWrites, { files: [file], manual: [file], barTrail: undefined });
    expect(host.querySelector('.column[data-status="inbox"] > .col-head [data-work="local"] .ct')!.textContent).toBe("1 local");
    expect(summaryFigures(host)).toEqual(["1 local"]);
    click(host.querySelector("[data-board-timeline-toggle]"));
    expect(timelineFigures(host)).toEqual(["1 local"]);
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); }
});

test("search hides a cloud row without changing shared figures", async () => {
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const { sent, lanes } = await cloudBoard();
    const { host } = mount(sent, noWrites, { pipelines: lanes, barTrail: undefined });
    const input = host.querySelector<HTMLInputElement>("[data-kanban-search]")!;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      setter.call(input, "Alpha");
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event);
    });
    const head = host.querySelector('.column[data-status="assigned"] > .col-head')!;
    expect(head.querySelector(".n")!.textContent).toBe("1 of 2");
    expect(head.querySelector('[data-work="cloud"] .ct')!.textContent).toBe("2 cloud");
    expect(summaryFigures(host)).toEqual(["2 cloud"]);
    click(host.querySelector("[data-board-timeline-toggle]"));
    expect(host.querySelector('[data-timeline-task="beta"]')).toBeNull();
    expect(timelineFigures(host)).toEqual(["2 cloud"]);
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); }
});

test.each(["completed", "needs_decision"] as const)("Timeline expands resumed work from a %s stage and keeps its completed bar", async state => {
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const { owner, file, lane } = await resumedLane(state);
    const { host } = mount([owner], noWrites, { files: [file], manual: [file], pipelines: [lane], barTrail: undefined });
    click(host.querySelector("[data-board-timeline-toggle]"));
    expect(host.querySelector('[data-timeline-task="resumed"]')?.getAttribute("data-expanded")).toBe("0");
    click(host.querySelector('[data-timeline-task="resumed"] [data-timeline-expand]'));
    expect(host.querySelector('[data-timeline-task="resumed"]')?.getAttribute("data-expanded")).toBe("1");
    expect(host.querySelectorAll('[data-live="1"] [data-timeline-bar]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-live="0"] [data-timeline-bar]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-timeline-strip]')).toHaveLength(2);
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); }
});

test("a stage row of the chart opens its attempt's conversation by click and by keyboard, as the board's own chips do", async () => {
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const { owner, file, lane } = await resumedLane("completed");
    const opened: string[] = [];
    const { host } = mount([owner], noWrites, { files: [file], manual: [file], pipelines: [lane], barTrail: undefined, onConversationOpened: path => opened.push(path) });
    click(host.querySelector("[data-board-timeline-toggle]"));
    click(host.querySelector('[data-timeline-task="resumed"] [data-timeline-expand]'));
    const rows = [...host.querySelectorAll<HTMLElement>(".bt-stage")];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.dataset.openable).toBe("1");
    // A tap anywhere on the row, its bars included, opens the conversation.
    click(rows[0]!.querySelector(".bt-stage-bar"));
    expect(opened).toEqual([file.path]);
    // The label is the keyboard stop (its keys are exercised against the chart alone, below).
    expect(rows[0]!.querySelector(".bt-label")?.getAttribute("role")).toBe("button");
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); }
});

test("a stage row with no recorded conversation is no control, and the earlier-work button keeps its own click", async () => {
  const { BoardTimeline } = await import("./BoardTimeline");
  const { owner, file, lane } = await resumedLane("completed");
  const attempt = lane.runs[0]!.attempts[0]!;
  const opened: unknown[] = [];
  const card = { id: "task:resumed", project: "fixture", task: owner, working: 1, motion: { key: "working" } } as never;
  const render = (attemptPatch: { conversationId: string | null; agentPath: string | null }, hours: number) => {
    Object.assign(attempt, attemptPatch);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    flushSync(() => root.render(<BoardTimeline project="fixture" cards={[card]} work={NO_WORK} pipelines={[lane]} members={[{ taskId: owner.id, file }]} nowMs={1_800_000_000_000}
      preference={{ view: "timeline", hours, expanded: { resumed: true, [earlierKey("resumed")]: true } }} onPreference={() => {}} onOpenConversation={target => opened.push(target)}
      loadWork={async () => null} />));
    return host;
  };
  const keyOn = (host: HTMLElement, key: string) => flushSync(() => host.querySelector(".bt-stage .bt-label")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event));
  const bare = render({ conversationId: null, agentPath: null }, 24);
  const row = bare.querySelector<HTMLElement>(".bt-stage")!;
  expect(row.dataset.openable).toBeUndefined();
  expect(row.querySelector('[role="button"]')).toBeNull();
  flushSync(() => row.click());
  expect(opened).toEqual([]);
  expect(bare.querySelector(".bt-stage .bt-label")?.getAttribute("role")).toBeNull();
  // An attempt that ended before a one-hour window offers to page back to it; that button keeps its own click.
  const at = (ago: number) => new Date((1_800_000_000 - ago) * 1000).toISOString();
  Object.assign(attempt, { startedAt: at(18_000), completedAt: at(16_200) });
  const recorded = render({ conversationId: file.conversationId!, agentPath: file.path }, 1);
  const earlier = recorded.querySelector<HTMLElement>(".bt-earlier");
  expect(earlier).toBeTruthy();
  flushSync(() => earlier!.click());
  expect(opened).toEqual([]);
  flushSync(() => recorded.querySelector<HTMLElement>(".bt-stage")!.click());
  expect(opened).toEqual([{ conversationId: file.conversationId, agentPath: file.path }]);
  // The label is the keyboard stop: Enter and Space open, other keys do not.
  const label = recorded.querySelector<HTMLElement>(".bt-stage .bt-label")!;
  expect(label.getAttribute("role")).toBe("button");
  expect(label.tabIndex).toBe(0);
  for (const key of ["Tab", "a", "ArrowDown"]) keyOn(recorded, key);
  expect(opened).toHaveLength(1);
  for (const key of ["Enter", " "]) keyOn(recorded, key);
  expect(opened).toHaveLength(3);
});

test("a working card the projection found no lane or turn for says who works and carries the live mark", async () => {
  const { BoardTimeline } = await import("./BoardTimeline");
  const { getLocale, translate } = await import("@/lib/i18n");
  const owner = task("bare", "assigned", "Agent with no recorded turn");
  const card = { id: "task:bare", project: "fixture", task: owner, working: 2, motion: { key: "working" } } as never;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(<BoardTimeline project="fixture" cards={[card]} work={NO_WORK} pipelines={[]} members={[]} nowMs={1_800_000_000_000}
    preference={{ view: "timeline", hours: 24, expanded: {} }} onPreference={() => {}} />));
  const locale = getLocale();
  const row = host.querySelector('[data-timeline-task="bare"]')!;
  const words = row.querySelector(".bt-label")!.textContent!;
  expect(words).toContain(translate(locale, "timeline.startUnknown"));
  expect(words).toContain(translate(locale, "mobile2.kanban.agents", { count: 2 }));
  expect(words).toContain(translate(locale, "kanban.graphState.running"));
  expect(words).not.toContain(translate(locale, "timeline.waiting"));
  expect(words).not.toContain(translate(locale, "timeline.stages", { count: 0 }));
  expect(row.querySelectorAll("[data-timeline-live]")).toHaveLength(1);
  expect(row.querySelectorAll("[data-timeline-segment]")).toHaveLength(0);
  expect(row.querySelectorAll("[data-timeline-line]")).toHaveLength(0);
});

test("a Gantt row says how long its stopped lanes have stood, and says nothing for a moving lane", async () => {
  const { BoardTimeline } = await import("./BoardTimeline");
  const { getLocale, translate } = await import("@/lib/i18n");
  const nowMs = 1_800_000_000_000;
  const stoppedLane = (id: string, state: string, daysAgo: number) => ({ pipeline: { id, state, pausedState: null, createdAt: new Date(nowMs - 40 * 86_400_000).toISOString(),
    closedAt: null, runs: [{ stageId: "build", attempts: [{ completedAt: new Date(nowMs - daysAgo * 86_400_000).toISOString() }] }] } });
  const card = (id: string, lanes: unknown[]) => ({ id: `task:${id}`, project: "fixture", task: task(id, "assigned", `Task ${id}`), working: 1, motion: { key: "working" }, pipelines: lanes }) as never;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(<BoardTimeline project="fixture" nowMs={nowMs} pipelines={[]} members={[]} work={NO_WORK}
    cards={[card("one", [stoppedLane("a", "needs_decision", 3)]), card("two", [stoppedLane("b", "paused", 4), stoppedLane("c", "needs_review", 9)]), card("moving", [stoppedLane("d", "running", 12)])]}
    preference={{ view: "timeline", hours: 24, expanded: {} }} onPreference={() => {}} />));
  const locale = getLocale();
  const words = (id: string) => host.querySelector(`[data-timeline-task="${id}"] [data-timeline-stopped]`)?.textContent ?? null;
  const days = (count: number) => translate(locale, "mobile2.kanban.ageDays", { count });
  expect(words("one")).toBe(translate(locale, "lanes.stoppedFor", { duration: days(3) }));
  expect(words("two")).toBe(translate(locale, "lanes.stoppedForMany", { count: 2, duration: days(9) }));
  expect(words("moving")).toBeNull();
});

test("the layout mode follows the board's own width, tabbed from 640 px up to 767 px", () => {
  expect(kanbanLayoutMode(640)).toBe("tabs");
  expect(kanbanLayoutMode(767)).toBe("tabs");
  expect(kanbanLayoutMode(768)).toBe("scroll");
  expect(kanbanLayoutMode(1199)).toBe("scroll");
  expect(kanbanLayoutMode(1200)).toBe("narrow");
  expect(kanbanLayoutMode(1399)).toBe("narrow");
  expect(kanbanLayoutMode(1400)).toBe("wide");
});

test("remote agents stay on their own project while a different board loads or fails", async () => {
  const first = `repo-${"a".repeat(32)}`;
  const second = `repo-${"b".repeat(32)}`;
  const row = (project: string) => ({ k: `a:${(project === first ? "1" : "2").repeat(16)}`, p: project, t: "claude agent", e: "claude", m: "model", st: "working", at: Date.now(), peer: "Machine B", asOf: Date.now(), stale: false });
  const originalFetch = globalThis.fetch;
  let failSecond: (() => void) | undefined;
  globalThis.fetch = (async (input) => {
    const project = new URL(String(input), "http://localhost").searchParams.get("project");
    if (project === first) return Response.json({ agents: [row(first), row(second)] });
    if (project === second) return new Promise<Response>((resolve) => { failSecond = () => resolve(new Response(null, { status: 503 })); });
    throw new Error(`Unexpected agent request for ${project}`);
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (project: string) => flushSync(() => root.render(
    <KanbanBoard project={project} groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[]} drafts={[]}
      now={1_800_000_000} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}}
      seatRefs={null} mutationPorts={NO_PORTS} />,
  ));
  try {
    render(first);
    await tick();
    expect(host.querySelectorAll("[data-remote-agent]")).toHaveLength(1);
    render("dir-local");
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
    render(first);
    expect(host.querySelectorAll("[data-remote-agent]")).toHaveLength(1);
    render(second);
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
    expect(failSecond).toBeDefined();
    failSecond!();
    await tick();
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a seat docked at the side never costs the columns: what it leaves scrolls instead of folding into tabs (#1841)", () => {
  /* 1280 window: 1032 px of board, a 380 px seat leaves 652. */
  expect(kanbanLayoutModeBeside(1032, 380)).toBe("scroll");
  expect(kanbanLayoutModeBeside(1192, 380)).toBe("scroll");
  expect(kanbanLayoutModeBeside(1880, 380)).toBe("wide");
  expect(kanbanLayoutModeBeside(1032, 0)).toBe("scroll");
  /* A board already too narrow for columns stays tabbed. */
  expect(kanbanLayoutModeBeside(700, 380)).toBe("tabs");
  expect(kanbanLayoutModeBeside(700, 0)).toBe("tabs");
});

test("four columns hold every task; an empty task taken off the board is counted, never dropped", () => {
  const { host } = mount([
    task("a", "inbox", "Write the release notes"),
    task("b", "assigned", "Repair old links"),
    task("c", "done", "Merge the approved queue adapter"),
    task("d", "done", "An old empty task", { board: "hidden" }),
  ], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  expect([...host.querySelectorAll(".column")].map((column) => (column as HTMLElement).dataset.status)).toEqual(["inbox", "assigned", "blocked", "done"]);
  expect(columnOf(host, "a")).toBe("inbox");
  expect(columnOf(host, "b")).toBe("assigned");
  expect(columnOf(host, "c")).toBe("done");
  expect(columnOf(host, "d")).toBeNull();
  expect(hiddenCount(host)).toBe("1");
  expect(host.querySelector(".column[data-status=blocked] .empty")?.textContent).toContain("Nothing waiting");
});

test("choosing a status moves the card at once, writes it with the guard, and offers Undo", async () => {
  const patches: unknown[] = [];
  let answer!: (value: Awaited<ReturnType<TaskMutationPorts["patch"]>>) => void;
  const ports: TaskMutationPorts = {
    patch: (id, body) => {
      patches.push({ id, body });
      return new Promise((resolve) => { answer = resolve; });
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Write the release notes")], ports);
  /* The column names the status; the card's ⋯ opens with the columns to move to first. */
  click(host.querySelector('.card[data-id="task:a"] [data-menu]'));
  expect(host.querySelector(".menu [data-cm-shown]")?.firstElementChild?.querySelector("[data-cm-segments]")?.getAttribute("aria-label")).toBe("Move to");
  const done = [...host.querySelectorAll('.menu [role="menuitemradio"]')].find((item) => item.textContent?.includes("Done"));
  click(done);
  expect(columnOf(host, "a")).toBe("done");
  expect(host.querySelector('.card[data-id="task:a"]')?.getAttribute("data-pending")).toBe("1");
  expect(receiptTexts(host)).toContain("Moved «Write the release notes» to Done");
  await tick();
  /* Focus follows the card into its new column, on the card itself. */
  expect(document.activeElement?.closest(".column")?.getAttribute("data-status")).toBe("done");
  expect(document.activeElement?.getAttribute("data-id")).toBe("task:a");
  expect(patches).toEqual([{ id: "a", body: { status: "done", expectedProject: "fixture", expectedRevision: REV(1) } }]);
  answer({ ok: true, task: task("a", "done", "Write the release notes", { revision: REV(2) }) });
  await tick();
  expect(columnOf(host, "a")).toBe("done");
  expect(host.querySelector('.card[data-id="task:a"]')?.getAttribute("data-pending")).toBe("0");
  expect([...host.querySelectorAll("[data-kanban-receipt] .act")].map((node) => node.textContent)).toContain("Undo");
});

test("a column names its cards' status, so a card draws no status pill; S opens the status menu from the card's ⋯ (#2148)", async () => {
  const patches: unknown[] = [];
  const ports: TaskMutationPorts = {
    patch: async (id, body) => {
      patches.push({ id, body });
      return { ok: true, task: task("a", "blocked", "Repair old links", { revision: REV(2), hold: { kind: "operator", note: "Choose the release", since: "2026-09-14T10:00:00.000Z", by: "operator" } }) };
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "assigned", "Repair old links"), task("b", "done", "Merge the queue adapter")], ports);
  expect(host.querySelectorAll(".card .pill")).toHaveLength(0);
  /* The status is still said: by the column, and in the card's own name. */
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  expect(card.getAttribute("aria-label")).toContain("In progress");

  card.focus();
  flushSync(() => card.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event));
  const menu = host.querySelector<HTMLElement>(".menu");
  expect(menu?.getAttribute("aria-label")).toBe("Status of «Repair old links»");
  expect([...menu!.querySelectorAll('[role="menuitemradio"]')].map((item) => item.getAttribute("aria-checked"))).toEqual(["false", "true", "false", "false"]);
  click([...menu!.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent?.includes("Waiting")));
  const form = host.querySelector<HTMLFormElement>("[data-hold-editor]")!;
  expect(form).toBeTruthy();
  expect(columnOf(host, "a")).toBe("assigned");
  const select = form.querySelector("select")!;
  flushSync(() => { select.value = "operator"; select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  const field = form.querySelector<HTMLInputElement>("input")!;
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { setter.call(field, "Choose the release"); field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event); });
  flushSync(() => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  expect(columnOf(host, "a")).toBe("blocked");
  await tick();
  expect(patches).toEqual([{ id: "a", body: { status: "blocked", hold: { kind: "operator", note: "Choose the release" }, expectedProject: "fixture", expectedRevision: REV(1) } }]);
  expect(document.activeElement?.getAttribute("data-id")).toBe("task:a");
});

test("a refused write returns the card to its column with an error receipt and Retry", async () => {
  const patches: unknown[] = [];
  const ports: TaskMutationPorts = {
    patch: async (_id, body) => { patches.push(body); return { ok: false, status: 500, error: "disk full" }; },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "assigned", "Repair old links")], ports);
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  card.focus();
  flushSync(() => card.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }) as unknown as Event));
  const form = host.querySelector<HTMLFormElement>("[data-hold-editor]")!;
  const select = form.querySelector("select")!;
  flushSync(() => { select.value = "operator"; select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  const field = form.querySelector<HTMLInputElement>("input")!;
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { setter.call(field, "Grant deployment access"); field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event); });
  flushSync(() => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  expect(columnOf(host, "a")).toBe("blocked");
  await tick();
  await tick();
  expect(columnOf(host, "a")).toBe("assigned");
  expect(patches).toEqual([{ status: "blocked", hold: { kind: "operator", note: "Grant deployment access" }, expectedProject: "fixture", expectedRevision: REV(1) }]);
  expect(receiptTexts(host)).toContain("Couldn't save the status of «Repair old links»: disk full");
  expect(receiptTexts(host)).not.toContain("Moved «Repair old links» to Waiting");
  expect([...host.querySelectorAll("[data-kanban-receipt].error .act")].map((node) => node.textContent)).toEqual(["Retry"]);
});

test("a status changed elsewhere puts the card where the server has it and offers Move anyway", async () => {
  const ports: TaskMutationPorts = {
    patch: async () => ({ ok: false, status: 409, error: "expectedRevision is stale" }),
    read: async () => task("a", "blocked", "Repair old links", { revision: REV(5) }),
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Repair old links")], ports);
  click(host.querySelector('.card[data-id="task:a"] [data-menu]'));
  click([...host.querySelectorAll('.menu [role="menuitemradio"]')].find((item) => item.textContent?.includes("In progress")));
  await tick();
  await tick();
  expect(columnOf(host, "a")).toBe("blocked");
  expect(receiptTexts(host)).toContain("«Repair old links» was changed elsewhere to Waiting");
  expect([...host.querySelectorAll("[data-kanban-receipt] .act")].map((node) => node.textContent)).toContain("Move anyway");
});

test("find narrows each column and says how many of how many it shows", () => {
  const { host } = mount([
    task("a", "inbox", "Write the release notes"),
    task("b", "inbox", "Repair old links"),
  ], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  const input = host.querySelector<HTMLInputElement>("[data-kanban-search]")!;
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, "links");
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event);
  });
  expect(host.querySelector(".column[data-status=inbox] .col-head .n")?.textContent).toBe("1 of 2");
  expect(columnOf(host, "a")).toBeNull();
  expect(columnOf(host, "b")).toBe("inbox");
});

test("/ inside the board finds a task and never reaches the Viewer's global search; outside the board it is left alone", () => {
  const { host } = mount([task("a", "inbox", "Write the release notes")], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  let globalSearch = 0;
  const viewerListener = (event: Event) => { if ((event as KeyboardEvent).key === "/") globalSearch += 1; };
  window.addEventListener("keydown", viewerListener);
  try {
    const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
    card.focus();
    flushSync(() => card.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }) as unknown as Event));
    expect(document.activeElement?.hasAttribute("data-kanban-search")).toBe(true);
    expect(globalSearch).toBe(0);
    (document.activeElement as HTMLElement).blur();
    const outside = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    document.body.dispatchEvent(outside as unknown as Event);
    expect(globalSearch).toBe(1);
    expect(outside.defaultPrevented).toBe(false);
  } finally {
    window.removeEventListener("keydown", viewerListener);
  }
});

test("U undoes the last edit after its receipt has closed (#1856)", async () => {
  const patches: unknown[] = [];
  const ports: TaskMutationPorts = {
    patch: async (id, body) => {
      patches.push({ id, body });
      return { ok: true, task: task(id, (body as { status: TaskStatus }).status, "Write the release notes", { revision: REV(patches.length + 1) }) };
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Write the release notes")], ports);
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  card.focus();
  flushSync(() => card.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }) as unknown as Event));
  await tick();
  expect(columnOf(host, "a")).toBe("assigned");
  /* The receipt is closed by hand: the edit stays in the board's history. */
  click([...host.querySelectorAll("[data-kanban-receipt] .close")].at(-1));
  expect(host.querySelector("[data-kanban-receipt]")).toBeNull();
  flushSync(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }) as unknown as Event));
  await tick();
  expect(patches).toEqual([
    { id: "a", body: { status: "assigned", expectedProject: "fixture", expectedRevision: REV(1) } },
    { id: "a", body: { status: "inbox", restoreHold: null, expectedProject: "fixture", expectedRevision: REV(2) } },
  ]);
  expect(columnOf(host, "a")).toBe("inbox");
  expect(receiptTexts(host)).toEqual(["«Write the release notes» is back in Inbox"]);
});

/* ── #1841: a column can take the wide share; `O` folds the seat ─────────── */

const NO_PORTS: TaskMutationPorts = { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} };
const column = (host: HTMLElement, status: TaskStatus) => host.querySelector<HTMLElement>(`.column[data-status="${status}"]`)!;
const widthButton = (host: HTMLElement, status: TaskStatus) => host.querySelector<HTMLElement>(`[data-col-width="${status}"]`);
const wideColumns = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.column[data-wide="1"]')].map((node) => node.dataset.status);

/* happy-dom lays nothing out; the board is given a 1440 px desktop so it
   takes its four-column grid instead of tabs. */
function atBoardWidth<T>(width: number, run: () => T): T {
  const prototype = dom.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
  const original = prototype.getBoundingClientRect;
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    const board = this.classList?.contains("kb");
    return { x: 0, y: 0, top: 0, left: 0, bottom: 900, right: board ? width : 0, width: board ? width : 0, height: 900, toJSON() {} } as DOMRect;
  };
  try { return run(); } finally { prototype.getBoundingClientRect = original; }
}
const atDesktopWidth = <T,>(run: () => T): T => atBoardWidth(1440, run);

test("a shelf takes the wide share, one at a time, and gives it back when work resumes in Assigned unless pinned", () => atDesktopWidth(() => {
  localStorage.clear();
  const tasks = [task("a", "assigned", "Repair old links"), task("d", "done", "Merge the approved queue adapter"), task("b", "blocked", "Waiting on a review")];
  const { host } = mount(tasks, NO_PORTS);
  /* Assigned already is the wide one: no button draws on it. */
  expect(widthButton(host, "assigned")).toBeNull();
  expect(wideColumns(host)).toEqual(["assigned"]);
  expect(widthButton(host, "done")?.getAttribute("aria-label")).toBe("Widen Done");

  click(widthButton(host, "done"));
  expect(wideColumns(host)).toEqual(["done"]);
  expect(column(host, "done").className).toContain("wide");
  expect(column(host, "assigned").className).toContain("shelf");
  expect(host.querySelector<HTMLElement>("[data-board]")!.style.getPropertyValue("--c-done")).toContain("1fr");
  expect(widthButton(host, "done")?.getAttribute("aria-label")).toBe("Back to narrow");
  expect(widthButton(host, "assigned")?.getAttribute("data-col-width-action")).toBe("widen");

  /* Widening another narrows the previous one. */
  click(widthButton(host, "blocked"));
  expect(wideColumns(host)).toEqual(["blocked"]);

  /* Reading inside the wide column keeps it wide; a focus on a card in Assigned gives the space back. */
  flushSync(() => host.querySelector<HTMLElement>('.card[data-id="task:b"]')!.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
  expect(wideColumns(host)).toEqual(["blocked"]);
  flushSync(() => host.querySelector<HTMLElement>('.card[data-id="task:a"]')!.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
  expect(wideColumns(host)).toEqual(["assigned"]);

  /* Pinned, it stays wide through work in Assigned and across a remount. */
  click(widthButton(host, "done"));
  const pin = () => host.querySelector<HTMLElement>('[data-col-pin="done"]');
  expect(pin()?.getAttribute("aria-pressed")).toBe("false");
  click(pin());
  expect(pin()?.getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem("llv:kanban-wide:v1")).toBe("done");
  flushSync(() => {
    const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
    card.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", buttons: 1 }) as unknown as Event);
    card.dispatchEvent(new dom.PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", buttons: 0 }) as unknown as Event);
  });
  expect(wideColumns(host)).toEqual(["done"]);
  // Complete the pointer gesture before remounting; a held pointer suppresses later clicks.
  flushSync(() => document.dispatchEvent(new dom.PointerEvent("pointerup", { bubbles: true }) as unknown as Event));

  const again = mount(tasks, NO_PORTS);
  expect(wideColumns(again.host)).toEqual(["done"]);

  /* Back to narrow unpins. */
  click(widthButton(again.host, "done"));
  expect(localStorage.getItem("llv:kanban-wide:v1")).toBeNull();
  expect(wideColumns(again.host)).toEqual(["assigned"]);
  localStorage.clear();
}));

test("the mouse resting in a narrow column widens it after the dwell, with the cue on the way; a menu or a pin holds it", () => atDesktopWidth(() => {
  localStorage.clear();
  jest.useFakeTimers();
  try {
    const tasks = [task("a", "assigned", "Repair old links"), task("d", "done", "Merge the approved queue adapter"), task("b", "blocked", "Waiting on a review")];
    const { host } = mount(tasks, NO_PORTS);
    const rest = (status: TaskStatus, x: number) => flushSync(() => column(host, status).querySelector(".card")!.dispatchEvent(new dom.PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: 300, pointerType: "mouse" }) as unknown as Event));
    const wait = (ms: number) => flushSync(() => jest.advanceTimersByTime(ms));

    /* The wide column never counts. */
    rest("assigned", 500);
    wait(DWELL_MS * 2);
    expect(column(host, "assigned").hasAttribute("data-dwell")).toBe(false);
    expect(wideColumns(host)).toEqual(["assigned"]);

    rest("done", 1200);
    wait(DWELL_MS / 2);
    expect(column(host, "done").hasAttribute("data-dwell")).toBe(true);
    wait(DWELL_MS / 2);
    expect(wideColumns(host)).toEqual(["done"]);
    expect(column(host, "done").hasAttribute("data-dwell")).toBe(false);
    /* Exactly the Widen button's result: not pinned, and the button now narrows. */
    expect(localStorage.getItem("llv:kanban-wide:v1")).toBeNull();
    expect(widthButton(host, "done")?.getAttribute("data-col-width-action")).toBe("narrow");

    /* A column menu open over the board: Blocked stays narrow under the resting pointer. */
    click(host.querySelector('[data-colmenu="inbox"]'));
    expect(host.querySelector(".menu")).toBeTruthy();
    rest("blocked", 900);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    flushSync(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
    expect(host.querySelector(".menu")).toBeNull();

    /* A reader composer's menu (model, mic, account) portals to the body, outside
       the board's own menu state: Blocked still stays narrow while it is open. */
    const composerMenu = document.createElement("div");
    composerMenu.setAttribute("role", "menu");
    composerMenu.setAttribute("data-runtime-popover", "");
    document.body.appendChild(composerMenu);
    rest("blocked", 940);
    wait(DWELL_MS / 2);
    expect(column(host, "blocked").hasAttribute("data-dwell")).toBe(false);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    composerMenu.remove();

    /* Pinned, the wide shelf keeps its share against any dwell. */
    click(host.querySelector('[data-col-pin="done"]'));
    rest("blocked", 910);
    wait(DWELL_MS / 2);
    expect(column(host, "blocked").hasAttribute("data-dwell")).toBe(false);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    expect(localStorage.getItem("llv:kanban-wide:v1")).toBe("done");
  } finally {
    jest.advanceTimersByTime(50);
    jest.useRealTimers();
    localStorage.clear();
  }
}));

test("the Overview keeps its fixed shares: no width control and no read of a project's pin", () => atDesktopWidth(() => {
  localStorage.clear();
  localStorage.setItem("llv:kanban-wide:v1", "blocked");
  const tasks = [task("a", "assigned", "Repair old links"), task("b", "blocked", "Waiting on a review")];
  const { host } = mount(tasks, NO_PORTS, { project: "__overview__", overview: { names: { fixture: "fixture" }, onOpenProject: () => {}, keep: () => true } });
  expect(host.querySelector("[data-board]")?.getAttribute("data-mode")).toBe("wide");
  expect(host.querySelector("[data-col-width], [data-col-pin]")).toBeNull();
  expect(host.querySelector('.column[data-wide]')).toBeNull();
  /* Its shelves keep the 264 px cap a project board gave up on large screens. */
  expect(host.querySelector<HTMLElement>("[data-board]")!.style.getPropertyValue("--c-blocked")).toBe("minmax(232px, var(--shelf-w))");
  /* The project board still reads the pin. */
  const project = mount(tasks, NO_PORTS);
  expect(wideColumns(project.host)).toEqual(["blocked"]);
  localStorage.clear();
}));

/* The board's own column template, as the board writes it in each mode. The
   balanced shelf track is `--shelf-balanced`, a third of 35 % of Assigned's
   old width on top of 264 px; the browser driver measures what it resolves to. */
const tracks = (host: HTMLElement) => {
  const style = host.querySelector<HTMLElement>("[data-board]")!.style;
  return Object.fromEntries(STATUSES.map((status) => [status, style.getPropertyValue(`--c-${status}`)]));
};
const STATUSES: TaskStatus[] = ["inbox", "assigned", "blocked", "done"];
const BALANCED = "minmax(232px, var(--shelf-balanced))";
const CAPPED = "minmax(232px, var(--shelf-w))";
const WORK = "minmax(var(--work-min), 1fr)";

test("on a large screen a project board balances its columns; narrow, scroll, tabs and the Overview keep theirs", () => {
  localStorage.clear();
  /* Every column holds a card: an empty one folds to a strip. */
  const tasks = [task("i", "inbox", "Sort the intake"), task("a", "assigned", "Repair old links"), task("b", "blocked", "Waiting on a review"), task("d", "done", "Ship the adapter")];
  const overview = { project: "__overview__", overview: { names: { fixture: "fixture" }, onOpenProject: () => {}, keep: () => true } };
  const at = (width: number, extra: Partial<KanbanBoardProps> = {}) => atBoardWidth(width, () => {
    const { host } = mount(tasks, NO_PORTS, extra);
    return { mode: host.querySelector("[data-board]")?.getAttribute("data-mode"), tracks: tracks(host), host };
  });

  for (const width of [1440, 1920, 2560]) {
    const wide = at(width);
    expect(wide.mode).toBe("wide");
    expect(wide.tracks).toEqual({ inbox: BALANCED, assigned: WORK, blocked: BALANCED, done: BALANCED });
    /* The Overview keeps the capped shelves it had. */
    const cross = at(width, overview);
    expect(cross.mode).toBe("wide");
    expect(cross.tracks).toEqual({ inbox: CAPPED, assigned: WORK, blocked: CAPPED, done: CAPPED });
  }
  /* 1200–1399: 220 px shelves and a 440 px floor, on a project board and the Overview alike. */
  for (const extra of [{}, overview]) {
    const narrow = at(1300, extra);
    expect(narrow.mode).toBe("narrow");
    expect(narrow.tracks).toEqual({ inbox: "220px", assigned: "minmax(440px, 1fr)", blocked: "220px", done: "220px" });
  }
  /* The scroller and the tabs are flex rows: no grid tracks at all. */
  for (const [width, mode] of [[1000, "scroll"], [700, "tabs"]] as const) {
    const flex = at(width);
    expect(flex.mode).toBe(mode);
    expect(flex.tracks).toEqual({ inbox: "", assigned: "", blocked: "", done: "" });
  }

  /* The wide share (#1841) swaps onto the widened shelf, and Assigned takes a balanced shelf's track. */
  atBoardWidth(1920, () => {
    const { host } = mount(tasks, NO_PORTS);
    click(widthButton(host, "done"));
    expect(tracks(host)).toEqual({ inbox: BALANCED, assigned: BALANCED, blocked: BALANCED, done: WORK });
  });
  localStorage.clear();
});

test("the column template function holds the reading width and the wide share in every grid mode", () => {
  const none = new Set<TaskStatus>();
  const reading = new Set<TaskStatus>(["blocked"]);
  expect(kanbanColumnTracks("scroll", { overview: false, wide: null, reading })).toBeNull();
  expect(kanbanColumnTracks("tabs", { overview: false, wide: "done", reading: none })).toBeNull();
  /* Reading: at least 420–460 px, never narrower than a balanced shelf beside it. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": "minmax(440px, 1fr)", "--c-blocked": "minmax(420px, max(460px, var(--shelf-balanced)))", "--c-done": BALANCED,
  });
  /* Narrow and the Overview read exactly as before. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading })).toEqual({
    "--c-inbox": "220px", "--c-assigned": "minmax(440px, 1fr)", "--c-blocked": "minmax(420px, 460px)", "--c-done": "220px",
  });
  expect(kanbanColumnTracks("wide", { overview: true, wide: null, reading })).toEqual({
    "--c-inbox": CAPPED, "--c-assigned": "minmax(440px, 1fr)", "--c-blocked": "minmax(420px, 460px)", "--c-done": CAPPED,
  });
  expect(kanbanColumnTracks("narrow", { overview: false, wide: "inbox", reading: none })).toEqual({
    "--c-inbox": "minmax(440px, 1fr)", "--c-assigned": "220px", "--c-blocked": "220px", "--c-done": "220px",
  });
  /* A widened shelf that also holds reading keeps the wide share. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: "blocked", reading })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": BALANCED, "--c-blocked": WORK, "--c-done": BALANCED,
  });
});

test("an open agent keeps its minimum width and an empty column folds to a strip in every grid mode", () => {
  const none = new Set<TaskStatus>();
  const assigned = new Set<TaskStatus>(["assigned"]);
  const blocked = new Set<TaskStatus>(["blocked"]);
  expect(kanbanColumnTracks("scroll", { overview: false, wide: null, reading: none, agents: assigned, strips: blocked })).toBeNull();
  /* An agent open in Assigned: the workspace never goes under the agent minimum. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading: none, agents: assigned })).toEqual({
    "--c-inbox": "220px", "--c-assigned": "minmax(var(--agent-min), 1fr)", "--c-blocked": "220px", "--c-done": "220px",
  });
  /* One open in a shelf holds the same minimum, balanced beside the others. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading: blocked, agents: blocked })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": "minmax(440px, 1fr)", "--c-blocked": "minmax(var(--agent-min), max(460px, var(--shelf-balanced)))", "--c-done": BALANCED,
  });
  /* An empty shelf is a strip that opens to the track it would have had. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading: none, agents: assigned, strips: blocked })).toEqual({
    "--c-inbox": "220px", "--c-assigned": "minmax(var(--agent-min), 1fr)", "--c-blocked": "var(--kb-open-blocked, var(--strip-w))", "--c-done": "220px",
    "--kb-track-blocked": "220px",
  });
  /* The wide share and reading are never folded. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: "blocked", reading: none, strips: blocked })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": BALANCED, "--c-blocked": WORK, "--c-done": BALANCED,
  });
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading: blocked, strips: blocked })?.["--c-blocked"]).toBe("minmax(420px, max(460px, var(--shelf-balanced)))");
});

test("an empty column draws as a strip and a filled one does not", () => {
  localStorage.clear();
  atBoardWidth(1440, () => {
    const { host } = mount([task("a", "assigned", "Merge the approved queue adapter")], NO_PORTS);
    const column = (status: string) => host.querySelector(`.column[data-status="${status}"]`)!;
    expect(column("blocked").classList.contains("strip")).toBe(true);
    expect(column("done").classList.contains("strip")).toBe(true);
    expect(column("assigned").classList.contains("strip")).toBe(false);
    expect(tracks(host).blocked).toBe("var(--kb-open-blocked, var(--strip-w))");
  });
  localStorage.clear();
});

test("in tabs every column is already full width, so no column draws the control", () => {
  const { host } = mount([task("d", "done", "Merge the approved queue adapter")], NO_PORTS);
  expect(host.querySelector("[data-board]")?.getAttribute("data-mode")).toBe("tabs");
  expect(host.querySelector("[data-col-width]")).toBeNull();
});

test("O folds and unfolds the orchestrator seat while no field holds the keys", () => {
  localStorage.clear();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(
    <KanbanBoard
      project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[]} drafts={[]}
      now={1_800_000_000} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}}
      seatRefs={null} mutationPorts={NO_PORTS}
      seat={() => <section data-fake-seat="" />}
    />,
  ));
  const folded = () => JSON.parse(localStorage.getItem("llv:kanban-seat:v2") ?? "{}").collapsed?.fixture;
  const press = (target: EventTarget) => flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true }) as unknown as Event));
  /* A short test window starts the seat folded; each press flips it. */
  press(document.body);
  const first = folded();
  expect(typeof first).toBe("boolean");
  press(document.body);
  expect(folded()).toBe(!first);
  /* Typing an «o» into the find field is typing. */
  press(host.querySelector("[data-kanban-search]")!);
  expect(folded()).toBe(!first);
  localStorage.clear();
});
