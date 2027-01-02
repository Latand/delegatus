import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { PipelinePorts } from "@/components/kanban/pipelinePorts";
import type { PatchBody, PatchResult, TaskMutationPorts } from "@/components/kanban/useTaskMutations";
import type { SchemeLayout } from "@/components/scheme/layout";
import type { setLocale as SetLocale, translate as Translate } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { ConversationDraftRequest } from "@/lib/pipelines/conversationDraftContract";
import type { ConversationDrafts as ConversationDraftsType } from "@/components/pipelines/conversationDraftClient";


/*
 * The task screen itself (#2072 slice 5, phone-kanban §3.5), mounted over the
 * real band projection and the desktop's model. The doors into it and what
 * its blocks and rows open are the dashboard's (`MobileTaskScreen.entry`);
 * this suite holds the screen's own contract:
 *
 *   - a task with seven pipelines: what needs the operator first, then
 *     running, provisioning and paused, the three completed behind one row;
 *   - the parked lane's answers are rows of its sheet (docs/design/calm-task-cards-build.md §4.2);
 *   - the status is a sheet, and a choice moves the task through the guarded
 *     mutation with a receipt whose Undo moves it back;
 *   - the title is edited in place and written as the task's text;
 *   - a live lane is its numbered stage list with "Open conversation", and
 *     the screen groups what it holds 24 px apart, 8 px inside (#2148).
 */

const NOW = 1_800_000_000;
const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element,
  HTMLTextAreaElement: dom.HTMLTextAreaElement, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent, PointerEvent: dom.PointerEvent, FocusEvent: dom.FocusEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
/* The DOM is in place before React loads: react-dom decides at load time
   whether the page has one, and without it typing never reaches onChange. */
for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { setLocale, translate } = await import("@/lib/i18n") as { setLocale: typeof SetLocale; translate: typeof Translate };
const { createPendingPipelineActs } = await import("./MobilePipelineScreen");
const { receipts, useReceipt } = await import("./MobileReceipt");
const { MobileTaskScreen } = await import("./MobileTaskScreen");
const { ConversationDrafts } = await import("@/components/pipelines/conversationDraftClient");
const { createMobileNav, MobileNavContext } = await import("./mobileNav");
const { fakeHistory } = await import("./mobileNavTestHistory");
const { takeRequestedStage } = await import("./pipelineStageRequest");
setLocale("en");
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 0));
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

let roots: Root[] = [];
beforeEach(() => {
  dom.document.body.replaceChildren();
  roots = [];
  receipts.dismiss();
});
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots = [];
  receipts.dismiss();
});

const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ago: number) => new Date((NOW - ago) * 1000).toISOString();

function file(index: number, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path: `/fixture/conversation-${index}.jsonl`, conversationId: `conversation_fixture_${index}`, title: `Conversation ${index}`,
    project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 600, size: 100,
    activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}

const role = { roleId: "builder", access: "read-write", promptScaffold: null };
function lane(id: string, state: Pipeline["state"], cursorState: string | null, ago: number, over: Record<string, unknown> = {}): Pipeline {
  const attempt = cursorState ? [{ stageId: "implement", attempts: [{
    n: 1, state: cursorState, startedAt: iso(ago + 300), completedAt: cursorState === "running" ? null : iso(ago), effectiveRole: role, activatedBy: null,
    verdict: cursorState === "needs_decision" ? { status: "fail", findings: ["The delta chain is rebuilt on the request thread."] } : null,
  }] }] : [];
  return {
    id, task: `Lane ${id}`, taskIds: ["t-many"], project: "fixture", repoDir: "/repo", worktreeDir: `/repo-${id}`, branch: `lane/${id}`,
    baseBranch: "main", baseRef: "main", lastPassedCommit: "", state, pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
    createdAt: iso(ago + 600), closedAt: state === "completed" ? iso(ago) : null,
    cursor: cursorState ? { stageId: "implement", state: cursorState, input: null, activatedBy: null } : null,
    stages: [{ id: "implement", kind: "run", effectiveRole: role, next: "review" }, { id: "review", kind: "run", effectiveRole: role, next: null }],
    runs: attempt,
    ...over,
  } as unknown as Pipeline;
}

const pipelines = [
  lane("running-a", "running", "running", 420),
  lane("done-a", "completed", "passed", 3_600),
  lane("paused-a", "paused", "passed", 7_200),
  lane("parked", "needs_decision", "needs_decision", 2_460),
  lane("done-b", "completed", "passed", 5_400),
  lane("provisioning-a", "provisioning", null, 60),
  lane("done-c", "completed", "passed", 9_000),
];

const theTask = {
  id: "t-many", project: "fixture", status: "assigned", placement: "unplaced", revision: "r-t-many-1",
  text: "Kanban: say what each pipeline of a task does\nThe phone names each lane of a task by its first prompt line.",
  assignments: [], createdAt: iso(86_400), updatedAt: iso(3_600),
} as unknown as BoardTask;

function layout(files: readonly FileEntry[]): SchemeLayout {
  const nodes = files.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  return {
    nodes, groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])), width: files.length * 648, height: 880,
  } as unknown as SchemeLayout;
}

function Receipt() {
  const receipt = useReceipt();
  return receipt ? <div data-test-receipt="">{receipt.text}{receipt.inverse ? <button type="button" data-test-undo="" onClick={() => receipts.undo()}>undo</button> : null}</div> : null;
}

function mount(ports: TaskMutationPorts, pipelinePorts: PipelinePorts, subject: BoardTask = theTask, extra: { absent?: boolean; files?: FileEntry[]; onOpen?: (file: FileEntry) => void; pipelines?: Pipeline[]; onOpenPipeline?: (pipeline: Pipeline) => void; conversationDrafts?: ConversationDraftsType } = {}) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  const nav = createMobileNav(fakeHistory("http://localhost/").host);
  nav.push({ kind: "task", id: subject.id });
  const files = [file(1), ...(extra.files ?? [])];
  const render = (subject: BoardTask) => flushSync(() => root.render(
    <MobileNavContext.Provider value={nav}>
      <MobileTaskScreen
        taskId={subject.id}
        layout={layout(files)}
        project="fixture"
        projectName="Fixture"
        groups={[]}
        manual={[]}
        files={files}
        flows={[]}
        pipelines={extra.pipelines ?? pipelines}
        tasks={[]}
        allTasks={extra.absent ? [] : [subject]}
        drafts={[]}
        now={NOW}
        seatRefs={null}
        mutationPorts={ports}
        acts={createPendingPipelineActs()}
        ports={pipelinePorts}
        onOpenConversation={extra.onOpen ?? (() => {})}
        onOpenPipeline={extra.onOpenPipeline ?? (() => {})}
        conversationDrafts={extra.conversationDrafts}
      />
      <Receipt />
    </MobileNavContext.Provider>,
  ));
  render(subject);
  return { host: host as unknown as HTMLElement, nav, render };
}

const q = (host: HTMLElement, selector: string) => host.querySelector(selector) as unknown as HTMLElement | null;
const qa = (host: HTMLElement, selector: string) => Array.from(host.querySelectorAll(selector)) as unknown as HTMLElement[];
const click = (element: HTMLElement | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.click());
};

function taskPorts(patches: Array<{ id: string; body: PatchBody }>, refuse = () => false): TaskMutationPorts {
  let stored = theTask;
  return {
    async patch(id, body): Promise<PatchResult> {
      patches.push({ id, body });
      await sleep(5);
      if (refuse()) return { ok: false, status: 500, error: "the store is read-only" };
      stored = { ...stored, ...("status" in body ? { status: body.status } : {}), ...("text" in body ? { text: body.text } : {}), ...("priority" in body ? { priority: body.priority === "normal" ? undefined : body.priority } : {}), ...("hold" in body ? { hold: body.hold } : {}), revision: `${(stored as BoardTask & { revision: string }).revision}+` } as BoardTask;
      return { ok: true, task: stored };
    },
    async read() { return stored; },
    changed() {},
  };
}
const noPipelinePorts: PipelinePorts = {
  async read() { return null; },
  async patch(_id, _body) { return { ok: false, status: 500, error: "not in this test" }; },
  refresh() {},
};

test("seven pipelines: the parked one first, then running, provisioning and paused, the three completed behind one row", () => {
  const { host } = mount(taskPorts([]), noPipelinePorts);
  const lanes = () => qa(host, "[data-phone-task-lane]").map((element) => element.getAttribute("data-phone-task-lane"));
  expect(lanes()).toEqual(["parked", "running-a", "provisioning-a", "paused-a"]);
  /* The parked lane leads, without the amber edge: its stop is its seat's. */
  expect(q(host, '[data-phone-task-lane="parked"]')!.getAttribute("data-needs")).toBeNull();
  const fold = q(host, "[data-phone-task-ended]")!;
  expect(fold.getAttribute("data-phone-task-ended")).toBe("3");
  expect(fold.textContent).toContain(en("mobile2.pipelines.completed", { count: 3 }));
  click(fold);
  expect(lanes()).toEqual(["parked", "running-a", "provisioning-a", "paused-a", "done-a", "done-b", "done-c"]);
  /* The bar says where the task stands. */
  expect(q(host, "[data-phone-task-context]")!.textContent).toBe(`${en("kanban.status.assigned")} · ${en("mobile2.task.pipelines", { count: 7 })}`);
  /* The title whole, the description one line. */
  expect(q(host, "[data-phone-task-title]")!.textContent).toBe("Kanban: say what each pipeline of a task does");
  expect(q(host, "[data-phone-task-description]")!.textContent).toContain("The phone names each lane of a task by its first prompt line.");
});

test("the parked lane's Skip and Retry are rows of its sheet, never buttons on the screen (docs/design/calm-task-cards-build.md §4.2)", () => {
  const { host, nav } = mount(taskPorts([]), noPipelinePorts);
  expect(qa(host, "[data-answer-action]")).toHaveLength(0);
  click(q(host, '[data-phone-task-lane="parked"] [data-pipeline-menu]'));
  expect(nav.getState().sheet).toBe("lane");
  const sheet = q(dom.document.body as unknown as HTMLElement, '[data-phone-task-lane-sheet="parked"]')!;
  expect(qa(sheet, "[data-phone-lane-answer]").map((row) => row.getAttribute("data-phone-lane-answer"))).toEqual(["skip-stage", "retry-stage"]);
  /* The operator's own lane: no manual-override caption. */
  expect(q(sheet, "[data-phone-lane-answers-caption]")).toBeNull();
});

test("the status is a sheet: a choice moves the task with a guarded write and a receipt whose Undo moves it back", async () => {
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const { host, nav } = mount(taskPorts(patches), noPipelinePorts);
  const pill = q(host, "[data-phone-task-status-pill]")!;
  expect(pill.getAttribute("data-phone-task-status-pill")).toBe("assigned");
  click(pill);
  expect(nav.getState().sheet).toBe("status");
  const sheet = q(dom.document.body as unknown as HTMLElement, "[data-phone-task-status-sheet]")!;
  expect(qa(sheet, "[data-phone-task-status]").map((row) => row.getAttribute("data-phone-task-status"))).toEqual(["inbox", "assigned", "blocked", "done"]);
  click(q(sheet, '[data-phone-task-status="blocked"]'));
  expect(nav.getState().sheet).toBe("status");
  const form = q(dom.document.body as unknown as HTMLElement, "[data-hold-editor]")!;
  expect(form).toBeTruthy();
  expect(q(host, "[data-phone-task-status-pill]")!.getAttribute("data-phone-task-status-pill")).toBe("assigned");
  const field = form.querySelector("input") as unknown as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { setter.call(field, "Choose the release"); field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event); });
  click(form.querySelector('[type="submit"]') as unknown as HTMLElement);
  expect(nav.getState().sheet).toBeNull();
  expect(q(host, "[data-phone-task-status-pill]")!.getAttribute("data-phone-task-status-pill")).toBe("blocked");
  expect(q(host, "[data-test-receipt]")).toBeNull();
  await sleep(20);
  expect(q(host, "[data-test-receipt]")!.textContent).toContain(en("mobile2.kanban.moved", { column: en("kanban.status.blocked") }));
  expect(patches).toHaveLength(1);
  expect(patches[0]!.body).toMatchObject({ status: "blocked", hold: { kind: "operator", note: "Choose the release" }, expectedRevision: "r-t-many-1" });
  click(q(host, "[data-test-undo]"));
  expect(q(host, "[data-phone-task-status-pill]")!.getAttribute("data-phone-task-status-pill")).toBe("assigned");
  await sleep(20);
  expect(patches.map((entry) => (entry.body as { status?: string }).status)).toEqual(["blocked", "assigned"]);
});

test("clearing a hold returns a task a cloud stage works on to In progress, and one nobody works on to the Inbox", async () => {
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const held = { ...theTask, status: "blocked", assignments: [], hold: { kind: "operator", note: "Choose the release", since: iso(60), by: "operator" } } as unknown as BoardTask;
  for (const subject of [{ ...held, cloudStarts: [{ key: "cloud-attempt", from: "inbox" as const }] }, held]) {
    const { host } = mount(taskPorts(patches), noPipelinePorts, subject);
    click(q(host, "[data-phone-task-status-pill]"));
    const sheets = qa(dom.document.body as unknown as HTMLElement, "[data-phone-task-status-sheet]");
    click(q(sheets.at(-1)!, '[data-phone-task-status="blocked"]'));
    const form = qa(dom.document.body as unknown as HTMLElement, "[data-hold-editor]").at(-1)!;
    click(qa(form, "button").find((button) => button.textContent === en("kanban.hold.clear"))!);
    await sleep(20);
  }
  expect(patches.map((entry) => entry.body)).toMatchObject([{ status: "assigned", hold: null }, { status: "inbox", hold: null }]);
});

test("the title is edited in place and written as the task's text, the description kept", async () => {
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const { host } = mount(taskPorts(patches), noPipelinePorts);
  click(q(host, "[data-phone-task-title]"));
  const field = q(host, '[data-phone-task-editor="title"] textarea') as unknown as HTMLTextAreaElement;
  expect(field).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(field, "Name every pipeline row by its first prompt line");
    field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  click(q(host, "[data-phone-task-edit-save]"));
  expect(q(host, "[data-phone-task-editor]")).toBeNull();
  await sleep(20);
  flushSync(() => {});
  expect(q(host, "[data-phone-task-title]")!.textContent).toBe("Name every pipeline row by its first prompt line");
  expect(patches).toHaveLength(1);
  expect(patches[0]!.body).toMatchObject({
    text: "Name every pipeline row by its first prompt line\nThe phone names each lane of a task by its first prompt line.",
    expectedRevision: "r-t-many-1",
  });
});

test("the phone shows a failed launch at once, with its error, and opens its launch view", () => {
  const subject = {
    ...theTask,
    id: "t-failed",
    assignments: [{ launchId: "launch-failed", conversationId: "conversation_failed", path: "spawn:launch-failed", panePid: null, state: "spawning", error: null, at: iso(120), engine: "claude" }],
  } as unknown as BoardTask;
  const placeholder = file(7, {
    path: "spawn:launch-failed", conversationId: "conversation_failed", mtime: NOW - 120,
    spawn: { launchId: "launch-failed", clientAttemptId: null, accountId: null, conversationId: "conversation_failed", state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached" },
  });
  const opened: string[] = [];
  const { host } = mount(taskPorts([]), noPipelinePorts, subject, { files: [placeholder], onOpen: (entry) => opened.push(entry.path) });
  /* Not an agent: the launch never ran. */
  expect(qa(host, "[data-phone-task-agent]").map((row) => row.getAttribute("data-phone-task-agent"))).not.toContain("spawn:launch-failed");
  const row = q(host, '[data-phone-task-launch-failed="launch-failed"]');
  expect(row?.textContent).toContain("Launch failed");
  expect(q(host, '[data-phone-launch-error="launch-failed"]')?.textContent).toBe("account limit reached");
  expect(q(host, '[data-phone-launch-dismiss="launch-failed"]')).not.toBeNull();
  click(q(host, '[data-phone-launch-open="launch-failed"]'));
  expect(opened).toEqual(["spawn:launch-failed"]);
});

test("the phone lists only what opens: a transcript the board did not load opens by its path, a launch that never started offers a Dismiss", async () => {
  const subject = {
    ...theTask,
    id: "t-ghost",
    text: "Exercise legacy spawn fixture",
    origin: { kind: "launch", key: "launch-ghost", refinement: "pending" },
    assignments: [
      /* A row from before launches reserved a conversation: it never minted one. */
      { launchId: "launch-ghost", path: null, panePid: null, state: "linked", error: null, at: iso(3_600), engine: "codex" },
      { conversationId: "conversation_elsewhere", path: "/elsewhere/conversation-9.jsonl", panePid: null, state: "linked", error: null, at: iso(3_600) },
    ],
  } as unknown as BoardTask;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ ok: true, task: subject }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, subject);
    /* The transcript off the board has no row of its own: it waits behind one line in the folded earlier section. */
    expect(qa(host, "[data-phone-task-not-loaded]").length).toBe(0);
    click(q(host, "[data-phone-task-past-toggle]"));
    click(q(host, "[data-phone-task-elsewhere-toggle]"));
    const open = qa(host, "[data-phone-task-not-loaded]");
    expect(open.length).toBe(1);
    click(open[0]!);
    const { formatConversationHash } = await import("@/lib/accounts/identity");
    expect(dom.location.hash).toBe(formatConversationHash({ conversationId: "conversation_elsewhere", path: "/elsewhere/conversation-9.jsonl" }));
    expect(qa(host, "[data-phone-task-unstarted]").map((row) => row.getAttribute("data-phone-task-unstarted"))).toEqual(["launch-ghost"]);
    click(q(host, '[data-phone-launch-dismiss="launch-ghost"]'));
    await sleep(5);
    expect(requests.filter((request) => request.method !== "GET")).toEqual([{ url: "/api/tasks/t-ghost/assignment", method: "PATCH", body: { launchId: "launch-ghost", conversationId: null, dismiss: "launch-did-not-start" } }]);
  } finally {
    globalThis.fetch = realFetch;
    dom.location.hash = "";
  }
});

test("the phone folds many conversations off the board into one line inside the earlier section, which lists nothing while folded and opens each from its list", async () => {
  const wall = Array.from({ length: 24 }, (_, index) => ({
    conversationId: `conversation_wall_${index}`, path: `/elsewhere/wall-${index}.jsonl`, panePid: null, state: "linked", error: null, at: iso(3_600 - index * 60),
  }));
  const subject = { ...theTask, id: "t-wall", assignments: wall } as unknown as BoardTask;
  /* The lanes of the task: finished attempts that make the Past attempts count. */
  const own = [lane("done-a", "completed", "passed", 3_600), lane("done-b", "completed", "passed", 5_400)].map((one) => ({ ...one, taskIds: ["t-wall"] }) as unknown as Pipeline);
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, subject, { pipelines: own });
    /* The finished attempts are the timeline's (docs/design/calm-task-cards-build.md §3). */
    expect(qa(host, '[data-chronology-kind="attempt-passed"]').length).toBe(2);
    /* Folded: the header alone, no line, no rows. */
    const section = q(host, "[data-phone-task-past]")!;
    expect(section.textContent).toBe(en("kanban.past.elsewhereHead", { count: 24 }));
    expect(qa(host, "[data-phone-task-elsewhere-toggle]").length).toBe(0);
    expect(qa(host, "[data-phone-task-not-loaded]").length).toBe(0);
    /* Open: no attempt rows, and one line. */
    click(q(host, "[data-phone-task-past-toggle]"));
    expect(qa(host, "[data-phone-task-past-row]").length).toBe(0);
    const lines = qa(host, "[data-phone-task-elsewhere-toggle]");
    expect(lines.length).toBe(1);
    expect(lines[0]!.textContent).toBe(`${en("kanban.past.elsewhere", { count: 24 })} · ${en("kanban.past.elsewhereShow")}`);
    expect(qa(host, "[data-phone-task-not-loaded]").length).toBe(0);
    /* Its list holds every one, and each opens. */
    click(lines[0]!);
    const listed = qa(host, "[data-phone-task-not-loaded]");
    expect(listed.length).toBe(24);
    click(listed[3]!);
    const { formatConversationHash } = await import("@/lib/accounts/identity");
    expect(dom.location.hash).toBe(formatConversationHash({ conversationId: "conversation_wall_3", path: "/elsewhere/wall-3.jsonl" }));
  } finally {
    dom.location.hash = "";
  }
});

test("earlier pipeline conversations name their stage, attempt, date and lane from the task's own records, with no request", () => {
  const row = (clientAttemptId: string, n: number) => ({ launchId: `launch-${n}`, clientAttemptId, path: null, conversationId: `conversation_${n}`, panePid: null, state: "linked", error: null, at: iso(9 * 86_400 - n * 3_600), engine: "codex" });
  const subject = { ...theTask, id: "t-earlier", assignments: [
    row("pipeline_0a1b2c3d_review_1", 1), row("pipeline_0a1b2c3d_review_2", 2), row("handshake_retry_1_pipeline_0a1b2c3d_review_2", 3), row("flow_9f8e7d6c_4b1d", 4),
  ] } as unknown as BoardTask;
  const own = lane("own", "completed", "passed", 3_600);
  own.taskIds = ["t-earlier"];
  own.runs[0]!.attempts[0]!.conversationId = "conversation_own";
  const requests: string[] = [];
  const fetched = G.fetch;
  G.fetch = (input: unknown) => { requests.push(String(input)); return Promise.reject(new Error("no request before the tap")); };
  try {
    for (const locale of ["en", "uk"] as const) {
      setLocale(locale);
      const { host } = mount(taskPorts([]), noPipelinePorts, subject, { pipelines: [own] });
      const before = requests.length;
      click(q(host, "[data-phone-task-earlier]"));
      const when = (ago: number) => new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date((NOW - ago) * 1000));
      const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(locale, key, params);
      const gone = t("mobile2.task.earlierLane", { id: "0a1b2c3d" });
      expect(qa(host, "[data-phone-task-not-loaded]").map((button) => Array.from(button.querySelectorAll("span > span")).map((line) => line.textContent))).toEqual([
        ["Implement", `${when(3_900)} · Lane own`],
        [t("roleCopy.reviewer.name"), `${when(9 * 86_400 - 4 * 3_600)} · ${t("mobile2.task.earlierLane", { id: "9f8e7d6c" })}`],
        ["Review · 2", `${when(9 * 86_400 - 3 * 3_600)} · ${t("mobile2.task.earlierRelaunch", { n: 1 })} · ${gone}`],
        ["Review · 2", `${when(9 * 86_400 - 2 * 3_600)} · ${gone}`],
        ["Review · 1", `${when(9 * 86_400 - 3_600)} · ${gone}`],
      ]);
      expect(requests.length).toBe(before);
      click(qa(host, "[data-phone-task-not-loaded]")[4]!);
      expect(dom.location.hash).toContain("conversation_1");
      dom.location.hash = "";
    }
  } finally {
    G.fetch = fetched;
    setLocale("en");
    dom.location.hash = "";
  }
});

test("the phone does not claim the task has no agents while its conversations are off the board", () => {
  const wall = Array.from({ length: 12 }, (_, index) => ({
    conversationId: `conversation_wall_${index}`, path: `/elsewhere/wall-${index}.jsonl`, panePid: null, state: "linked", error: null, at: iso(3_600 - index * 60),
  }));
  const subject = { ...theTask, id: "t-wall-only", assignments: wall } as unknown as BoardTask;
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, subject);
    expect(q(host, "[data-phone-task-agents]")!.textContent).not.toContain(en("mobile2.kanban.noAgents"));
    expect(qa(host, "[data-phone-task-not-loaded]").length).toBe(0);
  } finally {
    dom.location.hash = "";
  }
});

test("the phone folds several launches that did not start behind one summary row, opens it on tap, and offers Dismiss all", async () => {
  /* Days of stage attempts that started, each with its minted conversation
     and no path, beside five launches that did not: four that never minted a
     conversation and one whose receipt failed. */
  const stages = Array.from({ length: 27 }, (_, index) => ({
    launchId: `launch-stage-${index}`, clientAttemptId: index % 4 === 3 ? `handshake_retry_1_pipeline_old${index}_review_1` : `pipeline_old${index % 5}_build_${index + 1}`,
    conversationId: `conversation_stage_${index}`, path: null, panePid: null, state: "linked", error: null, at: iso(4 * 86_400 - index * 600), engine: "codex",
  }));
  const legacy = ["a", "b", "c", "d"].map((id) => ({ launchId: `launch-${id}`, path: null, panePid: null, state: "linked", error: null, at: iso(2 * 86_400), engine: "codex" }));
  const subject = {
    ...theTask,
    id: "t-lanes",
    assignments: [
      ...stages,
      ...legacy,
      { launchId: "launch-failed", conversationId: "conversation_failed", path: "spawn:launch-failed", panePid: null, state: "spawning", error: null, at: iso(120), engine: "claude" },
    ],
  } as unknown as BoardTask;
  const placeholder = file(7, {
    path: "spawn:launch-failed", conversationId: "conversation_failed", mtime: NOW - 120,
    spawn: { launchId: "launch-failed", clientAttemptId: null, accountId: null, conversationId: "conversation_failed", state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached" },
  });
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    await sleep(1);
    return new Response(JSON.stringify({ ok: true, task: subject }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, subject, { files: [placeholder] });
    /* The stage attempts: no launch row and no row each. */
    expect(qa(host, "[data-phone-task-not-loaded]").length).toBe(0);
    /* One summary row, folded. */
    expect(qa(host, "[data-phone-task-unstarted-summary]").map((row) => row.getAttribute("data-phone-task-unstarted-summary"))).toEqual(["5"]);
    expect(qa(host, "[data-phone-task-unstarted]").length).toBe(0);
    const toggle = q(host, "[data-phone-launches-toggle]")!;
    expect(toggle.textContent).toBe("5 launches did not start");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(qa(host, "[data-phone-task-unstarted]").map((row) => row.getAttribute("data-phone-task-unstarted"))).toEqual(["launch-failed", "launch-a", "launch-b", "launch-c", "launch-d"]);
    /* The failed one inside still carries its error and opens its launch view. */
    expect(q(host, '[data-phone-launch-error="launch-failed"]')?.textContent).toBe("account limit reached");
    expect(q(host, '[data-phone-launch-open="launch-failed"]')).not.toBeNull();
    click(toggle);
    expect(qa(host, "[data-phone-task-unstarted]").length).toBe(0);
    const all = q(host, "[data-phone-launches-dismiss-all]")!;
    expect(all.textContent).toBe("Dismiss all");
    click(all);
    for (let wait = 0; wait < 50 && requests.length < 5; wait += 1) await sleep(5);
    expect(requests).toEqual([
      { launchId: "launch-failed", conversationId: "conversation_failed" },
      ...["a", "b", "c", "d"].map((id) => ({ launchId: `launch-${id}`, conversationId: null })),
    ].map((body) => ({ url: "/api/tasks/t-lanes/assignment", method: "PATCH", body: { ...body, dismiss: "launch-did-not-start" } })));
  } finally {
    globalThis.fetch = realFetch;
  }
  /* The same row in Ukrainian. */
  setLocale("uk");
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, subject, { files: [placeholder] });
    expect(q(host, "[data-phone-launches-toggle]")?.textContent).toBe("5 запусків не стартували");
    expect(q(host, "[data-phone-launches-dismiss-all]")?.textContent).toBe("Прибрати всі");
  } finally {
    setLocale("en");
  }
});

test("a live lane is its numbered stage list: who runs each stage once, the current stage's report and Open conversation; its Stages line opens the pipeline screen, and a finished lane keeps its one-row chain (#2148)", () => {
  const stageFile = file(2, { title: "Implement the cache" });
  const running = lane("running-a", "running", "running", 420);
  (running.runs[0]!.attempts[0] as unknown as { agentPath: string; conversationId: string }).agentPath = stageFile.path;
  (running.runs[0]!.attempts[0] as unknown as { agentPath: string; conversationId: string }).conversationId = stageFile.conversationId!;
  const opened: string[] = [];
  const screens: string[] = [];
  const { host } = mount(taskPorts([]), noPipelinePorts, theTask, {
    files: [stageFile],
    pipelines: [running, lane("done-a", "completed", "passed", 3_600)],
    onOpen: (entry) => opened.push(entry.path),
    onOpenPipeline: (pipeline) => screens.push(pipeline.id),
  });
  const live = q(host, '[data-phone-task-lane="running-a"]')!;
  /* The stages, each drawn once, numbered, with who runs it on its own row. */
  const rows = qa(live, "ol.pb-stages > li.pb-stage");
  expect(rows.map((row) => [row.querySelector(".pb-num")?.textContent, row.querySelector(".pb-name")?.textContent])).toEqual([["1", "Implement"], ["2", "Review"]]);
  expect(rows.every((row) => row.querySelector("[data-engine-mark], [data-glyph-engine], .pb-ident-words") !== null)).toBe(true);
  expect(live.querySelector(".pb-chain, .pb-pills")).toBeNull();
  /* The screen above names the task and Attach lives on the pipeline screen,
     so the embedded list draws no heading and no Attach. */
  expect(live.querySelector(".pb-heading, [data-pipeline-heading], .pb-attach")).toBeNull();
  /* The current stage carries its report and the usual next tap. */
  const current = q(live, '[data-stage-current="1"]')!;
  expect(current.getAttribute("data-stage")).toBe("implement");
  expect(current.querySelector("[data-stage-now]")?.textContent).toContain("running");
  click(q(current, '[data-open-conversation="implement"]'));
  expect(opened).toEqual([stageFile.path]);
  /* A stage that has not started opens the pipeline screen on its own ⚙ sheet
     (docs/design/task-card-no-inline-conversations.md §6). */
  click(q(live, '[data-stage-open="review"]'));
  expect(screens).toEqual(["running-a"]);
  expect(takeRequestedStage("running-a")).toBe("review");
  screens.length = 0;
  /* The Stages line is the way into the pipeline screen, with the lane's ⋯. */
  const stages = q(live, '.pb-section-row [data-open-stages="running-a"]')!;
  expect(stages.textContent).toContain(en("mobile2.pipeline.stages"));
  click(stages);
  expect(screens).toEqual(["running-a"]);
  click(q(live, '.pb-section-row [data-pipeline-menu="running-a"]'));
  expect(q(host, '[data-phone-task-lane-sheet="running-a"]')).not.toBeNull();
  /* A finished lane keeps its one-row chain in its own card. */
  click(q(host, "[data-phone-task-ended]"));
  const done = q(host, '[data-phone-task-lane="done-a"]')!;
  expect(done.classList.contains("phone-lane")).toBe(true);
  expect(done.querySelector(".pb-chain")).not.toBeNull();
  expect(done.querySelector("ol.pb-stages")).toBeNull();
});

test("a cloud attempt opens the conversation screen from its lane and from the chronology, as a local one does", () => {
  const running = lane("running-a", "running", "running", 420);
  Object.assign(running.runs[0]!.attempts[0]!, { definition: { runtime: "claude-cloud" }, conversationId: null, agentPath: null,
    cloud: { phase: "polling", taskId: "session_fixture", taskUrl: "https://example.com/cloud/session_fixture", thread: { threadId: "session_fixture", turnId: "turn" } } });
  const done = lane("done-a", "completed", "passed", 3_600);
  Object.assign(done.runs[0]!.attempts[0]!, { definition: { runtime: "claude-cloud" }, conversationId: null, agentPath: null,
    cloud: { phase: "completed", taskId: "session_done", taskUrl: "https://example.com/cloud/session_done", thread: { threadId: "session_done", turnId: "turn" } } });
  const opened: FileEntry[] = [];
  const { host } = mount(taskPorts([]), noPipelinePorts, theTask, { pipelines: [running, done], onOpen: (entry) => opened.push(entry) });
  click(q(host, '[data-phone-task-lane="running-a"] [data-open-conversation="implement"]'));
  for (const row of qa(host, "button.chronology-open")) click(row);
  const paths = [...new Set(opened.map((entry) => entry.path))];
  expect(paths).toContain("cloud:running-a:implement:1");
  expect(paths).toContain("cloud:done-a:implement:1");
  expect(opened.every((entry) => entry.cloudAttempt !== undefined)).toBe(true);
});

test("the task screen groups what it holds: 24 px between the stages, the task with its agents and its history, 8 px inside each (#2148)", () => {
  const { host } = mount(taskPorts([]), noPipelinePorts);
  const groups = q(host, "[data-phone-task-groups]")!;
  expect(groups.className).toContain("gap-6");
  /* The title stands above the groups, 12 px from the first. */
  expect(q(host, "[data-phone-task-body]")!.className).toContain("gap-3");
  expect(q(host, "[data-phone-task-title]")!.closest("[data-phone-task-groups]")).toBeNull();
  const kids = Array.from(groups.children) as unknown as HTMLElement[];
  expect(kids[0]!.hasAttribute("data-phone-task-lanes")).toBe(true);
  const task = q(groups, '[data-phone-task-group="task"]')!;
  expect(task.className).toContain("gap-2");
  /* The description and the agents are one group. */
  expect(task.querySelector("[data-phone-task-description]")).not.toBeNull();
  expect(task.querySelector("[data-phone-task-agents]")!.className).toContain("gap-2");
  /* The history group draws nothing, and takes no gap, when it holds nothing. */
  const history = q(groups, '[data-phone-task-group="history"]')!;
  expect(history.className).toContain("empty:hidden");
});

test("priority is set from the task sheet: the menu's Priority row opens three levels, the choice is ticked at once and written on its own", async () => {
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const { nav } = mount(taskPorts(patches), noPipelinePorts, { ...theTask, status: "inbox" } as BoardTask);
  const body = dom.document.body as unknown as HTMLElement;
  flushSync(() => nav.openSheet("menu"));
  const row = q(body, '[data-phone-task-menu="priority"]')!;
  expect(row.textContent).toContain(en("kanban.priority"));
  /* The frequent actions are a row of cells, with what Hide leaves running in words under them; Priority and Colour are the rows after it, and the board's own menu is on the board. */
  expect(qa(body, "[data-phone-task-menu]").map((entry) => entry.getAttribute("data-phone-task-menu"))).toEqual(["rename", "details", "links", "hide", "priority", "colour"]);
  expect(qa(body, "[data-phone-task-menu-cells] > button").map((entry) => [entry.getAttribute("data-phone-task-menu"), entry.getAttribute("aria-label")])).toEqual([
    ["rename", en("kanban.rename")], ["details", en("kanban.details")], ["links", en("workLinks.attach")], ["hide", en("kanban.hideFromBoard")],
  ]);
  expect(q(body, '[data-phone-task-menu-note="hide"]')?.textContent).toBe(`${en("kanban.menu.cell.hide")}: ${en("kanban.hideNote")}`);
  click(row);
  const levels = () => qa(body, "[data-phone-task-priority]");
  expect(levels().map((entry) => [entry.getAttribute("data-phone-task-priority"), entry.textContent, entry.getAttribute("aria-checked")])).toEqual([
    ["high", en("kanban.priority.high"), "false"],
    ["normal", en("kanban.priority.normal"), "true"],
    ["low", en("kanban.priority.low"), "false"],
  ]);
  expect(levels().every((entry) => entry.getAttribute("role") === "menuitemradio")).toBe(true);
  click(q(body, '[data-phone-task-priority="high"]'));
  expect(nav.getState().sheet).toBeNull();
  await sleep(20);
  expect(patches).toHaveLength(1);
  expect(patches[0]!.body).toEqual({ priority: "high", expectedProject: "fixture", expectedRevision: "r-t-many-1" });

  /* Reopened, the sheet ticks what is now stored. */
  flushSync(() => nav.openSheet("menu"));
  click(q(body, '[data-phone-task-menu="priority"]'));
  expect(q(body, '[data-phone-task-priority][aria-checked="true"]')!.getAttribute("data-phone-task-priority")).toBe("high");
});

test("the tick notice offers a 44 px control that opens the project's seat tick sheet, and its close returns to the task", () => {
  const notice = {
    ...theTask,
    id: "t-tick-notice",
    text: "Тікер: кожні 30 хв до 18:00\nЧастота пробуджень цього проєкту змінена.\nmonitor-ref: seat-tick-settings",
  } as unknown as BoardTask;
  const { host, nav } = mount(taskPorts([]), noPipelinePorts, notice);
  const open = q(host, "[data-phone-task-tick-open]")!;
  expect(open.getAttribute("data-phone-task-tick-open")).toBe("fixture");
  expect(open.textContent).toContain(en("kanban.tickNotice.open"));
  /* A phone control is at least 44 px: the row's own minimum, not a link. */
  expect(open.className).toContain("min-h-12");
  expect(nav.getState().sheet).toBeNull();
  click(open);
  expect(nav.getState().sheet).toBe("tick");
  const sheet = q(dom.document.body as unknown as HTMLElement, "[data-testid='mobile-seat-tick-sheet']");
  expect(sheet).not.toBeNull();
  expect(q(dom.document.body as unknown as HTMLElement, "[data-mobile2-sheet='tick']")?.textContent ?? "").toContain("Fixture");
  flushSync(() => nav.closeSheet());
  expect(nav.getState().sheet).toBeNull();
  expect(nav.getState().stack.at(-1)).toEqual({ kind: "task", id: "t-tick-notice" });
});

test("an ordinary task has no tick control", () => {
  const { host } = mount(taskPorts([]), noPipelinePorts);
  expect(q(host, "[data-phone-task-tick-open]")).toBeNull();
});

/* The phone's «Ask» (the task chip button): the opened task's bottom bar puts
   this task into its project's orchestrator composer as a chip, then takes the
   operator to the seat's conversation, where ‹ comes back to this task. */
test("«Ask» attaches the task as a chip and opens the orchestrator's conversation", async () => {
  const { readTaskChips, resetTaskChipsForTests } = await import("@/components/orchestrator/taskChips");
  const { resetManagerIdentityForTest } = await import("@/components/voice/managerIdentity");
  const realFetch = globalThis.fetch;
  resetTaskChipsForTests();
  resetManagerIdentityForTest();
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) === "/api/orchestrator/seat?project=fixture") {
      return new Response(JSON.stringify({ exists: true, seat: { conversationId: "conversation_fixture_7" } }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const opened: string[] = [];
    const seat = file(7, { title: "Orchestrator" });
    const { host } = mount(taskPorts([]), noPipelinePorts, theTask, { files: [seat], onOpen: (entry) => opened.push(entry.path) });
    const ask = q(host, "[data-phone-task-ask-orchestrator]");
    expect(ask).not.toBeNull();
    expect(ask!.getAttribute("aria-label")).toContain("Kanban: say what each pipeline of a task does");
    expect(ask!.closest("[data-phone-task-bar]")).not.toBeNull();
    click(ask);
    expect(readTaskChips("fixture")).toMatchObject([{ id: "t-many", title: "Kanban: say what each pipeline of a task does" }]);
    await sleep(10);
    expect(opened).toEqual([seat.path]);
  } finally {
    globalThis.fetch = realFetch;
    resetTaskChipsForTests();
    resetManagerIdentityForTest();
  }
});

test("«Ask» carries the card's title, identifiers intact and capped at the desktop's length", async () => {
  const { readTaskChips, resetTaskChipsForTests } = await import("@/components/orchestrator/taskChips");
  resetTaskChipsForTests();
  const title = "request_attention: the target blinks, intent open opens the conversation (#1696) in __init__.py";
  const { host } = mount(taskPorts([]), noPipelinePorts, { ...theTask, text: `${title}\nBody.` } as BoardTask);
  click(q(host, "[data-phone-task-ask-orchestrator]"));
  expect(readTaskChips("fixture")).toMatchObject([{ id: "t-many", title: title.slice(0, 80).trim() }]);
  resetTaskChipsForTests();
});

test("«Ask» with no live seat to open still attaches the chip and says so", async () => {
  const { readTaskChips, resetTaskChipsForTests } = await import("@/components/orchestrator/taskChips");
  const { resetManagerIdentityForTest } = await import("@/components/voice/managerIdentity");
  const realFetch = globalThis.fetch;
  resetTaskChipsForTests();
  resetManagerIdentityForTest();
  globalThis.fetch = (async () => new Response(JSON.stringify({ exists: false, seat: null }), { status: 200 })) as unknown as typeof fetch;
  try {
    const opened: string[] = [];
    const { host } = mount(taskPorts([]), noPipelinePorts, theTask, { onOpen: (entry) => opened.push(entry.path) });
    click(q(host, "[data-phone-task-ask-orchestrator]"));
    await sleep(10);
    expect(readTaskChips("fixture").map((chip) => chip.id)).toEqual(["t-many"]);
    expect(opened).toEqual([]);
    expect(q(host, "[data-test-receipt]")!.textContent).toContain("Kanban: say what each pipeline of a task does");
  } finally {
    globalThis.fetch = realFetch;
    resetTaskChipsForTests();
    resetManagerIdentityForTest();
  }
});

test("«Ask» on a full composer attaches nothing, says so, and does not leave the task", async () => {
  const { addTaskChip, MAX_TASK_CHIPS, readTaskChips, resetTaskChipsForTests } = await import("@/components/orchestrator/taskChips");
  resetTaskChipsForTests();
  for (let n = 0; n < MAX_TASK_CHIPS; n += 1) addTaskChip("fixture", { id: `other-${n}`, title: `Other ${n}` });
  try {
    const opened: string[] = [];
    const { host } = mount(taskPorts([]), noPipelinePorts, theTask, { onOpen: (entry) => opened.push(entry.path) });
    click(q(host, "[data-phone-task-ask-orchestrator]"));
    await sleep(10);
    expect(readTaskChips("fixture")).toHaveLength(MAX_TASK_CHIPS);
    expect(readTaskChips("fixture").some((chip) => chip.id === "t-many")).toBe(false);
    expect(opened).toEqual([]);
    expect(q(host, "[data-test-receipt]")).not.toBeNull();
  } finally {
    resetTaskChipsForTests();
  }
});

test("the opened phone task shows the full passive note beneath its description", () => {
  const note = { text: "Review is running. The route checks are next.", author: { kind: "agent" as const, conversationId: "conversation_fixture" }, updatedAt: iso(120) };
  const { host } = mount(taskPorts([]), noPipelinePorts, { ...theTask, note });
  const line = q(host, "[data-task-note=full]");
  expect(line?.textContent).toContain(note.text);
  expect(line?.querySelectorAll("button,input,textarea")).toHaveLength(0);
  expect(line?.querySelector("time")?.getAttribute("datetime")).toBe(note.updatedAt);
  const description = q(host, "[data-phone-task-description]")!;
  expect(description.compareDocumentPosition(line!) & 4).toBe(4);
  const ask = q(host, "[data-phone-task-ask-orchestrator]");
  expect(ask?.closest("[data-phone-task-bar]")).not.toBeNull();
  expect(ask?.getAttribute("aria-label")).toBeTruthy();
});

test("«Pipeline from conversation…» on the phone: a create with no answer keeps its own source on the sheet row and asks again under the same key", async () => {
  const source = file(2, { title: "CSV export retry", cwd: "/repo/export" });
  const subject = { ...theTask, assignments: [{ conversationId: source.conversationId, path: source.path, panePid: null, state: "linked", error: null, at: iso(600) }] } as unknown as BoardTask;
  let branch = "fix/csv-export-retry";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (!String(url).startsWith("/api/pipelines/from-conversation")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ ok: true, source: { conversationId: source.conversationId, title: "CSV export retry", branch, head: "c".repeat(40), sourceRevision: `rev-${branch}`, canCreate: true } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const posts: ConversationDraftRequest[] = [];
  let keys = 0;
  const store = new ConversationDrafts({
    post: async (body) => { posts.push(body); return { kind: "unknown", error: "offline" }; },
    preview: async () => ({ kind: "failed", refusal: null }),
    apply: () => {},
    newKey: () => `key-${++keys}`,
  });
  try {
    const { nav } = mount(taskPorts([]), noPipelinePorts, subject, { files: [source], pipelines: [], conversationDrafts: store });
    const body = dom.document.body as unknown as HTMLElement;
    const row = () => q(body, '[data-phone-task-menu="fromConversation"]');
    flushSync(() => nav.openSheet("menu"));
    await sleep(20);
    /* The conversation's name, and its branch on a line of its own. */
    const hint = () => [q(body, "[data-phone-from-conversation-hint] > span:first-child")?.textContent, q(body, "[data-phone-from-conversation-hint] [data-branch-name]")?.textContent];
    expect(hint()).toEqual(["CSV export retry", "fix/csv-export-retry"]);
    click(row());
    await sleep(20);
    expect(nav.getState().sheet).toBeNull();
    expect(q(body, '[data-conversation-draft="unknown"]')?.textContent).toContain(en("kanban.fromConversation.unknown"));

    /* The conversation moved on; the sheet still names the request that may have landed, and asks for it again. */
    branch = "other-branch";
    flushSync(() => nav.openSheet("menu"));
    await sleep(20);
    expect([...hint(), q(body, '[data-phone-task-menu-note="fromConversation"]')?.textContent, (row() as HTMLButtonElement | null)?.disabled])
      .toEqual(["CSV export retry", "fix/csv-export-retry", en("kanban.fromConversation.unknownRow"), false]);
    click(row());
    await sleep(20);
    expect(posts.map((post) => [post.clientRequestId, post.sourceRevision])).toEqual([["key-1", "rev-fix/csv-export-retry"], ["key-1", "rev-fix/csv-export-retry"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an accepted creation joins its task without replacing the existing lanes or task navigation", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { resetFilesClientCacheForTests, reservePipelineCreation } = await import("@/hooks/useFiles");
  const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => Response.json({ error: "temporarily unavailable" }, { status: 503 }), { preconnect: () => {} });
  setTeamViewForTests({ mode: "solo", me: null, members: [], methods: {
    approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
  } });
  resetFilesClientCacheForTests(memoryFilesSnapshotStore());
  try {
    const accepted = buildPipeline({ id: "accepted-task", project: "fixture", task: "Accepted follow-up", taskIds: [theTask.id],
      repoDir: "/repo", srcPath: null, srcConversationId: null, stages: [], now: iso(0) });
    const reservation = reservePipelineCreation()!;
    expect(await reservation.accept(accepted, iso(0))).toBe(true);
    reservation.release();
    const { host, nav } = mount(taskPorts([]), noPipelinePorts);
    expect(q(host, '[data-creation="accepted-task"]')).not.toBeNull();
    expect(qa(host, "[data-phone-task-lane]").length).toBeGreaterThan(1);
    expect(q(host, "[data-phone-task-title]")?.textContent).toContain(theTask.text.split("\n")[0]);
    expect(nav.getState().stack.at(-1)?.kind).toBe("task");
  } finally {
    for (const root of roots) flushSync(() => root.unmount());
    roots = [];
    resetFilesClientCacheForTests(); setTeamViewForTests(null); globalThis.fetch = realFetch;
  }
});

test("a restored task waits without a guessed column, retries a failed read and shows gone only for an empty answer", async () => {
  const realFetch = globalThis.fetch;
  const answers: Array<(response: Response) => void> = [];
  globalThis.fetch = ((input: string) => String(input).startsWith("/api/tasks?id=")
    ? new Promise<Response>(resolve => answers.push(resolve))
    : Promise.resolve(Response.json({}))) as typeof fetch;
  try {
    const { host } = mount(taskPorts([]), noPipelinePorts, theTask, { absent: true, pipelines: [] });
    expect(q(host, "[data-phone-task-context]")).toBeNull();
    expect(q(host, "[data-task-read=loading][aria-busy=true]")?.textContent).toBe(en("common.loadingCap"));
    expect(q(host, "[data-phone-task-gone]")).toBeNull();
    answers.shift()!(new Response(null, { status: 500 }));
    await sleep(20);
    expect(q(host, "[data-task-read=failed]")?.textContent).toContain(en("kanban.taskReadFailed"));
    expect(q(host, "[data-phone-task-gone]")).toBeNull();
    click(q(host, "[data-task-read=failed] button"));
    expect(q(host, "[data-task-read=loading]")).not.toBeNull();
    answers.shift()!(Response.json({ tasks: [] }));
    await sleep(20);
    expect(q(host, "[data-phone-task-gone]")?.textContent).toBe(en("mobile2.task.gone"));
    expect(q(host, "[data-task-read]")).toBeNull();
  } finally { globalThis.fetch = realFetch; }
});

for (const recorded of [0, 30]) {
  test(`omitted details with ${recorded} recorded conversations offer one retry per failed read`, async () => {
    const realFetch = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = ((input: string) => {
      if (String(input).startsWith("/api/tasks?id=")) reads++;
      return Promise.resolve(new Response(null, { status: 500 }));
    }) as typeof fetch;
    try {
      const { host } = mount(taskPorts([]), noPipelinePorts, {
        ...theTask, id: `partial-${recorded}`, omitted: { details: true, recorded },
      }, { pipelines: [] });
      click(q(host, "[data-phone-task-details-toggle]"));
      await sleep(20);
      expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
      click(q(host, "[data-phone-task-details] [data-task-read=failed] button"));
      expect(q(host, "[data-task-read=loading]")).not.toBeNull();
      await sleep(20);
      expect(reads).toBe(2);
      expect(host.querySelectorAll("[data-task-read=failed] button")).toHaveLength(1);
    } finally { globalThis.fetch = realFetch; }
  });
}

test.each(["", "Local draft"])("a phone details edit preserves %j through partial reads and a conflict", async draft => {
  const fetcher = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => new Response(null, { status: 503 }), { preconnect: () => {} });
  try {
    const patches: Array<{ id: string; body: PatchBody }> = [];
    const { host, render } = mount(taskPorts(patches), noPipelinePorts, { ...theTask, details: "Original" });
    click(q(host, "[data-phone-task-details-toggle]"));
    click(q(host, "[data-phone-task-details-text]"));
    const field = q(host, '[data-phone-task-editor="details"] textarea') as HTMLTextAreaElement;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field, draft);
      field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    const next = { ...theTask, revision: "r2" };
    render({ ...next, details: undefined, omitted: { details: true } });
    flushSync(() => field.blur());
    click(q(host, "[data-phone-task-edit-save]"));
    await sleep(0);
    expect(patches).toEqual([]);
    expect(field.value).toBe(draft);
    render({ ...next, details: "Incoming" });
    click(q(host, "[data-phone-task-edit-save]"));
    expect(q(host, "[data-phone-task-edit-note]")?.textContent).toContain("Incoming");
    expect(patches).toEqual([]);
    click(q(host, "[data-phone-task-edit-save]"));
    await sleep(0);
    expect(patches.map(patch => patch.body)).toEqual([{ details: draft, expectedProject: "fixture", expectedRevision: "r2" }]);
  } finally { globalThis.fetch = fetcher; }
});
