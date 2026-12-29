import { expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";
import type { SeatRefs } from "@/lib/tasks/groupHide";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { buildKanbanModel, cardHasLiveWork, KANBAN_STATUSES } from "@/components/kanban/kanbanModel";
import type { SchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands } from "@/components/scheme/taskBands";
import { projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";

import { openingColumn } from "./openingColumn";
import { attentionKey, buildPhoneKanban, columnEmpty, DONE_WINDOW, nearestWithWork, shownPipeline, type PhoneRow } from "./phoneKanbanModel";

/* Pure projection tests: invented tasks, transcripts and pipelines, the real
   band projection and the desktop's own model under the phone's reading. */

const NOW = 1_800_000_000;

function file(index: number, extra: Partial<FileEntry> = {}): FileEntry {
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
    size: 100,
    activity: "idle",
    proc: null,
    pid: null,
    parent: null,
    model: "opus",
    pendingQuestion: null,
    waitingInput: null,
    name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}

const working = (index: number, extra: Partial<FileEntry> = {}) =>
  file(index, { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 30) * 1000, ...extra } as Partial<FileEntry>);

const asking = (index: number, askedAgo: number) => file(index, {
  pendingQuestion: { kind: "question", toolUseId: `tool-${index}`, transcriptPath: `/fixture/conversation-${index}.jsonl`, pid: 1, askedAt: new Date((NOW - askedAgo) * 1000).toISOString(), questions: [{ question: `Which unit file stays for ${index}?`, header: "Unit", multiSelect: false, options: [] }] },
} as Partial<FileEntry>);

function task(id: string, status: TaskStatus, paths: readonly string[] = [], extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text: `Task ${id}\nWhat ${id} is about`,
    status,
    ...(status === "done" ? { doneAt: new Date(NOW * 1000).toISOString() } : {}),
    placement: "unplaced",
    assignments: paths.map((path) => ({ path, conversationId: `conversation_fixture_${path.match(/(\d+)/)![1]}`, panePid: null, state: "delivered", error: null, at: "2026-09-14T10:00:00.000Z" })),
    createdAt: "2026-09-14T10:00:00.000Z",
    updatedAt: "2026-09-14T10:00:00.000Z",
    ...extra,
  } as BoardTask;
}

function lane(id: string, state: Pipeline["state"], taskIds: readonly string[], over: { agentPath?: string; stageState?: string } = {}): Pipeline {
  const attempt = over.agentPath
    ? [{ n: 1, state: over.stageState ?? "running", activatedBy: null, agentPath: over.agentPath, conversationId: null, launchId: null, sessionId: null, paneId: null, flowId: null, effectiveRole: {}, output: null, verdict: null, error: null, startedAt: new Date((NOW - 300) * 1000).toISOString() }]
    : [];
  return {
    id,
    task: `Lane ${id}`,
    project: "fixture",
    state,
    taskIds: [...taskIds],
    cursor: state === "running" ? { stageId: "implement", state: "running", input: null, activatedBy: null } : null,
    stages: [
      { id: "implement", kind: "run", prompt: "", next: "review", effectiveRole: {} },
      { id: "review", kind: "run", prompt: "", next: null, effectiveRole: {} },
    ],
    runs: attempt.length ? [{ stageId: "implement", attempts: attempt }] : [],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
}

test("the opening column takes only matching saved tasks and their conversations and lanes", () => {
  const files = [file(1), file(2), file(3)];
  const saved = task("focus", "assigned", [files[0]!.path]);
  const tasks = [saved, task("other", "blocked")];
  const pipelines = [lane("linked", "running", [saved.id], { agentPath: files[1]!.path }), lane("other", "running", ["other"])];
  const place = { column: "assigned" as const, offsets: {}, doneShown: 20 };
  const elsewhere = task("separate", "assigned", [], { project: "elsewhere" });
  expect(openingColumn("fixture", place, [...tasks, elsewhere], pipelines, files)).toEqual({ tasks: [saved], pipelines: [pipelines[0]], files: files.slice(0, 2) });
  expect(openingColumn("fixture", place, [], pipelines, files)).toBeNull();
  expect(openingColumn("fixture", place, [saved], pipelines, files)).toBeNull();
  expect(openingColumn("fixture", { ...place, column: "inbox" }, tasks, pipelines, files)).toBeNull();
  expect(openingColumn("fixture", { ...place, offsets: { assigned: 400 } }, tasks, pipelines, files)).toBeNull();
});

test("the first saved column holds a linked task where the full board places it", () => {
  const files = [file(1), file(2), file(3)];
  const linked = { machine: "machine-b", runsHere: false };
  const released = task("released", "blocked", [files[0]!.path], linked);
  const waiting = task("waiting", "blocked", [files[2]!.path], { ...linked, operatorWait: true });
  const tasks = [released, waiting, task("mine", "assigned", [files[1]!.path])];
  const place = { offsets: {}, doneShown: 20 };
  const board = buildPhoneKanban({ model: desktop(tasks, files), attention: [], now: NOW }).columns;
  for (const column of ["assigned", "blocked"] as const) {
    const shown = openingColumn("fixture", { ...place, column }, tasks, [], files)!.tasks.map(row => row.id).sort();
    expect(shown).toEqual(keys([...board[column].pinned, ...board[column].cards]).sort());
  }
  expect(openingColumn("fixture", { ...place, column: "assigned" }, tasks, [], files)!.tasks).toContain(released);
});

function layout(files: readonly FileEntry[]): SchemeLayout {
  const nodes = files.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  return {
    nodes, groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])),
    width: files.length * 648,
    height: 880,
  } as unknown as SchemeLayout;
}

function desktop(tasks: readonly BoardTask[], files: readonly FileEntry[], options: { pipelines?: Pipeline[]; seat?: SeatRefs | null; cardFilter?: typeof cardHasLiveWork; overrides?: ReadonlyMap<string, TaskStatus> } = {}) {
  const pipelines = options.pipelines ?? [];
  const projection = projectTaskWorkflows([...tasks], pipelines, [], [...files], "fixture");
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  return buildKanbanModel({ bands, tasks, pipelines, projection, files, seat: options.seat ?? null, cardFilter: options.cardFilter, statusOverrides: options.overrides, now: NOW });
}

const keys = (items: readonly PhoneRow[]) => items.map((item) => item.card.task?.id ?? item.key);

test("each column counts exactly what the desktop column counts, and holds the same cards", () => {
  const files = [working(1), file(2), asking(3, 600), file(4), working(5)];
  const tasks = [
    task("a1", "assigned", [files[0]!.path]),
    task("a2", "assigned", [files[1]!.path]),
    task("i1", "inbox", [files[2]!.path]),
    task("i2", "inbox"),
    task("b1", "blocked", [files[3]!.path]),
    ...Array.from({ length: 5 }, (_, index) => task(`d${index}`, "done")),
  ];
  const model = desktop(tasks, files);
  const phone = buildPhoneKanban({ model, now: NOW });
  for (const status of KANBAN_STATUSES) {
    const column = phone.columns[status];
    expect(column.count).toBe(model.columns[status].cards.length);
    const drawn = [...column.pinned, ...column.cards].filter((item) => item.kind === "task").map((item) => item.card.id).sort();
    expect(drawn).toEqual(model.columns[status].cards.map((card) => card.id).sort());
  }
  expect(phone.columns.assigned.working).toBe(model.columns.assigned.working);
  /* The loose working conversation is Inbox's: it is drawn there. */
  expect(phone.columns.inbox.working).toBe(model.columns.inbox.working + 1);
  expect(phone.columns.inbox.unlinked.map((item) => item.kind)).toEqual(["conversation"]);
});

test("a phone column orders its cards as the desktop column does: working, then recently worked, then idle", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  /* In a long tool call: its last record is older than the finished card's. */
  const busy = working(21, { lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 240) * 1000, mtime: NOW - 240 } as Partial<FileEntry>);
  const finished = file(22, { activity: "recent", lastTurn: { startedAt: (NOW - 400) * 1000, endedAt: (NOW - 60) * 1000 }, lastAgentWorkAt: (NOW - 60) * 1000, mtime: NOW - 60 } as Partial<FileEntry>);
  const tasks = [
    task("idle-b", "assigned", [], { updatedAt: iso(NOW - 10) }),
    task("idle-a", "assigned", [], { updatedAt: iso(NOW - 3000) }),
    task("finished", "assigned", [finished.path], { updatedAt: iso(NOW - 9000) }),
    task("busy", "assigned", [busy.path], { updatedAt: iso(NOW - 9500) }),
  ];
  const model = desktop(tasks, [busy, finished]);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(phone.columns.assigned.pinned).toEqual([]);
  expect(keys(phone.columns.assigned.cards)).toEqual(["busy", "finished", "idle-b", "idle-a"]);
  expect(keys(phone.columns.assigned.cards)).toEqual(model.columns.assigned.cards.map((card) => card.task!.id));
});

test("what needs the operator comes first, in the attention queue's order, task cards and Not on a task rows alike", () => {
  /* Conversation 1 asked first (oldest), 4 next, 3 last; 6 asks on no task. */
  const files = [asking(1, 3_000), file(2), asking(3, 600), asking(4, 1_800), working(5), asking(6, 2_400)];
  const tasks = [
    task("quiet", "inbox", [files[1]!.path]),
    task("third", "inbox", [files[2]!.path]),
    task("first", "inbox", [files[0]!.path]),
    task("second", "inbox", [files[3]!.path]),
    task("busy", "inbox", [files[4]!.path]),
  ];
  const model = desktop(tasks, files);
  const attention = [files[0]!, files[5]!, files[3]!, files[2]!].map((entry) => attentionKey.conversation(entry.path));
  const inbox = buildPhoneKanban({ model, attention, now: NOW }).columns.inbox;
  expect(keys(inbox.pinned)).toEqual(["first", `lineage:${files[5]!.conversationId}`, "second", "third"]);
  expect(inbox.pinned[1]!.kind).toBe("conversation");
  /* The tab's ⚠n is the pin, and nothing that needs the operator sits under it. */
  expect(inbox.needsYou).toBe(4);
  expect([...inbox.cards, ...inbox.unlinked].some((item) => item.card.needsYou)).toBe(false);
  expect(keys(inbox.cards).sort()).toEqual(["busy", "quiet"]);
  /* The loose ask left Not on a task for the pin; nothing else is loose. */
  expect(inbox.unlinked).toEqual([]);
  /* Its reason is the conversation, in the conversation's hue. */
  expect(inbox.pinned[0]!.resolve().need?.kind).toBe("conversation");
  expect(inbox.pinned[0]!.resolve().edge).toBe("warning");
});

test("a need the queue does not rank keeps the desktop's order behind the ranked ones", () => {
  const files = [asking(1, 600), asking(2, 900), asking(3, 1_200)];
  const tasks = files.map((entry, index) => task(`t${index + 1}`, "assigned", [entry.path]));
  const model = desktop(tasks, files);
  const desktopOrder = model.columns.assigned.cards.map((card) => card.task!.id);
  const assigned = buildPhoneKanban({ model, attention: [attentionKey.conversation(files[2]!.path)], now: NOW }).columns.assigned;
  expect(keys(assigned.pinned)).toEqual(["t3", ...desktopOrder.filter((id) => id !== "t3")]);
});

test("Done shows a window of the newest cards and counts them all", () => {
  const files = Array.from({ length: 45 }, (_, index) => file(index + 1, { lastAgentWorkAt: (NOW - (index + 1) * 60) * 1000 }));
  const tasks = files.map((entry, index) => task(`d${index + 1}`, "done", [entry.path]));
  const model = desktop(tasks, files);
  const first = buildPhoneKanban({ model, now: NOW }).columns.done;
  expect(first.count).toBe(45);
  expect(first.cards).toHaveLength(DONE_WINDOW);
  expect(first.more).toBe(25);
  /* Newest work first: the desktop's order. */
  expect(keys(first.cards).slice(0, 3)).toEqual(["d1", "d2", "d3"]);
  const more = buildPhoneKanban({ model, now: NOW, doneShown: 40 }).columns.done;
  expect(more.cards).toHaveLength(40);
  expect(more.more).toBe(5);
  /* No other column is windowed. */
  const assigned = buildPhoneKanban({ model: desktop(tasks.map((entry) => ({ ...entry, status: "assigned" as const })), files), now: NOW }).columns.assigned;
  expect(assigned.cards).toHaveLength(45);
  expect(assigned.more).toBe(0);
});

test("Not on a task is Inbox's alone, and a pipeline no task owns is a card titled by the pipeline", () => {
  /* The band projection draws a task-less lane once one of its stages has a
     conversation on the board. */
  const files = [file(1), file(2), working(3)];
  const loose = lane("loose", "running", [], { agentPath: files[2]!.path });
  const model = desktop([task("a", "assigned", [files[0]!.path])], files, { pipelines: [loose] });
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(phone.columns.inbox.unlinked.map((item) => [item.kind, item.key]).sort()).toEqual([["conversation", `lineage:${files[1]!.conversationId}`], ["pipeline", "pipeline:loose"]]);
  for (const status of ["assigned", "blocked", "done"] as const) expect(phone.columns[status].unlinked).toEqual([]);
  const pipelineCard = phone.columns.inbox.unlinked.find((item) => item.kind === "pipeline")!.resolve();
  expect(pipelineCard.shown?.pipeline.id).toBe("loose");
  expect(pipelineCard.firstAgent?.path).toBe(files[2]!.path);
  /* A row no task owns draws no agents line: its meta line says it. */
  expect(pipelineCard.agents).toBeNull();
  expect(phone.columns.inbox.working).toBe(1);
});

test("the seat's task and the seat's conversation reach no column", () => {
  const files = [working(1), file(2), working(3)];
  const tasks = [task("seat", "assigned", [files[0]!.path]), task("work", "assigned", [files[1]!.path]), task("mixed", "blocked", [files[2]!.path, files[0]!.path])];
  const seat: SeatRefs = { conversationIds: [files[0]!.conversationId!], paths: [files[0]!.path], previous: { conversationIds: [], paths: [] } };
  const phone = buildPhoneKanban({ model: desktop(tasks, files, { seat }), now: NOW });
  const drawn = KANBAN_STATUSES.flatMap((status) => [...phone.columns[status].pinned, ...phone.columns[status].cards, ...phone.columns[status].unlinked]);
  expect(drawn.map((item) => item.card.task?.id)).not.toContain("seat");
  expect(drawn.flatMap((item) => item.card.members.map((member) => member.file.path))).not.toContain(files[0]!.path);
  expect(phone.columns.assigned.count).toBe(1);
  /* The seat's own work is no share of any tab's count. */
  expect(phone.columns.assigned.working).toBe(0);
  expect(phone.columns.blocked.working).toBe(1);
});

test("a hidden group is in no column and in the desktop's hidden list", () => {
  const files = [file(1), file(2)];
  const tasks = [
    task("shown", "assigned", [files[0]!.path]),
    task("hidden", "assigned", [files[1]!.path], { groupHidden: { at: new Date((NOW + 60) * 1000).toISOString(), by: "operator", admitted: { conversationIds: [files[1]!.conversationId!], paths: [files[1]!.path] } } as never }),
  ];
  const model = desktop(tasks, files);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(keys(phone.columns.assigned.cards)).toEqual(["shown"]);
  expect(phone.columns.assigned.count).toBe(1);
  expect(model.hiddenGroups.map((card) => card.task?.id)).toEqual(["hidden"]);
});

test("a card shows the parked pipeline, else the newest unfinished one, and counts the others", () => {
  const stageFile = working(1);
  const files = [stageFile, file(2)];
  const pipelines = [
    lane("done-one", "completed", ["t"]),
    lane("paused-one", "paused", ["t"]),
    lane("running-one", "running", ["t"], { agentPath: stageFile.path }),
    lane("parked", "needs_decision", ["t"]),
  ];
  const model = desktop([task("t", "assigned", [files[1]!.path])], files, { pipelines });
  const column = buildPhoneKanban({ model, attention: [attentionKey.pipeline("parked")], now: NOW }).columns.assigned;
  /* The parked lane is its seat's: the card shows it, unpinned, without a need. */
  expect(column.pinned).toEqual([]);
  const card = column.cards[0]!.resolve();
  expect(card.shown?.pipeline.id).toBe("parked");
  expect(card.need).toBeNull();
  expect(card.edge).toBeNull();
  expect(card.others).toEqual({ needs: 0, running: 1, paused: 1 });
  expect(card.finished).toBe(false);

  /* Without the decision: the running lane is the newest unfinished one. */
  const calmer = desktop([task("t", "assigned", [files[1]!.path])], files, { pipelines: pipelines.filter((entry) => entry.id !== "parked") });
  const calm = buildPhoneKanban({ model: calmer, now: NOW }).columns.assigned.cards[0]!.resolve();
  expect(calm.shown?.pipeline.id).toBe("running-one");
  expect(calm.others).toEqual({ needs: 0, running: 0, paused: 1 });

  /* Every lane over: the card is finished, and shows the newest. */
  const over = desktop([task("t", "assigned")], [], { pipelines: [lane("a-done", "completed", ["t"]), lane("b-done", "closed", ["t"])] });
  const finished = buildPhoneKanban({ model: over, now: NOW }).columns.assigned.cards[0]!.resolve();
  expect(finished.finished).toBe(true);
  expect(finished.shown).not.toBeNull();
  expect(shownPipeline([])).toBeNull();
});

test("the agents line says only what the pipeline line does not", () => {
  const stage = working(1);
  const outside = working(2);
  const files = [stage, outside, file(3), file(4)];
  const pipelines = [lane("only-stages", "running", ["staged"], { agentPath: stage.path }), lane("with-outside", "running", ["mixed"], { agentPath: stage.path })];
  const tasks = [
    task("staged", "assigned"),
    task("mixed", "assigned", [outside.path]),
    task("plain", "assigned", [files[2]!.path, files[3]!.path]),
    task("empty", "inbox"),
  ];
  const phone = buildPhoneKanban({ model: desktop(tasks, files, { pipelines }), now: NOW });
  const byId = new Map([...phone.columns.assigned.cards, ...phone.columns.inbox.cards].map((item) => [item.card.task!.id, item.resolve()] as const));
  /* Its only working agent is its pipeline's stage: nothing to add. */
  expect(byId.get("staged")!.agents).toBeNull();
  /* An agent working outside the shown pipeline is said. */
  expect(byId.get("mixed")!.agents).toMatchObject({ working: 1 });
  /* No pipeline: the line says the agents, working or not. */
  expect(byId.get("plain")!.agents).toMatchObject({ working: 0, conversations: 2 });
  expect(byId.get("empty")!.agents).toMatchObject({ working: 0, conversations: 0 });
});

test("an empty column points at the nearest column with work, the earlier one on a tie", () => {
  const files = [file(1), file(2)];
  const phone = buildPhoneKanban({ model: desktop([task("a", "assigned", [files[0]!.path]), task("d", "done", [files[1]!.path])], files), now: NOW });
  expect(columnEmpty(phone.columns.blocked)).toBe(true);
  expect(columnEmpty(phone.columns.inbox)).toBe(true);
  expect(nearestWithWork(phone.columns, "blocked")).toBe("assigned");
  expect(nearestWithWork(phone.columns, "inbox")).toBe("assigned");
  expect(nearestWithWork(phone.columns, "assigned")).toBe("done");
  const empty = buildPhoneKanban({ model: desktop([], []), now: NOW });
  expect(nearestWithWork(empty.columns, "assigned")).toBeNull();
  expect(KANBAN_STATUSES.every((status) => columnEmpty(empty.columns[status]))).toBe(true);
});

test("a parked lane asks nothing here, set aside or not, and a closing lane no task owns leaves on the tap", () => {
  const stage = working(1);
  const looseStage = working(2);
  const hidden = { ...lane("hidden", "needs_decision", ["t"]), dismissedAt: new Date((NOW + 60) * 1000).toISOString() } as Pipeline;
  const loose = lane("loose", "needs_decision", [], { agentPath: looseStage.path, stageState: "needs_decision" });
  const pipelines = [hidden, lane("running", "running", ["t"], { agentPath: stage.path }), loose];
  const model = desktop([task("t", "assigned")], [stage, looseStage], { pipelines });
  /* «Needs you» holds forms only (operator, 2026-12-04): a parked lane is its
     seat's, so the desktop card neither asks nor keeps a cleared line for it. */
  expect(model.columns.assigned.cards[0]!.needsYou).toBe(false);
  expect(model.columns.assigned.cards[0]!.cleared).toEqual([]);

  const phone = buildPhoneKanban({ model, attention: [attentionKey.pipeline("loose")], now: NOW });
  const card = phone.columns.assigned.cards[0]!.resolve();
  expect(phone.columns.assigned.pinned).toEqual([]);
  expect(phone.columns.assigned.needsYou).toBe(0);
  expect(card.need).toBeNull();
  expect(card.edge).toBeNull();
  /* The loose lane stays on the board, unpinned and without a need. */
  expect(phone.columns.inbox.pinned).toEqual([]);
  expect(phone.columns.inbox.needsYou).toBe(0);
  expect(keys(phone.columns.inbox.unlinked)).toEqual(["pipeline:loose"]);
  expect(phone.columns.inbox.unlinked[0]!.resolve().need).toBeNull();

  /* Closing: the loose lane is gone from Inbox at once. */
  const closing = buildPhoneKanban({ model, attention: [], closing: ["loose"], now: NOW });
  expect(closing.columns.inbox.pinned).toEqual([]);
  expect(closing.columns.inbox.unlinked).toEqual([]);
  expect(closing.columns.inbox.needsYou).toBe(0);
});

/* #2098: the Overview narrows the model to live work, as its desktop board
   does (#1820). The phone's columns read what the narrowing keeps, and a tab
   counts the cards it draws; a project's board, which narrows nothing, is
   the whole inventory as before. */
test("the Overview's narrowing keeps live work only, and each tab counts what it draws", () => {
  const files = [working(1), file(2), asking(3, 600), file(4), working(5)];
  const tasks = [
    task("a1", "assigned", [files[0]!.path]),
    task("a2", "assigned", [files[1]!.path]),
    task("b1", "blocked", [files[2]!.path]),
    task("d1", "done", [files[3]!.path]),
  ];
  const narrowed = buildPhoneKanban({ model: desktop(tasks, files, { cardFilter: cardHasLiveWork }), now: NOW });
  expect(keys(narrowed.columns.assigned.cards)).toEqual(["a1"]);
  expect(narrowed.columns.assigned.count).toBe(1);
  expect(narrowed.columns.assigned.working).toBe(1);
  expect(keys(narrowed.columns.blocked.pinned)).toEqual(["b1"]);
  expect(narrowed.columns.done.count).toBe(0);
  expect(columnEmpty(narrowed.columns.done)).toBe(true);
  /* The working row no task owns is live, so Not on a task keeps it. */
  expect(narrowed.columns.inbox.unlinked.map((item) => item.resolve().firstAgent?.path)).toEqual([files[4]!.path]);

  const whole = buildPhoneKanban({ model: desktop(tasks, files), now: NOW });
  expect(keys(whole.columns.assigned.cards)).toEqual(["a1", "a2"]);
  expect(whole.columns.assigned.count).toBe(2);
  expect(whole.columns.done.count).toBe(1);
});

/* docs/design/needs-attention.md §4, §5: the phone card reads the desktop
   card's reasons, and a card someone cleared keeps who cleared it until
   something new asks. */
test("a phone card carries the reasons its Dismiss clears, and a cleared card says who cleared it", () => {
  const asker = asking(1, 300);
  const clearedAsker = { ...asking(2, 600), attentionDismissal: { at: new Date((NOW - 60) * 1000).toISOString(), by: { kind: "operator" as const, surface: "phone" as const } } };
  const parked = lane("parked", "needs_decision", ["t-ask"]);
  const model = desktop([task("t-ask", "assigned", [asker.path]), task("t-clear", "assigned", [clearedAsker.path])], [asker, clearedAsker], { pipelines: [parked] });
  const phone = buildPhoneKanban({ model, attention: [attentionKey.conversation(asker.path), attentionKey.pipeline("parked")], now: NOW });
  const byId = new Map([...phone.columns.assigned.pinned, ...phone.columns.assigned.cards].map((item) => [item.card.task!.id, item.resolve()] as const));

  const ask = byId.get("t-ask")!;
  /* The parked lane is no reason: its stop goes to its project's seat. */
  expect(ask.reasons.map((need) => need.key).sort()).toEqual(["tool-1"]);
  /* The one the queue ranks first names the badge. */
  expect(ask.need).toMatchObject({ kind: "conversation", reason: { key: "tool-1" } });
  expect(ask.cleared).toBeNull();

  const clear = byId.get("t-clear")!;
  expect(clear.need).toBeNull();
  expect(clear.reasons).toEqual([]);
  expect(clear.cleared).toMatchObject({ by: { kind: "operator", surface: "phone" }, need: { key: "tool-2" } });
  expect(phone.columns.assigned.needsYou).toBe(1);
});

test("a parked lane, closing or not, is not among the reasons a card's Dismiss would clear", () => {
  const parked = lane("parked", "needs_decision", ["t"]);
  const model = desktop([task("t", "assigned")], [], { pipelines: [parked] });
  const open = buildPhoneKanban({ model, now: NOW });
  expect(open.columns.assigned.pinned).toEqual([]);
  expect(open.columns.assigned.cards[0]!.resolve().reasons).toEqual([]);
  const closing = buildPhoneKanban({ model, closing: ["parked"], now: NOW });
  expect(closing.columns.assigned.pinned).toEqual([]);
  expect(closing.columns.assigned.cards[0]!.resolve().reasons).toEqual([]);
});

test("the phone's Inbox tab lifts work in flight, then takes high first and low last, as the desktop Inbox does; Assigned ignores priority", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const busy = working(31, { lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 240) * 1000, mtime: NOW - 240 } as Partial<FileEntry>);
  const busyToo = working(32, { lastTurn: { startedAt: (NOW - 800) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 200) * 1000, mtime: NOW - 200 } as Partial<FileEntry>);
  const tasks = [
    task("low-busy", "inbox", [busy.path], { priority: "low", updatedAt: iso(NOW - 9000) }),
    task("normal-new", "inbox", [], { updatedAt: iso(NOW - 10) }),
    task("high-old", "inbox", [], { priority: "high", updatedAt: iso(NOW - 8000) }),
    task("normal-old", "inbox", [], { updatedAt: iso(NOW - 7000) }),
    task("low-new", "inbox", [], { priority: "low", updatedAt: iso(NOW - 20) }),
    task("assigned-low", "assigned", [busyToo.path], { priority: "low", updatedAt: iso(NOW - 9000) }),
    task("assigned-high", "assigned", [], { priority: "high", updatedAt: iso(NOW - 10) }),
  ];
  const model = desktop(tasks, [busy, busyToo]);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(keys(phone.columns.inbox.cards)).toEqual(["low-busy", "high-old", "normal-new", "normal-old", "low-new"]);
  expect(keys(phone.columns.inbox.cards)).toEqual(model.columns.inbox.cards.map((card) => card.task!.id));
  expect(keys(phone.columns.assigned.cards)).toEqual(["assigned-low", "assigned-high"]);
});


test("an operator hold is pinned and counted like the desktop needs-you motion", () => {
  const held = task("hold", "blocked", [], { hold: { kind: "operator", note: "Choose the release", since: "2026-10-02T09:00:00.000Z", by: "agent" } });
  const model = desktop([held], []);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(model.columns.blocked.needsYou).toBe(1);
  expect(phone.columns.blocked.needsYou).toBe(1);
  expect(phone.columns.blocked.pinned[0]?.card.motion.key).toBe("needs-you");
  expect(phone.columns.blocked.pinned[0]?.resolve().edge).toBe("warning");
});

test("an operator-held open step uses shared needs-you motion in the phone queue", () => {
  const heldStep = task("held-step", "assigned", [], { steps: [
    { id: "choose", text: "Choose a release", state: "open", hold: { kind: "operator", note: "Choose the release", since: "2026-10-02T09:00:00.000Z", by: "agent" } },
  ] });
  const model = desktop([heldStep], []);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(model.columns.assigned.needsYou).toBe(1);
  expect(phone.columns.assigned.needsYou).toBe(1);
  expect(phone.columns.assigned.pinned.map((item) => item.card.task?.id)).toEqual(["held-step"]);
  expect(phone.columns.assigned.pinned[0]?.card.motion).toMatchObject({ key: "needs-you", reason: heldStep.steps![0]!.hold, since: heldStep.steps![0]!.hold!.since });
});

test("a pending move away from an operator hold uses the shared stopped motion", () => {
  const held = task("optimistic-hold", "blocked", [], { hold: { kind: "operator", note: "Choose the release", since: "2026-10-02T09:00:00.000Z", by: "operator" } });
  const model = desktop([held], [], { overrides: new Map([[held.id, "assigned"]]) });
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(model.columns.assigned.cards[0]?.motion.key).toBe("stopped");
  expect(phone.columns.assigned.needsYou).toBe(0);
  expect(phone.columns.assigned.cards[0]?.card.motion.key).toBe("stopped");
});

test("a card that waits only on its prototype review is pinned, counted and says so; a card with a reason of its own keeps that reason", () => {
  const review = { latestReviewId: "pr_round", waitingReviewId: "pr_round", title: "Layout", rounds: 1, createdAt: "2026-10-01T00:00:00Z" };
  const model = desktop([
    task("quiet", "assigned"),
    task("prototype", "assigned", [], { prototypeReview: review }),
    task("asks", "assigned", [file(1).path], { prototypeReview: review }),
    task("chosen", "assigned", [], { prototypeReview: { ...review, waitingReviewId: null } }),
  ], [asking(1, 300)]);
  const phone = buildPhoneKanban({ model, now: NOW });
  const column = phone.columns.assigned;
  expect(model.columns.assigned.needsYou).toBe(2);
  expect(column.needsYou).toBe(2);
  expect(keys(column.pinned).sort()).toEqual(["asks", "prototype"]);
  const card = (id: string) => [...column.pinned, ...column.cards].find((item) => item.card.task?.id === id)!.resolve();
  expect(card("prototype").waitsOnPrototype).toBe(true);
  expect(card("prototype").edge).toBe("warning");
  expect(card("asks").waitsOnPrototype).toBe(false);
  expect(card("asks").need?.kind).toBe("conversation");
  expect(card("chosen").waitsOnPrototype).toBe(false);
  expect(card("quiet").waitsOnPrototype).toBe(false);
});


test("a covered prototype is unpinned and uncounted on the phone without recording a choice", () => {
  const review = { latestReviewId: "round-a", waitingReviewId: "round-a", title: "Layout", rounds: 1, createdAt: "2026-10-01T00:00:00Z", waitingDismissal: { at: "2026-10-02T00:00:00Z", by: { kind: "operator" as const } } };
  const model = desktop([task("prototype", "assigned", [], { prototypeReview: review })], []);
  const phone = buildPhoneKanban({ model, now: NOW });
  expect(phone.columns.assigned.needsYou).toBe(0);
  expect(phone.columns.assigned.pinned).toHaveLength(0);
  expect(phone.columns.assigned.cards[0]!.resolve().waitsOnPrototype).toBe(false);
});

test("a message stuck in delivery is named on its card and neither pins nor counts under the tab's ⚠; an ask beside it still leads", () => {
  const stuckDelivery = { since: new Date((NOW - 2_400) * 1000).toISOString(), attempts: 2, state: "held" } as FileEntry["stuckDelivery"];
  const files = [working(1, { stuckDelivery }), asking(2, 600), file(3, { stuckDelivery }), asking(4, 900)];
  const tasks = [
    task("stuck", "assigned", [files[0]!.path]),
    task("asks", "assigned", [files[1]!.path]),
    task("both", "assigned", [files[2]!.path, files[3]!.path]),
  ];
  const model = desktop(tasks, files);
  const attention = files.map((entry) => attentionKey.conversation(entry.path));
  const assigned = buildPhoneKanban({ model, attention, now: NOW }).columns.assigned;
  /* The stuck card keeps its reason, named on its card, behind every card that waits. */
  expect(keys(assigned.pinned).sort()).toEqual(["asks", "both"]);
  expect(assigned.needsYou).toBe(2);
  const stuck = assigned.cards.find((item) => item.card.task?.id === "stuck")!.resolve();
  expect(stuck.reasons.map((need) => need.kind)).toEqual(["delivery"]);
  expect(stuck.card.needsYou).toBe(false);
  /* A card with an ask and a stuck delivery leads with the ask. */
  const both = assigned.pinned.find((item) => item.card.task?.id === "both")!.resolve();
  expect(both.need?.kind === "conversation" && both.need.reason.kind).toBe("question");
});

test("counting and slicing the phone rows leaves detail work until each card is drawn", () => {
  const model = desktop([...Array.from({ length: 30 }, (_, i) => task(String(i), "assigned")), task("later", "blocked")], []);
  const built: string[] = [];
  for (const column of Object.values(model.columns)) for (const card of column.shown) {
    // firstAgentOf reads members even on a task without agents.
    const members = card.members;
    Object.defineProperty(card, "members", { get() { built.push(card.id); return members; } });
  }
  const { columns } = buildPhoneKanban({ model, now: NOW });
  expect(columns.assigned.count).toBe(30);
  expect(columns.blocked.count).toBe(1);
  expect(built).toEqual([]);
  const first = columns.assigned.cards.slice(0, 9);
  first.forEach(row => row.resolve());
  expect([...new Set(built)]).toEqual(first.map(row => row.key));
  built.length = 0;
  [...columns.assigned.cards, ...columns.blocked.cards].forEach(row => row.resolve());
  expect([...new Set(built)]).toEqual([...columns.assigned.cards.slice(9), ...columns.blocked.cards].map(row => row.key));
});
