import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import { translate } from "@/lib/i18n";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

import type { PatchBody, PatchResult, TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* The card's Technical details (#1834, docs/design/board-rewrite/README.md), rendered by React against invented tasks and
   scripted task ports: agent-facing context is folded away behind ONE row that
   is closed by default, opens the text in place, and is absent entirely when
   the task has no details. The title and the description are untouched by it,
   and editing the opened text writes `details` alone. No route, store or state
   directory is touched. */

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

/* React reads the DOM it runs in when it loads, so it loads after the window. */
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard } = await import("./KanbanBoard");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

const REV = (n: number) => ["task-v1:00000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const NOW = 1_800_000_000;

/** The kind of text the operator used to read in the description: a prompt, a
    seat card, ids and rules — long, agent-facing, and not a summary. */
const AGENT_CONTEXT = [
  "Lane ffb09e5c, worktree live-log-viewer-next-pipeline-ffb09e5c.",
  "Fences held by other lanes: PipelineSection.tsx, OverviewBoard.tsx, lib/limits.ts.",
  "Gates: tsc, the touched tests by path, the build, the privacy gate.",
].join("\n");

function task(id: string, status: TaskStatus, text: string, extra: Partial<BoardTask> & { revision?: string } = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text,
    status,
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-19T10:00:00.000Z",
    updatedAt: "2026-09-19T10:00:00.000Z",
    revision: REV(1),
    ...extra,
  } as BoardTask;
}

interface Scripted {
  ports: TaskMutationPorts;
  patches: Array<{ id: string; body: PatchBody }>;
}

function scripted(rows: () => readonly BoardTask[]): Scripted {
  const patches: Scripted["patches"] = [];
  let revision = 10;
  return {
    patches,
    ports: {
      patch: async (id, body) => {
        patches.push({ id, body });
        const row = rows().find((candidate) => candidate.id === id)!;
        const { expectedProject: _project, expectedRevision: _revision, ...change } = body as PatchBody & Record<string, unknown>;
        const saved = { ...row, ...change, revision: REV((revision += 1)) } as BoardTask & Record<string, unknown>;
        if (change.details === "") delete saved.details;
        return { ok: true, task: saved } satisfies PatchResult;
      },
      read: async (id) => rows().find((candidate) => candidate.id === id) ?? null,
      changed: () => {},
    },
  };
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(tasks: BoardTask[]) {
  let current = tasks;
  const server = scripted(() => current);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (next?: BoardTask[]) => {
    if (next) current = next;
    flushSync(() => root.render(
      <KanbanBoard
        project="fixture"
        groups={[]}
        manual={[]}
        files={[]}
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
        seatRefs={null}
        mutationPorts={server.ports}
      />,
    ));
  };
  render();
  return { host, render, server };
}

const cardEl = (host: HTMLElement, id: string) => [...host.querySelectorAll<HTMLElement>(".card")].find((card) => card.getAttribute("data-id") === `task:${id}`) ?? null;
const toggle = (host: HTMLElement, id: string) => cardEl(host, id)?.querySelector<HTMLElement>("[data-technical-toggle]") ?? null;
const detailsText = (host: HTMLElement, id: string) => cardEl(host, id)?.querySelector<HTMLElement>("[data-details-text]") ?? null;
const editor = (host: HTMLElement, id: string) => cardEl(host, id)?.querySelector<HTMLInputElement & HTMLTextAreaElement>("[data-card-editor]") ?? null;
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};
const key = (element: Element | null | undefined, name: string, init: { ctrlKey?: boolean } = {}) => {
  expect(element).toBeTruthy();
  flushSync(() => element!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }) as unknown as Event));
};
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = field.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  flushSync(() => {
    setter.call(field, value);
    field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
};

test("details is one row, closed, costing the description nothing; opening it shows the whole text in place", () => {
  const view = mount([task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { details: AGENT_CONTEXT })]);
  const row = toggle(view.host, "a");
  expect(row?.textContent).toBe(translate("en", "boardCard.technical"));
  expect(row?.getAttribute("aria-expanded")).toBe("false");
  /* Closed costs one row: the agent's text is nowhere on the card. */
  expect(detailsText(view.host, "a")).toBeNull();
  expect(cardEl(view.host, "a")!.textContent).not.toContain("Fences held by other lanes");
  /* The human part is exactly what it was. */
  expect(cardEl(view.host, "a")?.querySelector(".title-trigger")?.textContent).toBe("Fold agent context away");
  expect(cardEl(view.host, "a")?.querySelector("[data-describe]")?.textContent).toBe("The card reads for a human first.");
  /* One disclosure, not two. */
  expect(cardEl(view.host, "a")!.querySelectorAll("[data-technical-toggle]")).toHaveLength(1);

  click(row);
  expect(toggle(view.host, "a")?.getAttribute("aria-expanded")).toBe("true");
  expect(detailsText(view.host, "a")?.textContent).toBe(AGENT_CONTEXT);
  /* In place: the text opened inside the card's own fold. */
  expect(detailsText(view.host, "a")?.closest("[data-technical]")).toBe(cardEl(view.host, "a")!.querySelector("[data-technical]"));
  expect(cardEl(view.host, "a")?.querySelector("[data-describe]")?.textContent).toBe("The card reads for a human first.");

  click(toggle(view.host, "a"));
  expect(detailsText(view.host, "a")).toBeNull();
});

test("a re-mounted board shows details closed again, and no write was made by opening it", async () => {
  const rows = [task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { details: AGENT_CONTEXT })];
  const first = mount(rows);
  click(toggle(first.host, "a"));
  expect(detailsText(first.host, "a")).not.toBeNull();
  await tick();
  expect(first.server.patches).toEqual([]);

  const second = mount(rows);
  expect(toggle(second.host, "a")?.getAttribute("aria-expanded")).toBe("false");
  expect(detailsText(second.host, "a")).toBeNull();
});

test("an empty details draws no text in the fold, which still holds the task's dates and links", () => {
  const view = mount([
    task("a", "assigned", "No agent context here\nJust the human description."),
    task("b", "assigned", "Blank agent context\nAlso just the description.", { details: "" }),
  ]);
  for (const id of ["a", "b"]) {
    click(toggle(view.host, id));
    expect(detailsText(view.host, id)).toBeNull();
    expect(cardEl(view.host, id)?.querySelector("[data-technical-line]")?.textContent).toContain("created");
    /* The description is where it always was. */
    expect(cardEl(view.host, id)?.querySelector("[data-describe]")?.textContent).toContain("description");
  }
});

test("the opened text is edited in place, and the write carries details alone", async () => {
  const view = mount([task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { details: AGENT_CONTEXT })]);
  click(toggle(view.host, "a"));
  click(detailsText(view.host, "a"));
  const field = editor(view.host, "a")!;
  expect(field.getAttribute("data-card-editor")).toBe("details");
  expect(field.value).toBe(AGENT_CONTEXT);
  expect(document.activeElement).toBe(field);
  type(field, "Lane ffb09e5c. Gates: tsc, tests by path, build, privacy.");
  /* ⌘/Ctrl+Enter saves, as it does for a description. */
  key(field, "Enter", { ctrlKey: true });
  await tick();
  expect(view.server.patches).toEqual([{
    id: "a",
    body: { details: "Lane ffb09e5c. Gates: tsc, tests by path, build, privacy.", expectedProject: "fixture", expectedRevision: REV(1) },
  }]);
  /* The card shows the operator's text ahead of the poll, still in the row. */
  expect(detailsText(view.host, "a")?.textContent).toBe("Lane ffb09e5c. Gates: tsc, tests by path, build, privacy.");
  expect(cardEl(view.host, "a")?.querySelector(".title-trigger")?.textContent).toBe("Fold agent context away");
});

test("clearing the details in the editor takes the text away", async () => {
  const view = mount([task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { details: AGENT_CONTEXT })]);
  click(toggle(view.host, "a"));
  click(detailsText(view.host, "a"));
  type(editor(view.host, "a")!, "   ");
  key(editor(view.host, "a"), "Enter", { ctrlKey: true });
  await tick();
  expect(view.server.patches.map((patch) => patch.body)).toEqual([{ details: "", expectedProject: "fixture", expectedRevision: REV(1) }]);
  expect(detailsText(view.host, "a")).toBeNull();
  expect(cardEl(view.host, "a")?.querySelector("[data-describe]")?.textContent).toBe("The card reads for a human first.");
});

test("the current note is the opened card's first news, with its time, and offers no control", () => {
  const note = { text: "Waiting for the review. The agent is checking the changed routes.", author: { kind: "orchestrator" as const }, updatedAt: new Date((NOW - 120) * 1000).toISOString() };
  const view = mount([task("note", "assigned", "Check the routes\nPreserve the description.", { note })]);
  const facts = cardEl(view.host, "note")!.querySelector(".bc-facts")!;
  expect(facts.textContent).toContain(note.text);
  expect(facts.querySelector("time")).not.toBeNull();
  expect([...facts.querySelectorAll("button,input,textarea")].map((control) => control.textContent)).not.toContain(note.text);
  expect(cardEl(view.host, "note")!.querySelector("[data-describe]")?.textContent).toBe("Preserve the description.");
  view.render([task("note", "assigned", "Check the routes\nPreserve the description.")]);
  expect(cardEl(view.host, "note")!.textContent).not.toContain(note.text);
});

/* The board summary leaves `details` out (docs/design/board-cold-load-summary.md):
   the opened card reads the full record, and the editor waits for it. */
test("a summary row's Details row waits for the full record, takes no edit meanwhile, then edits the stored text", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = ((input: string) => { asked.push(String(input)); return new Promise<Response>(() => {}); }) as typeof fetch;
  try {
    const summaryRow = task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { omitted: { details: true } });
    const view = mount([summaryRow]);
    await tick();
    expect(asked).toContain("/api/tasks?id=a");
    click(toggle(view.host, "a"));
    expect(cardEl(view.host, "a")?.querySelector("[data-technical] [data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    // No edit control while the details are not here: a save could only erase them.
    expect(detailsText(view.host, "a")).toBeNull();
    expect(editor(view.host, "a")).toBeNull();

    // The full record arrives with the same revision.
    view.render([task("a", "assigned", "Fold agent context away\nThe card reads for a human first.", { details: AGENT_CONTEXT })]);
    expect(detailsText(view.host, "a")?.textContent).toBe(AGENT_CONTEXT);
    click(detailsText(view.host, "a"));
    expect(editor(view.host, "a")!.value).toBe(AGENT_CONTEXT);
    type(editor(view.host, "a")!, `${AGENT_CONTEXT}\nOne more rule.`);
    key(editor(view.host, "a"), "Enter", { ctrlKey: true });
    await tick();
    expect(view.server.patches.map((patch) => patch.body)).toEqual([{ details: `${AGENT_CONTEXT}\nOne more rule.`, expectedProject: "fixture", expectedRevision: REV(1) }]);
  } finally { globalThis.fetch = realFetch; }
});

test("one failed read offers one retry for details and conversations", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
  try {
    const view = mount([task("b", "assigned", "Read fails\nThe card stays.", {
      assignments: [{ state: "linked", path: "/fixture/one", panePid: null, error: null, at: new Date(NOW * 1000).toISOString() }],
      omitted: { details: true, recorded: 29, assignments: 29 } })]);
    click(toggle(view.host, "b"));
    expect(cardEl(view.host, "b")?.querySelector("[data-task-read=loading]")).not.toBeNull();
    expect(cardEl(view.host, "b")?.querySelector("[data-elsewhere-conversations]")).toBeNull();
    await tick(20);
    view.render();
    const card = cardEl(view.host, "b")!;
    expect(card.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(card.querySelector("[data-technical] [data-task-read=failed] button")).not.toBeNull();
    click(toggle(view.host, "b"));
    expect(card.querySelector("[data-task-read]")).toBeNull();
    click(toggle(view.host, "b"));
    expect(card.querySelectorAll("[data-task-read=failed] button")).toHaveLength(1);
    click(card.querySelector("[data-task-read=failed] button"));
    expect(card.querySelector("[data-task-read=loading]")).not.toBeNull();
    await tick(20);
    expect(card.querySelectorAll("[data-task-read=failed]")).toHaveLength(1);
    expect(cardEl(view.host, "b")?.querySelector("[data-elsewhere-conversations]")).toBeNull();
    expect(detailsText(view.host, "b")).toBeNull();
    expect(cardEl(view.host, "b")?.querySelector(".title-trigger")?.textContent).toBe("Read fails");
    expect(view.server.patches).toEqual([]);
  } finally { globalThis.fetch = realFetch; }
});

/* The task changed after the board summary was built: the card's read answers
   a newer revision than the row it was opened from. That is a successful
   read, so the Details row keeps loading until the catalog carries the row. */
test("a card opened from a row one revision behind its record keeps loading with no alert, then shows the details the catalog's newer row brings", async () => {
  const { resetFilesClientCacheForTests, useFiles } = await import("@/hooks/useFiles");
  const { setRuntimeBusForTests } = await import("@/hooks/runtimeBus");
  const { emptyStore } = await import("@/components/runtime/runtimeModel");
  const realFetch = globalThis.fetch;
  const text = "Changed while the board was loading\nThe card reads for a human first.";
  const asked = { catalog: 0, task: 0 };
  let catalog = 1;
  /* The first catalog answer is served at once; each later one waits here. */
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setRuntimeBusForTests({
    getState: () => ({ store: emptyStore(), connection: "offline", resyncedAt: null, lastEventAt: null, enabled: false, structuredHostsEnabled: false }),
    start() {}, stop() {}, refresh: async () => true, subscribe: () => () => {}, subscribeFilesRevision: () => () => {},
  });
  globalThis.fetch = (async (input: string) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/files") {
      asked.catalog += 1;
      if (asked.catalog > 1) await gate;
      return Response.json({ files: [], pipelines: [], tasks: [task("a", "assigned", text, { revision: REV(catalog), omitted: { details: true } })] },
        { headers: { ETag: `"board-${catalog}"` } });
    }
    if (url.pathname !== "/api/tasks") return new Response(null, { status: 404 });
    asked.task += 1;
    return Response.json({ tasks: [task("a", "assigned", text, { revision: REV(2), details: AGENT_CONTEXT })] });
  }) as typeof fetch;
  resetFilesClientCacheForTests();
  const server = scripted(() => []);
  function LiveBoard() {
    const data = useFiles();
    return (
      <KanbanBoard project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[...data.tasks]}
        drafts={[]} now={NOW} loaded={data.loaded} catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null}
        mutationPorts={server.ports} />
    );
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = async (holds: () => boolean) => {
    const deadline = performance.now() + 2000;
    while (!holds() && performance.now() < deadline) await tick(5);
    expect(holds()).toBe(true);
  };
  try {
    // The catalog's answer to the card's question is held back.
    flushSync(() => root.render(<LiveBoard />));
    await settle(() => cardEl(host, "a") !== null && asked.task === 1 && asked.catalog === 2);
    click(toggle(host, "a"));
    await tick(30);
    const card = cardEl(host, "a")!;
    expect(card.querySelector("[data-technical] [data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(card.querySelector("[data-task-read=failed]")).toBeNull();
    expect(detailsText(host, "a")).toBeNull();
    expect(asked).toEqual({ catalog: 2, task: 1 });

    catalog = 2;
    release();
    await settle(() => detailsText(host, "a") !== null);
    expect(detailsText(host, "a")?.textContent).toBe(AGENT_CONTEXT);
    expect(cardEl(host, "a")!.querySelector("[data-task-read]")).toBeNull();
    expect(cardEl(host, "a")!.querySelector('[role="alert"]')).toBeNull();
    expect(asked).toEqual({ catalog: 2, task: 2 });
  } finally {
    flushSync(() => root.unmount());
    resetFilesClientCacheForTests();
    setRuntimeBusForTests(null);
    globalThis.fetch = realFetch;
  }
});

test.each(["", "Local draft"])("a partial poll during a details edit preserves %j until conflict resolution", async draft => {
  const fetcher = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => new Response(null, { status: 503 }), { preconnect: () => {} });
  try {
    const initial = task("poll", "assigned", "Review", { details: "Original" });
    const view = mount([initial]);
    click(toggle(view.host, "poll"));
    click(detailsText(view.host, "poll"));
    type(editor(view.host, "poll")!, draft);
    view.render([{ ...initial, revision: REV(2), details: undefined, omitted: { details: true } } as BoardTask]);
    key(editor(view.host, "poll"), "Enter", { ctrlKey: true });
    await tick(0);
    expect(view.server.patches).toEqual([]);
    expect(editor(view.host, "poll")!.value).toBe(draft);
    expect(view.host.querySelector("[data-edit-incoming]")).toBeNull();
    view.render([{ ...initial, revision: REV(2), details: "Incoming" } as BoardTask]);
    const deadline = performance.now() + 2000;
    while (!view.host.querySelector("[data-edit-incoming]") && performance.now() < deadline) await tick(0);
    const incoming = view.host.querySelector("[data-edit-incoming]");
    expect(incoming?.textContent).toContain("Incoming");
    click(incoming?.querySelector("button:last-of-type"));
    key(editor(view.host, "poll"), "Enter", { ctrlKey: true });
    await tick(0);
    expect(view.server.patches.map(patch => patch.body)).toEqual([{ details: draft, expectedProject: "fixture", expectedRevision: REV(2) }]);
  } finally { globalThis.fetch = fetcher; }
});

test("current and retired seats can open notes omitted from their task rows", async () => {
  const { PreviousSeatsControl } = await import("@/components/orchestrator/PreviousSeats");
  const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
  const { setRuntimeBusForTests } = await import("@/hooks/runtimeBus");
  const { emptyStore } = await import("@/components/runtime/runtimeModel");
  const fetcher = globalThis.fetch;
  const rows = ["current", "retired"].map(id => task(id, "done", id, { omitted: { details: true } }));
  /* Every task read this test makes, whole and in order: an unexpected one
     (a second read, another id, another filter) fails the exact list below.
     The boards mounted earlier in this file left loaders running on their own
     clocks. The tab's runtime bus, which keeps asking for its snapshot, is
     replaced by an idle one for this test; any other path (a task icon
     retry) is refused without being counted as a task read. */
  const requests: string[] = [];
  setRuntimeBusForTests({
    getState: () => ({ store: emptyStore(), connection: "offline", resyncedAt: null, lastEventAt: null, enabled: false, structuredHostsEnabled: false }),
    start() {}, stop() {}, refresh: async () => true, subscribe: () => () => {}, subscribeFilesRevision: () => () => {},
  });
  globalThis.fetch = (async (input: string) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/tasks") return new Response(null, { status: 404 });
    requests.push(String(input));
    const id = url.searchParams.get("id");
    if (!rows.some(row => row.id === id)) return new Response(null, { status: 404 });
    return Response.json({ tasks: [task(id!, "done", id!, { details: "Notes for " + id })] });
  }) as typeof fetch;
  resetFilesClientCacheForTests();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const status = { exists: true, seat: { conversationId: "current", activatedAt: null },
      currentTask: { taskId: "current", hasNotes: true },
      previous: [{ taskId: "retired", conversationId: "retired", hasNotes: true, heldFrom: null, heldTo: null }] };
    const render = (previous: typeof status.previous) => flushSync(() => root.render(
      <PreviousSeatsControl project="fixture" tasks={rows} status={{ ...status, previous } as never} />,
    ));
    render([]);
    expect(host.querySelector("[data-previous-seats]")).not.toBeNull();
    render(status.previous);
    click(host.querySelector("[data-previous-seats]"));
    expect(requests).toEqual([]);
    for (const row of rows) {
      click(document.querySelector(`[data-seat-row="${row.id}"] [data-seat-notes-toggle]`));
      const deadline = performance.now() + 2000;
      const notes = () => document.querySelector("[data-seat-notes]")?.textContent;
      while (notes() !== "Notes for " + row.id && performance.now() < deadline) await tick(0);
      expect(notes()).toBe("Notes for " + row.id);
    }
    expect(requests).toEqual(["/api/tasks?id=current", "/api/tasks?id=retired"]);
  } finally {
    flushSync(() => root.unmount());
    resetFilesClientCacheForTests();
    setRuntimeBusForTests(null);
    globalThis.fetch = fetcher;
  }
});
