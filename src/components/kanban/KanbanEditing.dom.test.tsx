import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { SeatRefs } from "@/lib/tasks/groupHide";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import type { AssignmentPorts } from "./kanbanAssignments";
import type { PatchBody, PatchResult, TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* Task editing on the kanban board (#1695 K4b), rendered by React against
   invented tasks and scripted task ports: inline title and description,
   colour, the group hide with Undo, column bulk hides, the seat's group and
   the Hidden tray. No route, store or state directory is touched. */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  FocusEvent: dom.FocusEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

/* React reads the DOM it runs in when it loads, so it loads after the window
   above exists; fields then change through React's own input events. */
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard } = await import("./KanbanBoard");
const { resetTaskIconLoaderForTests } = await import("@/components/tasks/taskIconLoader");
const { setLocale, translate } = await import("@/lib/i18n");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  setLocale("en");
});

const REV = (n: number) => ["task-v1:00000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const NOW = 1_800_000_000;

function task(id: string, status: TaskStatus, text: string, extra: Partial<BoardTask> & { revision?: string } = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text,
    status,
    ...(status === "done" ? { doneAt: new Date(NOW * 1000).toISOString() } : {}),
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-14T10:00:00.000Z",
    updatedAt: "2026-09-14T10:00:00.000Z",
    revision: REV(1),
    ...extra,
  } as BoardTask;
}

function conversation(index: number): FileEntry {
  return {
    path: `/fixture/conversation-${index}.jsonl`,
    conversationId: `conversation_fixture_${index}`,
    title: `Conversation ${index}`,
    project: "fixture",
    root: "claude-projects",
    kind: "session",
    fmt: "claude",
    engine: "claude",
    mtime: NOW - 600,
    size: 0,
    activity: "idle",
    proc: null,
    pid: null,
    parent: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
    name: `conversation-${index}`,
  } as FileEntry;
}

const assignment = (index: number) => ({ path: `/fixture/conversation-${index}.jsonl`, conversationId: `conversation_fixture_${index}`, panePid: null, state: "delivered" as const, error: null, at: "2026-09-14T10:00:00.000Z" });

interface Scripted {
  ports: TaskMutationPorts;
  patches: Array<{ id: string; body: PatchBody }>;
  /** The next answers, in order; an empty queue answers with the stored row changed as asked. */
  answers: Array<PatchResult | Promise<PatchResult>>;
}

function scripted(rows: () => readonly BoardTask[]): Scripted {
  const patches: Scripted["patches"] = [];
  const answers: Scripted["answers"] = [];
  let revision = 10;
  return {
    patches,
    answers,
    ports: {
      patch: async (id, body) => {
        patches.push({ id, body });
        const next = answers.shift();
        if (next) return next;
        const row = rows().find((candidate) => candidate.id === id)!;
        const { expectedProject: _project, expectedRevision: _revision, ...change } = body as PatchBody & Record<string, unknown>;
        const saved = { ...row, ...change, revision: REV((revision += 1)) } as BoardTask & Record<string, unknown>;
        if ("hide" in change) {
          delete saved.hide;
          if (change.hide) saved.groupHidden = { at: "2026-09-14T12:00:00.000Z", by: "operator", admitted: [] };
          else delete saved.groupHidden;
        }
        return { ok: true, task: saved };
      },
      read: async (id) => rows().find((candidate) => candidate.id === id) ?? null,
      changed: () => {},
    },
  };
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(tasks: BoardTask[], options: { ports?: TaskMutationPorts; seat?: SeatRefs | null; files?: FileEntry[]; manual?: FileEntry[]; closed?: string[]; onRestore?: (file: FileEntry) => void; assignments?: AssignmentPorts } = {}) {
  let current = tasks;
  let seat = options.seat ?? null;
  const server = scripted(() => current);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (next?: BoardTask[], nextSeat?: SeatRefs | null) => {
    if (next) current = next;
    if (nextSeat !== undefined) seat = nextSeat;
    flushSync(() => root.render(
      <KanbanBoard
        project="fixture"
        groups={[]}
        manual={options.manual ?? []}
        files={options.files ?? []}
        flows={[]}
        pipelines={[]}
        tasks={[]}
        allTasks={current}
        drafts={[]}
        now={NOW}
        loaded
        catalogFailures={0}
        selection={new Set()}
        onOpenConversations={() => {}}
        seatRefs={seat}
        closedPaths={options.closed}
        {...(options.onRestore ? { onRestoreConversation: options.onRestore } : {})}
        {...(options.assignments ? { assignmentPorts: options.assignments } : {})}
        mutationPorts={options.ports ?? server.ports}
        barTrail={testTrail}
      />,
    ));
  };
  render();
  return { host, render, server };
}

const cardEl = (host: HTMLElement, id: string) => [...host.querySelectorAll<HTMLElement>(".card")].find((card) => card.getAttribute("data-id") === `task:${id}`) ?? null;
const columnOf = (host: HTMLElement, id: string) => cardEl(host, id)?.closest<HTMLElement>(".column")?.dataset.status ?? null;
const receiptTexts = (host: HTMLElement) => [...host.querySelectorAll("[data-kanban-receipt] .msg")].map((node) => node.textContent);
const receiptAction = (host: HTMLElement, text: string) => [...host.querySelectorAll("[data-kanban-receipt]")].find((receipt) => receipt.querySelector(".msg")?.textContent === text)?.querySelector<HTMLElement>(".act") ?? null;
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
const key = (element: Element | null | undefined, name: string) => {
  expect(element).toBeTruthy();
  flushSync(() => element!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event));
};
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = field.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  flushSync(() => {
    setter.call(field, value);
    field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
};
const editor = (host: HTMLElement, id: string) => cardEl(host, id)?.querySelector<HTMLInputElement & HTMLTextAreaElement>("[data-card-editor]") ?? null;
const menuItem = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLElement>('.menu [role^="menuitem"]')].find((item) => item.querySelector(".lbl")?.firstChild?.textContent === label || item.querySelector(".cm-cap")?.textContent === label || item.getAttribute("aria-label") === label) ?? null;

test("a title is renamed in place: Enter saves the whole text with the guard, the card shows it at once, and focus stays on the card", async () => {
  const view = mount([task("a", "assigned", "Repair old links\nKeep the anchors stable")]);
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  const field = editor(view.host, "a")!;
  expect(field.value).toBe("Repair old links");
  expect(document.activeElement).toBe(field);
  type(field, "Repair every old link");
  key(field, "Enter");
  expect(cardEl(view.host, "a")?.querySelector(".title")?.textContent).toBe("Repair every old link");
  expect(cardEl(view.host, "a")?.getAttribute("data-pending")).toBe("1");
  expect(document.activeElement).toBe(cardEl(view.host, "a"));
  await tick();
  expect(view.server.patches).toEqual([{ id: "a", body: { text: "Repair every old link\nKeep the anchors stable", expectedProject: "fixture", expectedRevision: REV(1) } }]);
});

test("Esc cancels without a write; E edits the description and leaving the field saves it", async () => {
  const view = mount([task("a", "assigned", "Repair old links"), task("b", "assigned", "Write the release notes")]);
  const card = cardEl(view.host, "a")!;
  card.focus();
  key(card, "Enter");
  type(editor(view.host, "a")!, "Something else");
  key(editor(view.host, "a"), "Escape");
  expect(editor(view.host, "a")).toBeNull();
  expect(cardEl(view.host, "a")?.querySelector(".title")?.textContent).toBe("Repair old links");
  expect(document.activeElement).toBe(cardEl(view.host, "a"));

  key(cardEl(view.host, "a"), "e");
  const field = editor(view.host, "a")!;
  expect(field.tagName).toBe("TEXTAREA");
  type(field, "Keep the anchors stable");
  /* ⌘/Ctrl+Enter saves a description; a plain Enter is a new line. */
  key(field, "Enter");
  expect(editor(view.host, "a")).toBeTruthy();
  flushSync(() => cardEl(view.host, "b")!.focus());
  await tick();
  expect(editor(view.host, "a")).toBeNull();
  expect(view.server.patches.map((patch) => patch.body)).toEqual([{ text: "Repair old links\nKeep the anchors stable", expectedProject: "fixture", expectedRevision: REV(1) }]);
  /* Focus stays where the operator put it. */
  expect(document.activeElement).toBe(cardEl(view.host, "b"));
  expect(view.server.patches).toHaveLength(1);
});

test("a refused save keeps the draft with Retry and Discard, and the card shows the stored title again", async () => {
  const view = mount([task("a", "assigned", "Repair old links")]);
  view.server.answers.push({ ok: false, status: 500, error: "disk full" });
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Repair every old link");
  key(editor(view.host, "a"), "Enter");
  await tick();
  await tick();
  const notice = cardEl(view.host, "a")?.querySelector("[data-edit-failed]");
  expect(notice?.querySelector(".msg")?.textContent).toBe("Not saved: disk full. Your text is kept.");
  expect(cardEl(view.host, "a")?.querySelector(".title")?.textContent).toBe("Repair old links");
  expect([...notice!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Retry", "Discard"]);
  click([...notice!.querySelectorAll("button")][0]);
  await tick();
  await tick();
  expect(view.server.patches.map((patch) => (patch.body as { text: string }).text)).toEqual(["Repair every old link", "Repair every old link"]);
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-failed]")).toBeNull();
  expect(cardEl(view.host, "a")?.querySelector(".title")?.textContent).toBe("Repair every old link");

  /* An empty title is refused on the card before anything is sent. */
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "   ");
  key(editor(view.host, "a"), "Enter");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-failed] .msg")?.textContent).toBe("Not saved: A task needs a title. Your text is kept.");
  click([...cardEl(view.host, "a")!.querySelectorAll("[data-edit-failed] button")][1]);
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-failed]")).toBeNull();
  expect(view.server.patches).toHaveLength(2);
});

test("text an agent writes into the field being edited is offered beside the draft, never over it", async () => {
  const view = mount([task("a", "assigned", "Repair old links")]);
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Operator title");
  view.render([task("a", "assigned", "Agent title", { revision: REV(2) })]);
  await tick();
  expect(editor(view.host, "a")?.value).toBe("Operator title");
  const notice = cardEl(view.host, "a")?.querySelector("[data-edit-incoming]");
  expect(notice?.querySelector(".msg")?.textContent).toBe("An agent changed the title while you edit: «Agent title»");
  click([...notice!.querySelectorAll("button")].find((button) => button.textContent === "Use theirs"));
  expect(editor(view.host, "a")?.value).toBe("Agent title");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-incoming]")).toBeNull();
  expect(view.server.patches).toHaveLength(0);
});

test("a poll older than this device's own rename is not mistaken for an agent's title", async () => {
  const original = task("a", "assigned", "Repair old links");
  const view = mount([original]);
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Repair every old link");
  key(editor(view.host, "a"), "Enter");
  await tick();
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  expect(editor(view.host, "a")?.value).toBe("Repair every old link");
  /* A poll that left before the save lands with the old title. */
  view.render([{ ...original }]);
  await tick();
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-incoming]")).toBeNull();
  expect(editor(view.host, "a")?.value).toBe("Repair every old link");
});

test("a save that meets an agent's newer title is a conflict: the editor returns with the draft and their title", async () => {
  let stored = task("a", "assigned", "Repair old links");
  const patches: PatchBody[] = [];
  const ports: TaskMutationPorts = {
    patch: async (_id, body) => {
      patches.push(body);
      stored = task("a", "assigned", "Agent title", { revision: REV(3) });
      return { ok: false, status: 409, code: "TASK_REVISION_MISMATCH", error: "expectedRevision is stale" };
    },
    read: async () => stored,
    changed: () => {},
  };
  const view = mount([task("a", "assigned", "Repair old links")], { ports });
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Operator title");
  key(editor(view.host, "a"), "Enter");
  await tick();
  await tick();
  expect(editor(view.host, "a")?.value).toBe("Operator title");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-incoming] .msg")?.textContent).toBe("An agent changed the title while you edit: «Agent title»");
  expect(patches).toHaveLength(1);
});

test("× hides the group at once with a receipt and Undo, focus moves to the next card, and no assignment port is called", async () => {
  const calls: string[] = [];
  const assignments: AssignmentPorts = {
    link: async () => { calls.push("link"); return { ok: true }; },
    unlink: async () => { calls.push("unlink"); return { ok: true }; },
  } as unknown as AssignmentPorts;
  const tasks = [task("a", "done", "Merge the approved queue adapter", { updatedAt: "2026-09-14T11:00:00.000Z" }), task("b", "done", "Compact board stages")];
  const view = mount(tasks, { assignments });
  cardEl(view.host, "a")!.focus();
  key(cardEl(view.host, "a"), "h");
  expect(columnOf(view.host, "a")).toBeNull();
  expect(receiptTexts(view.host)).toContain("Hidden «Merge the approved queue adapter»");
  expect(hiddenCount(view.host)).toBe("1");
  expect(document.activeElement).toBe(cardEl(view.host, "b"));
  await tick();
  expect(view.server.patches).toEqual([{ id: "a", body: { hide: true, expectedProject: "fixture", expectedRevision: REV(1) } }]);

  click(receiptAction(view.host, "Hidden «Merge the approved queue adapter»"));
  expect(columnOf(view.host, "a")).toBe("done");
  await tick();
  expect(view.server.patches.map((patch) => (patch.body as { hide: boolean }).hide)).toEqual([true, false]);
  expect(receiptTexts(view.host)).toContain("«Merge the approved queue adapter» is back on the board");
  expect(calls).toEqual([]);
});

test("the group holding the seat has a lock instead of ×, H explains, and a stored hide cannot keep it off the board", async () => {
  const seat: SeatRefs = { conversationIds: ["conversation_fixture_1"], paths: [] };
  const view = mount([
    task("a", "assigned", "Keep the project moving", { assignments: [assignment(1)], groupHidden: { at: "2026-09-14T09:00:00.000Z", by: "agent", admitted: [] } }),
    task("b", "assigned", "Repair old links"),
  ], { seat });
  const card = cardEl(view.host, "a")!;
  expect(columnOf(view.host, "a")).toBe("assigned");
  expect(card.querySelector("[data-lock]")).toBeTruthy();
  expect(card.querySelector("[data-hide]")).toBeNull();
  expect(card.querySelector("[data-resurfaced=seat] .msg")?.textContent).toBe("Back on the board: it holds the orchestrator's conversation");
  expect(card.querySelector("[data-resurfaced=seat] button")).toBeNull();
  card.focus();
  key(card, "H");
  expect(receiptTexts(view.host)).toContain("«Keep the project moving» holds the orchestrator's conversation, so it stays on the board");
  click(card.querySelector("[data-menu]"));
  const hide = menuItem(view.host, "Hide from board");
  expect(hide?.getAttribute("aria-disabled")).toBe("true");
  /* The cell says why in words under the row of cells. */
  expect(view.host.querySelector('.menu [data-cm-note="hide"]')?.textContent).toBe("Hide: Holds the orchestrator's conversation, so it stays on the board");
  await tick();
  expect(view.server.patches).toHaveLength(0);
});

test("learning the seat on its first read shows its hidden group without announcing a return; a later designation announces it", async () => {
  const seat: SeatRefs = { conversationIds: ["conversation_fixture_1"], paths: [] };
  const hidden = { groupHidden: { at: "2026-09-14T09:00:00.000Z", by: "agent" as const, admitted: ["/fixture/conversation-1.jsonl", "conversation_fixture_1", "/fixture/conversation-2.jsonl", "conversation_fixture_2"] } };
  const tasks = [task("a", "assigned", "Keep the project moving", { assignments: [assignment(1)], ...hidden }), task("b", "assigned", "Repair old links", { assignments: [assignment(2)], ...hidden })];
  const view = mount(tasks, { seat: null });
  expect(columnOf(view.host, "a")).toBeNull();
  view.render(undefined, seat);
  await tick();
  expect(columnOf(view.host, "a")).toBe("assigned");
  expect(receiptTexts(view.host)).toEqual([]);
  /* The seat moves to b's conversation while the board is open. */
  view.render(undefined, { conversationIds: ["conversation_fixture_2"], paths: [] });
  await tick();
  expect(columnOf(view.host, "b")).toBe("assigned");
  expect(columnOf(view.host, "a")).toBeNull();
  expect(receiptTexts(view.host)).toEqual(["«Repair old links» is back on the board: it holds the orchestrator's conversation"]);
});

test("a hide the server refuses for the seat returns the card with the reason, and withdraws its Undo", async () => {
  const view = mount([task("a", "assigned", "Keep the project moving")]);
  view.server.answers.push({ ok: false, status: 409, code: "TASK_HIDE_PROTECTED", error: "holds the seat" });
  click(cardEl(view.host, "a")?.querySelector("[data-hide]"));
  expect(columnOf(view.host, "a")).toBeNull();
  await tick();
  await tick();
  expect(columnOf(view.host, "a")).toBe("assigned");
  expect(receiptTexts(view.host)).toEqual(["«Keep the project moving» holds the orchestrator's conversation, so it stays on the board"]);
});

for (const lang of ["en", "uk"] as const) test(`Hide finished tasks keeps working and seat groups, writes one task at a time, reports each refusal, and one Undo brings the rest back (${lang})`, async () => {
  setLocale(lang);
  const tr = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(lang, key, params);
  const seat: SeatRefs = { conversationIds: ["conversation_fixture_9"], paths: [] };
  const working = { ...conversation(2), activity: "live", proc: "running", pid: 4_401, mtime: NOW - 30 } as unknown as FileEntry;
  const tasks = [
    task("a", "done", "Merge the approved queue adapter"),
    task("b", "done", "Compact board stages"),
    task("c", "done", "Universal interrupt"),
    task("w", "done", "Finish responsive attachments", { assignments: [assignment(2)] }),
    task("s", "done", "Seat group", { assignments: [assignment(9)] }),
  ];
  const answers: Array<(result: PatchResult) => void> = [];
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const ports: TaskMutationPorts = {
    patch: (id, body) => {
      patches.push({ id, body });
      return new Promise((resolve) => answers.push(resolve));
    },
    read: async () => null,
    changed: () => {},
  };
  const view = mount(tasks, { ports, seat, files: [working], manual: [working] });
  expect(cardEl(view.host, "w")?.querySelector('[data-motion="working"]')?.textContent).toBe(tr("kanban.motion.workingN", { count: 1 }));
  expect(cardEl(view.host, "w")?.querySelector(".foot-meta.working")).toBeNull();
  click(view.host.querySelector('[data-colmenu="done"]'));
  const item = menuItem(view.host, tr("kanban.hideFinished", { count: 3 }));
  expect(item?.querySelector(".why")?.textContent).toBe(tr("kanban.hideFinishedKeeps", { count: 1 }));
  click(item);
  expect(["a", "b", "c"].map((id) => columnOf(view.host, id))).toEqual([null, null, null]);
  expect(columnOf(view.host, "w")).toBe("done");
  expect(columnOf(view.host, "s")).toBe("done");
  const text = tr("kanban.hiddenFinishedKept", { count: 3, kept: 1 });
  expect(receiptTexts(view.host)).toContain(text);
  await tick();
  expect(patches.map((patch) => patch.id)).toHaveLength(1);
  const first = patches[0]!.id;
  answers[0]!({ ok: false, status: 409, code: "TASK_HIDE_PROTECTED", error: "holds the seat" });
  await tick();
  expect(patches).toHaveLength(2);
  answers[1]!({ ok: true, task: task(patches[1]!.id, "done", "x", { revision: REV(2), groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } }) });
  await tick();
  expect(patches).toHaveLength(3);
  answers[2]!({ ok: true, task: task(patches[2]!.id, "done", "x", { revision: REV(2), groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } }) });
  await tick();
  expect(columnOf(view.host, first)).toBe("done");
  const titles: Record<string, string> = { a: "Merge the approved queue adapter", b: "Compact board stages", c: "Universal interrupt" };
  expect(receiptTexts(view.host)).toContain(tr("kanban.hideProtected", { title: titles[first]! }));

  click(receiptAction(view.host, text));
  await tick();
  expect(patches.slice(3).map((patch) => [patch.id, (patch.body as { hide: boolean }).hide])).toEqual([[patches[1]!.id, false]]);
  /* The server keeps the first group hidden: the undo names it with Retry,
     the next unhide still goes out, and the count leaves it out. */
  answers[3]!({ ok: false, status: 500, error: "disk full" });
  await tick();
  expect(patches.slice(4).map((patch) => [patch.id, (patch.body as { hide: boolean }).hide])).toEqual([[patches[2]!.id, false]]);
  answers[4]!({ ok: true, task: task(patches[2]!.id, "done", "x", { revision: REV(3) }) });
  await tick();
  await tick();
  const refusedText = tr("kanban.showFailed", { title: titles[patches[1]!.id]!, error: "disk full" });
  expect(refusedText).toContain(`«${titles[patches[1]!.id]}»`);
  expect(receiptTexts(view.host)).toContain(refusedText);
  expect(receiptAction(view.host, refusedText)?.textContent).toBe(tr("kanban.retry"));
  expect(receiptTexts(view.host)).toContain(tr("kanban.backOnBoardMany", { count: 1 }));
  expect(receiptTexts(view.host)).not.toContain(tr("kanban.backOnBoardMany", { count: 2 }));
  expect(columnOf(view.host, patches[1]!.id)).toBeNull();
  expect(columnOf(view.host, patches[2]!.id)).toBe("done");
});

test("an Undo of Hide finished tasks that fails for several groups counts them, with Retry", async () => {
  const tasks = [task("a", "done", "Merge the approved queue adapter"), task("b", "done", "Compact board stages")];
  const answers: Array<(result: PatchResult) => void> = [];
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const ports: TaskMutationPorts = {
    patch: (id, body) => {
      patches.push({ id, body });
      return new Promise((resolve) => answers.push(resolve));
    },
    read: async () => null,
    changed: () => {},
  };
  const view = mount(tasks, { ports });
  click(view.host.querySelector('[data-colmenu="done"]'));
  click(menuItem(view.host, "Hide finished tasks (2)"));
  const text = "Hidden 2 finished tasks";
  for (let at = 0; at < 2; at += 1) {
    await tick();
    answers[at]!({ ok: true, task: task(patches[at]!.id, "done", "x", { revision: REV(2), groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } }) });
  }
  await tick();
  click(receiptAction(view.host, text));
  for (let at = 2; at < 4; at += 1) {
    await tick();
    answers[at]!({ ok: false, status: 500, error: "disk full" });
  }
  await tick();
  await tick();
  expect(patches.slice(2).map((patch) => (patch.body as { hide: boolean }).hide)).toEqual([false, false]);
  expect(receiptAction(view.host, "Couldn't show 2 tasks: disk full")?.textContent).toBe("Retry");
  expect(translate("uk", "kanban.showFailedMany", { count: 2, error: "disk full" })).toBe("Не вдалося показати 2 задачі: disk full");
  expect(columnOf(view.host, "a")).toBeNull();
  expect(columnOf(view.host, "b")).toBeNull();
});

test("colour comes from the card menu or C, shows at once, and is written on its own", async () => {
  const view = mount([task("a", "inbox", "Write the release notes")]);
  click(cardEl(view.host, "a")?.querySelector("[data-menu]"));
  /* The colours are behind Appearance, which names the one chosen and opens in place. */
  const appearance = view.host.querySelector<HTMLElement>('.menu [data-cm-section="appearance"]');
  expect([appearance?.querySelector(".cm-val")?.textContent, appearance?.getAttribute("aria-expanded")]).toEqual(["No colour", "false"]);
  click(appearance);
  const swatches = [...view.host.querySelectorAll<HTMLElement>(".menu .swatch")];
  expect(swatches.map((swatch) => swatch.getAttribute("aria-label"))).toEqual(["No colour", "Coral", "Amber", "Lime", "Teal", "Sky", "Violet", "Pink", "Slate"]);
  expect(swatches[0]!.getAttribute("aria-checked")).toBe("true");
  click(swatches.find((swatch) => swatch.dataset.swatch === "sky"));
  expect(cardEl(view.host, "a")?.getAttribute("data-color")).toBe("sky");
  await tick();
  expect(view.server.patches.map((patch) => patch.body)).toEqual([{ color: "sky", expectedProject: "fixture", expectedRevision: REV(1) }]);

  cardEl(view.host, "a")!.focus();
  key(cardEl(view.host, "a"), "c");
  expect(view.host.querySelector('.menu[aria-label="Colour"] .swatch[aria-checked="true"]')?.getAttribute("data-swatch")).toBe("sky");
  click(view.host.querySelector('.menu .swatch[data-swatch="none"]'));
  expect(cardEl(view.host, "a")?.getAttribute("data-color")).toBe("none");
  await tick();
  expect((view.server.patches[1]!.body as { color: string }).color).toBe("none");
});

test("an icon leads the title and comes from the card's own icon, the card menu or I; it shows at once and is written on its own", async () => {
  resetTaskIconLoaderForTests(async (names) => Object.fromEntries(names.map((name) => [name, [["path", { d: `M0 0 ${name}`, key: name }]]])));
  const view = mount([task("a", "inbox", "Fix the crash"), task("b", "inbox", "Quiet evening", { icon: "rocket" })]);
  const head = (id: string) => cardEl(view.host, id)!.querySelector(".head")!;
  const shownIcon = (id: string) => head(id).querySelector("[data-task-icon]");
  /* Before the title, in its own box: stored, else the title's suggestion. */
  expect(head("a").firstElementChild?.classList.contains("task-icon")).toBe(true);
  expect(head("a").firstElementChild?.nextElementSibling?.classList.contains("title")).toBe(true);
  expect([shownIcon("a")?.getAttribute("data-task-icon"), shownIcon("a")?.getAttribute("data-icon-source")]).toEqual(["bug", "suggested"]);
  expect([shownIcon("b")?.getAttribute("data-task-icon"), shownIcon("b")?.getAttribute("data-icon-source")]).toEqual(["rocket", "stored"]);
  expect(head("a").querySelector("[data-icon-menu]")?.getAttribute("aria-label")).toBe("Change the icon of «Fix the crash»");

  click(head("a").querySelector("[data-icon-menu]"));
  const picker = view.host.querySelector(".popover.icon-popover [data-task-icon-picker]");
  expect(picker).toBeTruthy();
  expect(document.activeElement).toBe(picker!.querySelector("[data-task-icon-search]"));
  /* The suggestion the card shows is offered first, marked, while nothing is stored. */
  expect(picker!.querySelector("[data-icon-choice]")?.getAttribute("data-icon-choice")).toBe("bug");
  expect(picker!.querySelector("[data-suggested]")?.getAttribute("data-icon-choice")).toBe("bug");
  click(picker!.querySelector('[data-icon-choice="rocket"]'));
  expect(view.host.querySelector(".icon-popover")).toBeNull();
  expect([shownIcon("a")?.getAttribute("data-task-icon"), shownIcon("a")?.getAttribute("data-icon-source")]).toEqual(["rocket", "stored"]);
  await tick();
  expect(view.server.patches.map((patch) => patch.body)).toEqual([{ icon: "rocket", expectedProject: "fixture", expectedRevision: REV(1) }]);

  /* I opens it from the keyboard; «No icon» clears it and the quiet default returns. */
  cardEl(view.host, "b")!.focus();
  key(cardEl(view.host, "b"), "i");
  click(view.host.querySelector(".icon-popover [data-icon-choice-none]"));
  expect([shownIcon("b")?.getAttribute("data-task-icon"), shownIcon("b")?.getAttribute("data-icon-source")]).toEqual(["circle-dashed", "default"]);
  await tick();
  expect(view.server.patches[1]!.body).toEqual({ icon: "none", expectedProject: "fixture", expectedRevision: REV(1) });

  /* The card menu names it beside the colour. */
  click(cardEl(view.host, "a")?.querySelector("[data-menu]"));
  click(view.host.querySelector('.menu [data-cm-section="appearance"]'));
  click(menuItem(view.host, "Icon…"));
  await tick();
  expect(view.host.querySelector(".icon-popover [data-icon-choice=\"rocket\"]")?.getAttribute("aria-pressed")).toBe("true");
});

test("the Hidden tray lists hidden groups, empty tasks and closed conversations, and each comes back from it", async () => {
  const closed = conversation(7);
  const restored: string[] = [];
  const view = mount([
    task("a", "done", "Merge the approved queue adapter", { assignments: [assignment(3)], groupHidden: { at: "2026-09-14T09:00:00.000Z", by: "agent", admitted: ["/fixture/conversation-3.jsonl", "conversation_fixture_3"] } }),
    task("b", "done", "An old empty task", { board: "hidden" }),
    task("c", "inbox", "Write the release notes"),
  ], { files: [closed], closed: [closed.path, "/fixture/not-on-this-board.jsonl"], onRestore: (file) => restored.push(file.path) });
  expect(hiddenCount(view.host)).toBe("3");
  /* Hidden is a row of ⋯, and its tray opens under ⋯. */
  click(view.host.querySelector("[data-bar-more-hidden]"));
  await tick();
  const tray = view.host.querySelector(".popover.hidden-tray")!;
  expect([...tray.querySelectorAll(".sec-label")].map((node) => node.textContent)).toEqual(["Hidden groups", "Empty tasks off the board", "Closed conversations"]);
  expect(tray.querySelector("[data-hidden-group=a] .meta")?.textContent).toContain("Hidden by an agent");
  expect(tray.querySelector("[data-hidden-task=b] .title")?.textContent).toBe("An old empty task");
  expect(tray.querySelector(`[data-closed-conversation="${closed.path}"] .title`)?.textContent).toBe("Conversation 7");

  click(tray.querySelector("[data-hidden-group=a] .show"));
  expect(columnOf(view.host, "a")).toBe("done");
  await tick();
  expect(view.server.patches).toEqual([{ id: "a", body: { hide: false, expectedProject: "fixture", expectedRevision: REV(1) } }]);

  click(view.host.querySelector("[data-bar-more-hidden]"));
  await tick();
  click(view.host.querySelector(`.hidden-tray [data-closed-conversation="${closed.path}"] .show`));
  expect(restored).toEqual([closed.path]);
  expect(receiptTexts(view.host)).toContain("«Conversation 7» is back on the board");
});

test("an older finished task opens from the Hidden tray as its card, with nothing written and a receipt only once the card stands", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { useFiles } = await import("@/hooks/useFiles");
  /* The summary carries no task of the project and leaves two older ones out. */
  const board = scriptOlderTasks("fixture", 2);
  const server = scripted(() => []);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  function Page() {
    const data = useFiles();
    return (
      <KanbanBoard project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={data.tasks}
        drafts={[]} now={NOW} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null}
        mutationPorts={server.ports} barTrail={testTrail} />
    );
  }
  const openTray = async () => {
    click(host.querySelector("[data-bar-more-hidden]"));
    await until(() => board.waiting() > 0, "the older page");
  };
  const olderRows = () => [...host.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
  const full = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}` });
  try {
    flushSync(() => root.render(<Page />));
    await until(() => hiddenCount(host) === "2", "the count of older tasks");
    await openTray();
    await board.answer(tasksAnswer(olderTask("kept", "fixture"), olderTask("gone", "fixture")));
    expect(olderRows()).toEqual(["kept", "gone"]);

    // Show reads the full record; until it answers nothing is claimed.
    click(host.querySelector("[data-older-task=kept] .show"));
    await until(() => board.waiting() > 0, "the full record read");
    expect(new URL(board.asked.at(-1)!, "http://localhost").searchParams.getAll("id")).toEqual(["kept"]);
    expect(host.querySelector(".hidden-tray")).toBeNull();
    expect(cardEl(host, "kept")).toBeNull();
    expect(receiptTexts(host)).toEqual([]);
    await board.answer(Response.json({ tasks: [full("kept")] }));
    await until(() => cardEl(host, "kept") !== null, "the opened card");
    // The card stands in Done although the task finished long before the board's window.
    expect(columnOf(host, "kept")).toBe("done");
    expect(cardEl(host, "kept")?.querySelector(".title")?.textContent).toBe("Invoice kept");
    await until(() => receiptTexts(host).length > 0, "the receipt");
    expect(receiptTexts(host)).toEqual(["«Invoice kept» is back on the board"]);
    // It was a read: no board preference, no completion date, nothing else was sent.
    expect(server.patches).toEqual([]);
    expect(board.asked.every((url) => url.startsWith("/api/tasks?"))).toBe(true);
    expect(hiddenCount(host)).toBe("1");

    // A read the server refuses says so, offers Retry, and draws no card.
    await openTray();
    await board.answer(tasksAnswer(olderTask("gone", "fixture")));
    expect(olderRows()).toEqual(["gone"]);
    click(host.querySelector("[data-older-task=gone] .show"));
    await board.answer(new Response("busy", { status: 503 }));
    const failed = "Couldn't show «Invoice gone»: The task could not be read.";
    await until(() => receiptTexts(host).includes(failed), "the failure receipt");
    expect(cardEl(host, "gone")).toBeNull();
    expect(receiptTexts(host)).not.toContain("«Invoice gone» is back on the board");
    // Retry asks again; a task the server no longer answers is said to be gone.
    click(receiptAction(host, failed));
    await board.answer(Response.json({ tasks: [] }));
    const gone = "Couldn't show «Invoice gone»: This task is no longer available.";
    await until(() => receiptTexts(host).includes(gone), "the gone receipt");
    expect(receiptAction(host, gone)).toBeNull();
    expect(cardEl(host, "gone")).toBeNull();
    expect(columnOf(host, "kept")).toBe("done");
    expect(server.patches).toEqual([]);
    expect(board.waiting()).toBe(0);
  } finally {
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    board.restore();
  }
});

test("Show on a finished task past its retention reads its record from the tray's own list: a task a link already opened stands in Done once with nothing written, a stalled read offers Retry and a task that is gone says so, while a task inside its retention keeps the stored preference", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { openOlderTaskRecord, useFiles } = await import("@/hooks/useFiles");
  /* The summary leaves three older tasks out; one task finished inside its
     retention was taken off the board. */
  const board = scriptOlderTasks("fixture", 3);
  const recent = [task("n1", "done", "Taken off the board", { board: "hidden" })];
  const server = scripted(() => recent);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  function Page() {
    const data = useFiles();
    return (
      <KanbanBoard project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[...recent, ...data.tasks]}
        drafts={[]} now={NOW} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null}
        mutationPorts={server.ports} barTrail={testTrail} />
    );
  }
  const full = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}` });
  /* The task is opened by its id, as a task link opens it. */
  const openById = async (id: string) => {
    const read = openOlderTaskRecord(id);
    await board.answer(Response.json({ tasks: [full(id)] }));
    expect(await read).toBe(true);
  };
  const openTray = async () => {
    click(host.querySelector("[data-bar-more-hidden]"));
    await until(() => board.waiting() > 0, "the older page");
    await board.answer(tasksAnswer(olderTask("other", "fixture")));
  };
  const ordinaryRows = () => [...host.querySelectorAll("[data-hidden-task]")].map((row) => row.getAttribute("data-hidden-task"));
  const cards = (id: string) => [...host.querySelectorAll(".card")].filter((card) => card.getAttribute("data-id") === `task:${id}`).length;
  try {
    flushSync(() => root.render(<Page />));
    await until(() => hiddenCount(host) === "4", "the count of hidden tasks");
    await openById("byid");
    await openById("lost");
    // Each is a row of the tray's own list now, and no longer one of the older count.
    expect({ hidden: hiddenCount(host), card: cards("byid") }).toEqual({ hidden: "4", card: 0 });
    await openTray();
    expect({ ordinary: ordinaryRows(), older: [...host.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task")) })
      .toEqual({ ordinary: ["n1", "byid", "lost"], older: ["other"] });

    // Show reads the record again. Nothing is written and nothing is claimed.
    click(host.querySelector("[data-hidden-task=byid] .show"));
    await until(() => board.waiting() > 0, "the record read");
    expect(new URL(board.asked.at(-1)!, "http://localhost").searchParams.getAll("id")).toEqual(["byid"]);
    expect({ patches: server.patches, receipts: receiptTexts(host), card: cards("byid") }).toEqual({ patches: [], receipts: [], card: 0 });

    // The read is never answered: its deadline passes, and the receipt offers Retry.
    await board.expire();
    const failed = "Couldn't show «Invoice byid»: The task could not be read.";
    await until(() => receiptTexts(host).includes(failed), "the failure receipt");
    expect(cards("byid")).toBe(0);

    // Retry reads again. The card stands in Done once, and only then the board says so.
    click(receiptAction(host, failed));
    await until(() => board.waiting() > 0, "the retried read");
    await board.answer(Response.json({ tasks: [full("byid")] }));
    await until(() => receiptTexts(host).includes("«Invoice byid» is back on the board"), "the receipt");
    expect({ card: cards("byid"), column: columnOf(host, "byid"), hidden: hiddenCount(host), patches: server.patches })
      .toEqual({ card: 1, column: "done", hidden: "3", patches: [] });

    // A task the server no longer answers is said to be gone, with no Retry and no card.
    await openTray();
    expect(ordinaryRows()).toEqual(["n1", "lost"]);
    click(host.querySelector("[data-hidden-task=lost] .show"));
    await board.answer(Response.json({ tasks: [] }));
    const gone = "Couldn't show «Invoice lost»: This task is no longer available.";
    await until(() => receiptTexts(host).includes(gone), "the gone receipt");
    expect(receiptAction(host, gone)).toBeNull();
    expect({ card: cards("lost"), patches: server.patches }).toEqual({ card: 0, patches: [] });

    // A task inside its retention keeps the stored preference: one write and no read, and its refusal says why with Retry.
    await openTray();
    const asked = board.asked.length;
    server.answers.push({ ok: false, status: 500, error: "the write was refused" });
    click(host.querySelector("[data-hidden-task=n1] .show"));
    const refused = "Couldn't show «Taken off the board»: the write was refused";
    await until(() => receiptTexts(host).includes(refused), "the refused write");
    expect(receiptAction(host, refused)).not.toBeNull();
    expect(server.patches).toEqual([{ id: "n1", body: { board: "shown", expectedProject: "fixture", expectedRevision: REV(1) } }]);
    expect(board.asked).toHaveLength(asked);
    expect(board.waiting()).toBe(0);
  } finally {
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    board.restore();
  }
});

test("Show on an older finished task whose group was hidden stands its card in Done once with nothing written, and a hide made after it hides the group again", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { acceptTaskEchoSnapshot, readBoardTasks, useFiles } = await import("@/hooks/useFiles");
  /* The summary carries no task of the project and leaves two older ones out;
     one of them finished in a group the operator had hidden. */
  const board = scriptOlderTasks("fixture", 2);
  const stored = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}`,
    groupHidden: { at: "2026-11-03T00:00:00.000Z", by: "operator", admitted: [] } }) as BoardTask;
  const server = scripted(() => readBoardTasks());
  /* The browser's own port hands the stored row of a write to the catalog cache. */
  const ports: TaskMutationPorts = { ...server.ports, patch: async (id, body) => {
    const result = await server.ports.patch(id, body);
    if (result.ok) acceptTaskEchoSnapshot(result.task);
    return result;
  } };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  function Page() {
    const data = useFiles();
    return (
      <KanbanBoard project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={data.tasks}
        drafts={[]} now={NOW} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null}
        mutationPorts={ports} barTrail={testTrail} />
    );
  }
  const doneCards = () => [...host.querySelectorAll<HTMLElement>('.column[data-status="done"] .card')].map((card) => card.getAttribute("data-id"));
  try {
    flushSync(() => root.render(<Page />));
    await until(() => hiddenCount(host) === "2", "the count of older tasks");
    click(host.querySelector("[data-bar-more-hidden]"));
    await until(() => board.waiting() > 0, "the older page");
    await board.answer(tasksAnswer(stored("kept"), olderTask("other", "fixture")));
    expect(host.querySelector("[data-hidden-group]")).toBeNull();

    // One press: the card itself stands in Done, counted once, and only then the board says so.
    click(host.querySelector("[data-older-task=kept] .show"));
    await board.answer(Response.json({ tasks: [stored("kept")] }));
    await until(() => cardEl(host, "kept") !== null, "the opened card");
    expect(columnOf(host, "kept")).toBe("done");
    expect(doneCards()).toEqual(["task:kept"]);
    await until(() => receiptTexts(host).length > 0, "the receipt");
    expect(receiptTexts(host)).toEqual(["«Invoice kept» is back on the board"]);
    expect(hiddenCount(host)).toBe("1");
    // The stored hide stands as it was: the Show wrote nothing.
    expect(server.patches).toEqual([]);
    expect(readBoardTasks().find((row) => row.id === "kept")?.groupHidden).toEqual({ at: "2026-11-03T00:00:00.000Z", by: "operator", admitted: [] });

    // Hidden again from its card: that later hide holds, drawn at once and after the server's row.
    const card = cardEl(host, "kept")!;
    card.focus();
    key(card, "H");
    expect(cardEl(host, "kept")).toBeNull();
    await tick();
    expect(server.patches).toEqual([{ id: "kept", body: { hide: true, expectedProject: "fixture", expectedRevision: "task-v1:kept" } }]);
    await until(() => readBoardTasks().find((row) => row.id === "kept")?.groupHidden?.at === "2026-09-14T12:00:00.000Z", "the stored hide");
    expect(cardEl(host, "kept")).toBeNull();
    expect(hiddenCount(host)).toBe("2");
    click(host.querySelector("[data-bar-more-hidden]"));
    await tick();
    expect([...host.querySelectorAll("[data-hidden-group]")].map((row) => row.getAttribute("data-hidden-group"))).toEqual(["kept"]);
  } finally {
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    board.restore();
  }
});

test("a hidden group that admits a new conversation comes back with a receipt saying why, and Hide again hides it anew", async () => {
  const hidden = task("a", "assigned", "Repair old links", { assignments: [assignment(1)], groupHidden: { at: "2026-09-14T09:00:00.000Z", by: "operator", admitted: ["/fixture/conversation-1.jsonl", "conversation_fixture_1"] } });
  const view = mount([hidden]);
  expect(columnOf(view.host, "a")).toBeNull();
  const joined = { ...hidden, assignments: [assignment(1), assignment(2)], revision: REV(2) } as BoardTask;
  view.render([joined]);
  await tick();
  expect(columnOf(view.host, "a")).toBe("assigned");
  expect(receiptTexts(view.host)).toContain("«Repair old links» is back on the board: a conversation joined the task");
  const notice = cardEl(view.host, "a")?.querySelector("[data-resurfaced=admitted]");
  expect(notice?.querySelector(".msg")?.textContent).toBe("Back on the board: a conversation joined the task");
  click(notice?.querySelector("button"));
  expect(columnOf(view.host, "a")).toBeNull();
  await tick();
  expect(view.server.patches).toEqual([{ id: "a", body: { hide: true, expectedProject: "fixture", expectedRevision: REV(2) } }]);
});

/* ── Review follow-ups (#1695 K4b) ───────────────────────────────────────── */

test("pressing Use theirs or Keep mine stays inside the edit: no save, however long the press, and leaving both saves the draft", async () => {
  const view = mount([task("a", "assigned", "Repair old links"), task("b", "assigned", "Write the release notes")]);
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Operator title");
  view.render([task("a", "assigned", "Agent title", { revision: REV(2) }), task("b", "assigned", "Write the release notes")]);
  await tick();
  const buttons = () => [...cardEl(view.host, "a")!.querySelectorAll<HTMLElement>("[data-edit-incoming] button")];
  /* A mouse press does not take focus from the field. */
  const press = new dom.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  buttons()[0]!.dispatchEvent(press as unknown as Event);
  expect(press.defaultPrevented).toBe(true);
  /* Where focus does move to a notice button (keyboard, touch), that is still the edit. */
  flushSync(() => buttons()[1]!.focus());
  await tick(20);
  expect(editor(view.host, "a")?.value).toBe("Operator title");
  click(buttons()[1]);
  await tick(20);
  expect(editor(view.host, "a")?.value).toBe("Operator title");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-incoming]")).toBeNull();
  expect(view.server.patches).toHaveLength(0);

  view.render([task("a", "assigned", "Agent title 2", { revision: REV(3) }), task("b", "assigned", "Write the release notes")]);
  await tick();
  flushSync(() => buttons()[0]!.focus());
  await tick(20);
  click(buttons()[0]);
  await tick(20);
  expect(editor(view.host, "a")?.value).toBe("Agent title 2");
  expect(view.server.patches).toHaveLength(0);

  /* Keep mine, then leave for another card: the draft is saved once. */
  type(editor(view.host, "a")!, "Operator title again");
  view.render([task("a", "assigned", "Agent title 3", { revision: REV(4) }), task("b", "assigned", "Write the release notes")]);
  await tick();
  flushSync(() => buttons()[1]!.focus());
  await tick(20);
  expect(view.server.patches).toHaveLength(0);
  flushSync(() => cardEl(view.host, "b")!.focus());
  await tick(20);
  expect(view.server.patches.map((patch) => (patch.body as { text: string }).text)).toEqual(["Operator title again"]);
});

test("a title saved while an agent rewrote only the description keeps both, is sent once more, and raises no notice", async () => {
  let stored = task("a", "assigned", "Repair old links\nOld description");
  const patches: PatchBody[] = [];
  const ports: TaskMutationPorts = {
    patch: async (_id, body) => {
      patches.push(body);
      if (patches.length === 1) {
        stored = task("a", "assigned", "Repair old links\nAgent description", { revision: REV(3) });
        return { ok: false, status: 409, code: "TASK_REVISION_MISMATCH", error: "expectedRevision is stale" };
      }
      stored = task("a", "assigned", (body as { text: string }).text, { revision: REV(4) });
      return { ok: true, task: stored };
    },
    read: async () => stored,
    changed: () => {},
  };
  const view = mount([task("a", "assigned", "Repair old links\nOld description")], { ports });
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Repair every old link");
  key(editor(view.host, "a"), "Enter");
  await tick();
  await tick();
  expect(patches.map((body) => (body as { text: string }).text)).toEqual(["Repair every old link\nOld description", "Repair every old link\nAgent description"]);
  expect(stored.text).toBe("Repair every old link\nAgent description");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-incoming]")).toBeNull();
  expect(editor(view.host, "a")).toBeNull();
  expect(cardEl(view.host, "a")?.querySelector(".title")?.textContent).toBe("Repair every old link");
  expect(cardEl(view.host, "a")?.querySelector(".desc")?.textContent).toBe("Agent description");
});

test("reopening a field after a refused save starts from the kept draft", async () => {
  const view = mount([task("a", "assigned", "Repair old links")]);
  view.server.answers.push({ ok: false, status: 500, error: "disk full" });
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  type(editor(view.host, "a")!, "Repair every old link");
  key(editor(view.host, "a"), "Enter");
  await tick();
  await tick();
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-failed]")).toBeTruthy();
  click(cardEl(view.host, "a")?.querySelector("[data-rename]"));
  expect(editor(view.host, "a")?.value).toBe("Repair every old link");
  expect(cardEl(view.host, "a")?.querySelector("[data-edit-failed]")).toBeNull();
  key(editor(view.host, "a"), "Enter");
  await tick();
  expect(view.server.patches.map((patch) => (patch.body as { text: string }).text)).toEqual(["Repair every old link", "Repair every old link"]);
});

test("after hide and Undo, a poll that left before the Undo keeps the card on the board and focused", async () => {
  const original = task("a", "done", "Merge the approved queue adapter");
  const view = mount([original, task("b", "done", "Compact board stages")]);
  click(cardEl(view.host, "a")?.querySelector("[data-hide]"));
  await tick();
  const hiddenRow = view.server.patches.length === 1 ? { ...original, revision: REV(11), groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" as const, admitted: [] } } : null;
  expect(hiddenRow).toBeTruthy();
  click(receiptAction(view.host, "Hidden «Merge the approved queue adapter»"));
  await tick();
  expect(view.server.patches.map((patch) => (patch.body as { hide: boolean }).hide)).toEqual([true, false]);
  expect(document.activeElement).toBe(cardEl(view.host, "a"));
  /* The poll carrying the hide's own revision arrives after the Undo landed. */
  view.render([hiddenRow as BoardTask, task("b", "done", "Compact board stages")]);
  await tick();
  expect(columnOf(view.host, "a")).toBe("done");
  expect(document.activeElement).toBe(cardEl(view.host, "a"));
});

test("an Undo the server refuses takes back its success receipt and offers Retry", async () => {
  const view = mount([task("a", "done", "Merge the approved queue adapter")]);
  click(cardEl(view.host, "a")?.querySelector("[data-hide]"));
  await tick();
  view.server.answers.push({ ok: false, status: 500, error: "disk full" });
  click(receiptAction(view.host, "Hidden «Merge the approved queue adapter»"));
  expect(columnOf(view.host, "a")).toBe("done");
  await tick();
  await tick();
  expect(columnOf(view.host, "a")).toBeNull();
  expect(receiptTexts(view.host)).not.toContain("«Merge the approved queue adapter» is back on the board");
  expect(receiptAction(view.host, "Couldn't show «Merge the approved queue adapter»: disk full")?.textContent).toBe("Retry");
});

const inboxOrder = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.column[data-status="inbox"] .card')].map((card) => card.getAttribute("data-id")!.replace("task:", ""));
const prioMark = (host: HTMLElement, id: string) => cardEl(host, id)?.querySelector<HTMLElement>(".prio-mark") ?? null;

test("the Inbox draws high first and low last with a quiet mark on those two only, while Assigned keeps its order", () => {
  const view = mount([
    task("low", "inbox", "Tidy the helpers", { priority: "low", updatedAt: "2026-09-14T12:00:00.000Z" }),
    task("normal-new", "inbox", "Write the notes", { updatedAt: "2026-09-14T11:00:00.000Z" }),
    task("high", "inbox", "Fix the broken deploy", { priority: "high", updatedAt: "2026-09-14T08:00:00.000Z" }),
    task("normal-old", "inbox", "Rename the setting", { updatedAt: "2026-09-14T09:00:00.000Z" }),
    task("a-high", "assigned", "Assigned and high", { priority: "high", updatedAt: "2026-09-14T08:00:00.000Z" }),
    task("a-low", "assigned", "Assigned and low", { priority: "low", updatedAt: "2026-09-14T12:00:00.000Z" }),
  ]);
  expect(inboxOrder(view.host)).toEqual(["high", "normal-new", "normal-old", "low"]);
  const assigned = [...view.host.querySelectorAll<HTMLElement>('.column[data-status="assigned"] .card')].map((card) => card.getAttribute("data-id"));
  expect(assigned).toEqual(["task:a-low", "task:a-high"]);
  expect([prioMark(view.host, "high")?.dataset.priority, prioMark(view.host, "high")?.getAttribute("aria-label")]).toEqual(["high", "High priority"]);
  expect([prioMark(view.host, "low")?.dataset.priority, prioMark(view.host, "low")?.getAttribute("aria-label")]).toEqual(["low", "Low priority"]);
  expect(prioMark(view.host, "normal-new")).toBeNull();
  /* The mark shows in every column, not only where it sorts. */
  expect(prioMark(view.host, "a-high")?.dataset.priority).toBe("high");
});

test("the priority hints name the Inbox's ends, so an In progress card's menu carries none and its levels keep their plain titles", () => {
  const view = mount([task("a", "inbox", "Write the release notes"), task("w", "assigned", "Ship the new header")]);
  click(cardEl(view.host, "w")?.querySelector("[data-menu]"));
  expect(view.host.querySelector('.menu [data-cm-segments][aria-label="Priority"]')).not.toBeNull();
  expect(view.host.querySelector('.menu [data-cm-ends="priority"]')).toBeNull();
  expect(view.host.querySelector(".menu [data-cm-end]")).toBeNull();
  const levels = ["High", "Normal", "Low"].map((label) => menuItem(view.host, label));
  expect(levels.map((item) => item?.getAttribute("title"))).toEqual(["High", "Normal", "Low"]);
  expect(view.host.querySelector(".menu")?.textContent ?? "").not.toContain("of the Inbox");
});

test("priority comes from the card menu: three levels with the current one checked; a choice moves the card at once and is written on its own", async () => {
  const view = mount([
    task("a", "inbox", "Write the release notes", { updatedAt: "2026-09-14T12:00:00.000Z" }),
    task("b", "inbox", "Fix the broken deploy", { updatedAt: "2026-09-14T08:00:00.000Z" }),
  ]);
  expect(inboxOrder(view.host)).toEqual(["a", "b"]);
  click(cardEl(view.host, "b")?.querySelector("[data-menu]"));
  /* The columns and the priorities are two rows of choices, and the priority row says what its ends do. */
  expect([...view.host.querySelectorAll(".menu [data-cm-segments]")].map((group) => group.getAttribute("aria-label"))).toEqual(["Move to", "Priority"]);
  expect([...view.host.querySelectorAll('.menu [data-cm-ends="priority"] span')].map((end) => end.textContent)).toEqual(["Top of the Inbox", "Bottom of the Inbox"]);
  const levels = ["High", "Normal", "Low"].map((label) => menuItem(view.host, label));
  expect(levels.map((item) => [item?.getAttribute("role"), item?.getAttribute("aria-checked")])).toEqual([
    ["menuitemradio", "false"], ["menuitemradio", "true"], ["menuitemradio", "false"],
  ]);
  expect(levels[0]?.getAttribute("title")).toBe("Top of the Inbox");
  click(levels[0]);
  expect(inboxOrder(view.host)).toEqual(["b", "a"]);
  expect(prioMark(view.host, "b")?.dataset.priority).toBe("high");
  await tick();
  expect(view.server.patches.map((patch) => patch.body)).toEqual([{ priority: "high", expectedProject: "fixture", expectedRevision: REV(1) }]);

  /* Normal clears the mark and returns the card to its place. */
  click(cardEl(view.host, "b")?.querySelector("[data-menu]"));
  expect(menuItem(view.host, "High")?.getAttribute("aria-checked")).toBe("true");
  click(menuItem(view.host, "Normal"));
  expect(inboxOrder(view.host)).toEqual(["a", "b"]);
  expect(prioMark(view.host, "b")).toBeNull();
  await tick();
  expect((view.server.patches[1]!.body as { priority: string }).priority).toBe("normal");
});

test("stopped work and waiting reasons are visible without expanding a card", () => {
  const held = task("hold-visible", "blocked", "Wait for capacity", { hold: { kind: "worker", note: "After the worker is free", since: "2026-09-14T10:00:00.000Z", by: "agent" } });
  const stopped = task("stopped-visible", "assigned", "Finish the audit", { assignments: [assignment(1)] });
  const { host } = mount([held, stopped], { files: [conversation(1)] });
  expect(host.querySelector('[data-motion="waiting"]')?.textContent).toContain("Queued: waiting for a free worker");
  expect(host.querySelector('[data-motion="stopped"]')?.textContent).toContain("Stopped, no reason given");
  expect(host.querySelector('[data-status="assigned"] h2')?.textContent).toBe("In progress");
  expect(host.querySelector('[data-status="blocked"] h2')?.textContent).toBe("Waiting");
  expect(host.querySelector('[role="separator"]')?.textContent).toBe("Stopped · 1");
});


test("a worker slot wait has its own wording and a resource hold shows its note, in both locales", () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    const since = "2026-09-14T10:00:00.000Z";
    const slot = task("slot-wait", "blocked", "Queued lane", { hold: { kind: "worker", note: "", since, by: "agent" } });
    const short = task("memory-wait", "blocked", "Heavy build", { hold: { kind: "resource", note: "4 GB of memory available, 8 GB needed", since, by: "agent" } });
    const bare = task("bare-resource", "blocked", "Old resource hold", { hold: { kind: "resource", note: "", since, by: "agent" } });
    const { host } = mount([slot, short, bare]);
    const line = (id: string) => host.querySelector(`[data-id="task:${id}"] [data-motion="waiting"]`);
    expect(line("slot-wait")?.firstElementChild?.textContent).toBe(translate(locale, "kanban.hold.worker"));
    expect(line("slot-wait")?.textContent).not.toContain(translate(locale, "kanban.hold.resource"));
    expect(line("memory-wait")?.textContent).toContain(`${translate(locale, "kanban.hold.resource")} · 4 GB of memory available, 8 GB needed`);
    expect(line("bare-resource")?.firstElementChild?.textContent).toBe(translate(locale, "kanban.hold.resource"));
    expect(line("bare-resource")?.children[1]?.className).toBe("motion-age");
    for (const root of roots.splice(0)) flushSync(() => root.unmount());
    document.body.replaceChildren();
  }
  expect(translate("en", "kanban.hold.worker")).toBe("Queued: waiting for a free worker");
  expect(translate("uk", "kanban.hold.worker")).toBe("У черзі: очікує на вільного агента");
});

test("the status menu opens an inline reason editor and saves a Waiting hold", async () => {
  const view = mount([task("hold-edit", "assigned", "Wait for a worker")]);
  click(cardEl(view.host, "hold-edit")?.querySelector("[data-menu]"));
  click(view.host.querySelector('.menu [data-cm-section="more"]'));
  click([...view.host.querySelectorAll('[role="menuitem"]')].find(node => node.textContent === "Set waiting reason"));
  const form = view.host.querySelector("[data-hold-editor]")!;
  expect(form).toBeTruthy();
  const select = form.querySelector("select")!;
  flushSync(() => { select.value = "worker"; select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  type(form.querySelector("input")!, "After another task finishes");
  flushSync(() => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  await tick();
  expect(view.server.patches[0]!.body).toMatchObject({ status: "blocked", hold: { kind: "worker", note: "After another task finishes" } });
  expect(columnOf(view.host, "hold-edit")).toBe("blocked");
});


test("clearing a hold returns a task a cloud stage works on to In progress, and one nobody works on to the Inbox", async () => {
  const hold = { kind: "operator" as const, note: "Choose the release", since: "2026-09-14T10:00:00.000Z", by: "operator" as const };
  const view = mount([task("hold-cloud", "blocked", "Cloud work", { hold, cloudStarts: [{ key: "cloud-attempt", from: "inbox" }] }), task("hold-idle", "blocked", "Idle work", { hold })]);
  for (const id of ["hold-cloud", "hold-idle"]) {
    click(cardEl(view.host, id)?.querySelector("[data-menu]"));
    click(view.host.querySelector('.menu [data-cm-section="more"]'));
    click([...view.host.querySelectorAll('[role="menuitem"]')].find(node => node.textContent === "Set waiting reason"));
    click([...view.host.querySelectorAll("[data-hold-editor] button")].find(node => node.textContent === "Clear reason"));
    await tick();
  }
  expect(view.server.patches.map(patch => patch.body)).toMatchObject([{ status: "assigned", hold: null }, { status: "inbox", hold: null }]);
});

test("a step operator hold displays its note and age in the collapsed card in both locales", () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    const hold = { kind: "operator" as const, note: "Choose release A or B", since: new Date((NOW - 1200) * 1000).toISOString(), by: "agent" as const };
    const { host } = mount([task("step-ask", "blocked", "Choose release", { steps: [{ id: "ask", text: "Choose", state: "open", hold }] })]);
    const line = host.querySelector('[data-id="task:step-ask"] [data-motion="needs-you"]');
    expect(line?.textContent).toContain(translate(locale, "kanban.hold.operator", { note: hold.note }));
    expect(line?.querySelector(".motion-age")?.textContent).toContain(translate(locale, "time.agoMin", { n: 20 }));
    expect(host.querySelector('[data-id="task:step-ask"] [data-task-steps]')?.textContent).toContain(translate(locale, "kanban.steps.needsYou.one"));
  }
});
