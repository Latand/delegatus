import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadTasks } from "@/lib/tasks/store";

import type { Flow } from "@/lib/flows/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { buildSchemeLayout, type SchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands, layoutTaskBands } from "@/components/scheme/taskBands";
import { createTaskWorkflowProjector, projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";
import { buildPhoneKanban } from "@/components/mobile/phoneKanbanModel";

import { conversationIdentity } from "@/lib/accounts/identity";
import { buildKanbanModel, createKanbanModel, cardHasLiveWork, holdsOnlyDrafts, KANBAN_STATUSES, summarizePipeline, taskReasonFiltersOfCard, timelineGroup, workingStageConversations, type KanbanCard, type KanbanModelInput } from "./kanbanModel";
import { conversationOwners } from "./kanbanFocus";
import { pipelineProgress } from "./PipelineSection";
import { translate, type TFunction } from "@/lib/i18n";

/* Pure projection tests: invented tasks, transcripts and pipelines, a layout
   built the way the scheme builds it, and the real band projection on top. */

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
    model: null,
    pendingQuestion: null,
    waitingInput: null,
    name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}

function task(id: string, status: TaskStatus, paths: readonly string[] = [], extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text: `Task ${id}\nWhat ${id} is about`,
    status,
    ...(status === "done" ? { doneAt: new Date(NOW * 1000).toISOString() } : {}),
    placement: "unplaced",
    assignments: paths.map((path, index) => ({ path, conversationId: path.startsWith("/fixture/conversation-") ? `conversation_fixture_${path.match(/(\d+)/)![1]}` : `conversation_elided_${id}_${index}`, panePid: null, state: "delivered", error: null, at: "2026-09-14T10:00:00.000Z" })),
    createdAt: `2026-09-14T10:${String(Number(id.replace(/\D/g, "")) % 60).padStart(2, "0")}:00.000Z`,
    updatedAt: "2026-09-14T10:00:00.000Z",
    ...extra,
  } as BoardTask;
}

function layout(files: readonly FileEntry[]): SchemeLayout {
  const nodes = files.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  return {
    nodes,
    groups: [],
    stacks: [],
    decks: [],
    drafts: [],
    slots: [],
    regionTasks: [],
    edges: [],
    links: [],
    loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])),
    width: files.length * 648,
    height: 880,
  } as unknown as SchemeLayout;
}

function model(tasks: readonly BoardTask[], files: readonly FileEntry[], options: { pipelines?: Pipeline[]; query?: string; overrides?: Map<string, TaskStatus>; reasonFilter?: "needs-you" | "queued" | "waiting" | "postponed" | "no-reason"; cardFilter?: (card: KanbanCard) => boolean } = {}) {
  const pipelines = options.pipelines ?? [];
  const projection = projectTaskWorkflows([...tasks], pipelines, [], [...files]);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task", deferDoneVisibility: true });
  return buildKanbanModel({ bands, tasks, pipelines, projection, files, query: options.query, cardFilter: options.cardFilter, reasonFilter: options.reasonFilter, statusOverrides: options.overrides, now: NOW });
}

// Retained from the retired board suite: the supported board consumes the same band projection.
test.each([false, true])("a direct-review deck stays with its primary subject band, task linked: %s", linked => {
  const anchor = file(0);
  const base = layout([anchor]);
  const flow: import("../flows/reviewGroup").DirectReviewGroup = {
    id: "direct-review::fixture", kind: "direct-review", project: "fixture", cwd: "/repo",
    implementerPath: anchor.path, implementerConversationId: anchor.conversationId!,
    roles: { implementer: { engine: "codex", model: null, effort: null }, reviewer: { engine: "codex", model: null, effort: null } },
    state: "done_comment", stateDetail: null, rounds: [], createdAt: "2026-01-01T00:00:00Z", closedAt: null,
  };
  const deckKey = "deck::" + flow.id;
  base.decks = [{ key: deckKey, flow, rounds: [], x: 700, y: 100, w: 600, h: 810 }];
  base.byPath.set(deckKey, base.decks[0]!);
  const tasks = linked ? [task("a", "assigned", [anchor.path], { createdAt: "2026-01-01T00:00:00Z" }),
    task("b", "assigned", [anchor.path], { createdAt: "2026-01-02T00:00:00Z" })] : [];
  const projection = projectTaskWorkflows(tasks, [], [], [anchor]);
  const bands = buildTaskBands(base, { tasks, projection, untitled: "Untitled" });
  const owners = bands.filter(band => band.members.some(member => member.key === deckKey));
  expect(owners).toHaveLength(1);
  expect(owners[0]!.members.some(member => member.key === anchor.path)).toBe(true);
  const placed = layoutTaskBands(base, bands, { mode: "near", viewportWidth: 1440, reader: null,
    expandedDecks: new Set([deckKey]), collapsedDecks: new Set() }).layout;
  expect(placed.decks.map(deck => deck.key)).toEqual([deckKey]);
  expect(placed.byPath.has(deckKey)).toBe(true);
  const board = buildKanbanModel({ bands, tasks, pipelines: [], projection, files: [anchor], now: NOW });
  const cards = [...board.unlinked, ...KANBAN_STATUSES.flatMap(status => board.columns[status].cards)];
  expect(cards.filter(card => card.members.some(member => member.file.path === anchor.path))).toHaveLength(1);
  // A retained deck never brings an absent subject back onto the board.
  const missing = { ...base, nodes: [], byPath: new Map([[deckKey, base.decks[0]!]]) };
  const missingBands = buildTaskBands(missing, { tasks: [], projection: projectTaskWorkflows([], [], [], []), untitled: "Untitled" });
  expect(missingBands.flatMap(band => band.members)).toEqual([]);
});

test("unlinked card reuse follows working and cleared-attention deadlines, replacements and removal", () => {
  const build = createKanbanModel();
  const clearedAt = new Date(NOW * 1000).toISOString();
  const quiet = file(700);
  const cleared = file(701, { attentionDismissal: {
    at: clearedAt, by: { kind: "system" }, reasonId: "cleared-question",
    cleared: { reason: "question", raisedAt: NOW - 120 },
  } as FileEntry["attentionDismissal"] });
  const busy = file(702, { activity: "live", proc: "running", mtime: NOW,
    lastTurn: { startedAt: NOW * 1000, endedAt: null } });
  const input = (files: FileEntry[], now = NOW): KanbanModelInput => {
    const projection = projectTaskWorkflows([], [], [], files);
    return { files, now, tasks: [], pipelines: [], projection, bands: buildTaskBands(layout(files), { tasks: [], projection, untitled: "Untitled" }) };
  };
  const initial = input([quiet, cleared, busy]);
  const first = build(initial);
  const later = build({ ...initial, now: NOW + 30 });
  expect(later).toEqual(buildKanbanModel({ ...initial, now: NOW + 30 }));
  expect(later.unlinked.find(card => card.members[0]?.file === quiet)).toBe(first.unlinked.find(card => card.members[0]?.file === quiet));
  for (const delta of [0, 299, 300, 301, 600, 24 * 3600 - 0.001, 24 * 3600, 24 * 3600 + 0.001, 72 * 3600, 0]) {
    const next = { ...initial, now: NOW + delta };
    expect(build(next)).toEqual(buildKanbanModel(next));
  }
  const expired = build({ ...initial, now: NOW + 24 * 3600 + 1 });
  expect(expired.unlinked.find(card => card.members[0]?.file === cleared)?.cleared).toHaveLength(0);
  for (const files of [
    [quiet, { ...cleared, title: "Renamed" }, busy],
    [{ ...quiet, lastAgentWorkAt: (NOW + 10) * 1000 }, busy],
    [quiet, { ...busy, path: "/fixture/new-generation.jsonl" }],
    [quiet], [], [quiet, cleared, busy],
  ]) {
    const next = input(files);
    expect(build(next)).toEqual(buildKanbanModel(next));
  }
  const projected = build(initial);
  expect(build({ ...initial, query: "absent", reasonFilter: "needs-you" })).toEqual(buildKanbanModel({ ...initial, query: "absent", reasonFilter: "needs-you" }));
  expect(build({ ...initial, seat: { paths: [quiet.path], conversationIds: [] } })).toEqual(buildKanbanModel({ ...initial, seat: { paths: [quiet.path], conversationIds: [] } }));
  expect(projected.unlinked).toHaveLength(3);
});

function simpleHeldInput(title: string): KanbanModelInput {
  const tasks = [{ ...task("held", "assigned", []), text: title }], projection = projectTaskWorkflows(tasks, [], [], []);
  return { tasks, files: [], pipelines: [], projection, now: NOW, bands: buildTaskBands(layout([]), { tasks, projection, untitled: "Untitled", deferDoneVisibility: true }) };
}

test("a held model stays as it was whatever changed, and catches up when it is let go", () => {
  const before = { ...simpleHeldInput("Before"), now: NOW }, after = { ...simpleHeldInput("After"), now: NOW + 3600 };
  const build = createKanbanModel();
  /* Nothing was built yet: a hold has nothing to keep. */
  const first = build(before, true);
  expect(first).toEqual(buildKanbanModel(before));
  expect(build(after, true)).toBe(first);
  expect(build(after)).toEqual(buildKanbanModel(after));
});

test("member clock reuse preserves attention and activity boundaries in both time directions", () => {
  const files = [file(730),
    file(731, { bridgeAsk: { id: "legacy-ask", at: iso(NOW) } }),
    file(732, { bridgeAsks: [{ id: "ask", at: iso(NOW) }] }),
    file(733, { stuckDelivery: { since: iso(NOW), attempts: 1, state: "assigned" } }),
    file(734, { memoryKill: { at: iso(NOW + 1), limitBytes: 1024, limit: "agent", fatal: true } }),
    file(735, { activity: "stalled", proc: "running", mtime: NOW }),
    file(736, { activity: "live", proc: "running", mtime: NOW,
      agentActivity: { lastRecordAt: NOW * 1000 }, lastTurn: { startedAt: NOW * 1000, endedAt: null } }),
  ];
  const tasks = files.map((entry, i) => task(`t${730 + i}`, "assigned", [entry.path]));
  const projection = projectTaskWorkflows(tasks, [], [], files);
  const view: KanbanModelInput = { tasks, files, pipelines: [], projection, now: NOW,
    bands: buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled", deferDoneVisibility: true }) };
  const build = createKanbanModel(), first = build(view);
  for (const boundary of [0, 1, 600, 1800, 7200, 86401, 3 * 86400]) {
    for (const delta of [-0.001, 0, 0.001]) {
      const next = { ...view, now: NOW + boundary + delta }, result = build(next);
      expect(result).toEqual(buildKanbanModel(next));
      expect(result.columns.assigned.cards.find(card => card.id === "task:t730"))
        .toBe(first.columns.assigned.cards.find(card => card.id === "task:t730"));
    }
  }
  expect(build(view)).toEqual(buildKanbanModel(view));
  /* A stuck delivery stays the card's reason inside its window and owes the operator no answer. */
  const stuck = build({ ...view, now: NOW + 1800 }).columns.assigned.cards.find(card => card.id === "task:t733");
  expect(stuck?.reasons.map(reason => reason.kind)).toEqual(["delivery"]);
  expect(stuck?.needsYou).toBe(false);
  /* The Overview keeps it in view, named by its fault. */
  expect(cardHasLiveWork(stuck!)).toBe(true);
  expect(build({ ...view, now: NOW + 7201 }).columns.assigned.cards.find(card => card.id === "task:t731")?.needsYou).toBe(false);
});

test("working candidate indexes follow fresh metadata, arrivals, removals and turn transitions outside visible bands", () => {
  const build = createKanbanModel(), project = createTaskWorkflowProjector();
  const tasks: BoardTask[] = [], pipelines: Pipeline[] = [], flows: Flow[] = [];
  const bands: KanbanModelInput["bands"] = [];
  const quiet = file(740), live = file(741, { activity: "live", proc: "running",
    lastTurn: { startedAt: NOW * 1000, endedAt: null } });
  const counts = [0, 1, 1, 1, 0, 0, 0, 0, 1];
  let index = 0;
  for (const files of [[quiet], [quiet, live], [live, quiet],
    [{ ...live, size: 300, mtime: NOW }, quiet],
    [{ ...live, lastTurn: { startedAt: NOW * 1000, endedAt: NOW * 1000 + 1 } }, quiet],
    [{ ...live, proc: "killed" as const }, quiet], [quiet], [], [live]]) {
    const view = { tasks, pipelines, flows, bands, files, now: NOW, projection: project(tasks, pipelines, flows, files) };
    expect(build(view)).toEqual(buildKanbanModel(view));
    expect(build(view).totals.working).toBe(counts[index++]);
  }
});

test("incremental cards retain unrelated work and agree with a full rebuild after edits, arrivals, removals and ageing", () => {
  const project = createTaskWorkflowProjector(), build = createKanbanModel();
  const a = file(1), b = file(2);
  const tasks = [task("t1", "assigned", [a.path]), task("t2", "assigned", [b.path])];
  const input = (rows: BoardTask[], files: FileEntry[], overrides: Partial<KanbanModelInput> = {}): KanbanModelInput => {
    const projection = project(rows, [], [], files);
    return { tasks: rows, files, pipelines: [], projection, bands: buildTaskBands(layout(files), { tasks: rows, projection, untitled: "Untitled", deferDoneVisibility: true }), now: NOW, ...overrides };
  };
  const first = build(input(tasks, [a, b]));
  const changed = { ...a, lastAgentWorkAt: NOW * 1000, title: "Updated worker" };
  const nextInput = input(tasks, [changed, b]);
  const next = build(nextInput);
  expect(next).toEqual(buildKanbanModel(nextInput));
  expect(next.columns.assigned.cards.find(card => card.id === "task:t2")).toBe(first.columns.assigned.cards.find(card => card.id === "task:t2"));
  expect(next.columns.assigned.cards.find(card => card.id === "task:t1")).not.toBe(first.columns.assigned.cards.find(card => card.id === "task:t1"));
  for (const view of [
    input([{ ...tasks[0], text: "Renamed task" }, tasks[1]], [changed, b]),
    input(tasks, [b]), input(tasks, [changed, b]),
    input(tasks, [changed, b], { query: "Updated" }),
    input(tasks, [changed, b], { statusOverrides: new Map([["t1", "done"]]) }),
    input(tasks, [changed, b], { now: NOW + 4 * 24 * 3600 }),
    input([], []), input(tasks, [changed, b]),
  ]) expect(build(view)).toEqual(buildKanbanModel(view));
});

test("hidden file freshness reuses the model while working changes, clocks and failed launch payloads remain current", () => {
  const project = createTaskWorkflowProjector(), build = createKanbanModel();
  const visible = file(710), hidden = file(711, { activity: "stalled", proc: "running", mtime: NOW - 7201 });
  const tasks = [task("t710", "assigned", [visible.path, hidden.path])], pipelines: Pipeline[] = [], flows: Flow[] = [];
  const projection = project(tasks, pipelines, flows, [visible, hidden]);
  const bands = buildTaskBands(layout([visible]), { tasks, projection, untitled: "Untitled", deferDoneVisibility: true });
  const base: KanbanModelInput = { tasks, pipelines, flows, bands, projection, files: [visible, hidden], now: NOW };
  let previous = build(base);
  expect(previous.totals.working).toBe(1);
  for (const update of [{ ...hidden, size: 200 }, { ...hidden, size: 300, mtime: NOW - 7202 }]) {
    const files = [visible, update], next = { ...base, files, projection: project(tasks, pipelines, flows, files) };
    const result = build(next);
    expect(result).toEqual(buildKanbanModel(next));
    expect(result).toBe(previous);
    previous = result;
  }
  // Freshness brings this open turn back inside the stalled-attention window.
  const files = [visible, { ...hidden, mtime: NOW }];
  const active = { ...base, files, projection: project(tasks, pipelines, flows, files) };
  expect(build(active)).toEqual(buildKanbanModel(active));
  expect(build(active)).not.toBe(previous);
  expect(build(active).totals.working).toBe(0);
  for (const now of [NOW + 299, NOW + 300, NOW + 301, NOW + 4 * 24 * 3600, 0]) {
    expect(build({ ...active, now })).toEqual(buildKanbanModel({ ...active, now }));
  }
  const failed = file(711, { path: "spawn:failed-launch", spawn: { state: "failed", error: "Launch refused" } as FileEntry["spawn"] });
  const failedTasks = [task("t711", "assigned", [], { assignments: [{ path: failed.path, conversationId: failed.conversationId, panePid: null, state: "failed", error: "Launch refused", at: iso(NOW) }] })];
  const failedBands = buildTaskBands(layout([]), { tasks: failedTasks, projection: project(failedTasks, pipelines, flows, [failed]), untitled: "Untitled", deferDoneVisibility: true });
  for (const file of [failed, { ...failed, size: 22, mtime: NOW }]) {
    const next = { ...base, bands: failedBands, tasks: failedTasks, files: [file], projection: project(failedTasks, pipelines, flows, [file]) };
    const actual = build(next);
    expect(actual).toEqual(buildKanbanModel(next));
    expect(actual.columns.assigned.cards[0].unstarted[0].failed?.file).toBe(file);
  }
});

test("ordinary task clock reuse preserves expiry and falls back for naming, holds, steps and unresolved launches", () => {
  const agent = file(720, { activity: "live", proc: "running", mtime: NOW, lastTurn: { startedAt: NOW * 1000, endedAt: null } });
  const simple = task("t720", "done", [agent.path], { doneAt: iso(NOW) });
  const holds = { kind: "postponed" as const, note: "After the boundary", since: iso(NOW), until: iso(NOW + 60), by: "operator" as const };
  for (const row of [simple,
    { ...simple, status: "blocked" as const, hold: holds },
    { ...simple, status: "assigned" as const, steps: [{ id: "later", text: "Next", state: "open" as const, hold: holds }] },
    { ...simple, text: "", createdAt: iso(NOW), origin: { kind: "conversation" as const, key: agent.conversationId!, refinement: "pending" as const } },
    { ...simple, status: "assigned" as const, assignments: [{ path: null, launchId: "unresolved", panePid: null, state: "spawning" as const, error: null, at: iso(NOW) }] },
  ]) {
    const build = createKanbanModel();
    const projection = projectTaskWorkflows([row], [], [], [agent]);
    const view: KanbanModelInput = { tasks: [row], pipelines: [], files: [agent], projection,
      bands: buildTaskBands(layout([agent]), { tasks: [row], projection, untitled: "Untitled", deferDoneVisibility: true }), now: NOW };
    const first = build(view);
    for (const delta of [30, 59.999, 60, 60.001, 299.999, 300, 300.001, 899.999, 900, 900.001, 3 * 86400, 3 * 86400 + 0.001, 0]) {
      const input = { ...view, now: NOW + delta }, result = build(input);
      expect(result).toEqual(buildKanbanModel(input));
      if (row === simple && delta === 30) expect(result.columns.done.cards[0]).toBe(first.columns.done.cards[0]);
    }
  }
});

test("a held task refreshes when its target changes, and seat designation invalidates cached cards", () => {
  const project = createTaskWorkflowProjector(), build = createKanbanModel();
  const member = file(1);
  const held = task("t1", "blocked", [member.path], { hold: { kind: "task", ref: "t2", note: "After the target", since: new Date(NOW * 1000).toISOString(), by: "operator" } });
  const target = task("t2", "inbox");
  for (const [rows, seat] of [
    [[held, target], null],
    [[held, { ...target, status: "done", text: "Finished target" }], null],
    [[held, target], { conversationIds: [member.conversationId!], paths: [member.path], previous: { conversationIds: [], paths: [] } }],
  ] as const) {
    const projection = project(rows, [], [], [member]);
    const view: KanbanModelInput = { tasks: rows, files: [member], pipelines: [], projection, seat: seat as KanbanModelInput["seat"], now: NOW,
      bands: buildTaskBands(layout([member]), { tasks: rows, projection, untitled: "Untitled", deferDoneVisibility: true }) };
    expect(build(view)).toEqual(buildKanbanModel(view));
  }
});

test("every stored task is a card in exactly one column or counted off the board, at a thousand tasks", () => {
  const files: FileEntry[] = [];
  const tasks: BoardTask[] = [];
  let conversation = 0;
  const statuses: Array<[TaskStatus, number]> = [["done", 420], ["assigned", 300], ["inbox", 180], ["blocked", 100]];
  let n = 0;
  for (const [status, count] of statuses) {
    for (let i = 0; i < count; i += 1) {
      n += 1;
      if (status === "assigned") {
        const member = file(conversation++);
        files.push(member);
        /* Every fifth assigned task also names a conversation the scheme window elided. */
        const paths = i % 5 === 0 ? [member.path, `/elided/conversation-${n}.jsonl`] : [member.path];
        tasks.push(task(`t${n}`, status, paths));
      } else if (status === "done" && i < 25) {
        tasks.push(task(`t${n}`, status, [], { board: "hidden" }));
      } else {
        tasks.push(task(`t${n}`, status));
      }
    }
  }
  /* Twelve conversations belong to two tasks; forty run with no task at all. */
  for (let i = 0; i < 12; i += 1) {
    tasks.push(task(`shared${i}`, "blocked", [files[i]!.path]));
  }
  for (let i = 0; i < 40; i += 1) files.push(file(conversation++));

  const started = performance.now();
  const result = model(tasks, files);
  const elapsed = performance.now() - started;

  const placed = new Map<string, TaskStatus>();
  for (const status of KANBAN_STATUSES) {
    for (const card of result.columns[status].cards) {
      expect(card.task).not.toBeNull();
      expect(placed.has(card.task!.id)).toBe(false);
      placed.set(card.task!.id, status);
    }
  }
  const offBoard = new Set(result.offBoard.map((entry) => entry.id));
  for (const entry of tasks) expect(placed.has(entry.id) !== offBoard.has(entry.id)).toBe(true);
  expect(placed.size + offBoard.size).toBe(1012);
  expect(offBoard.size).toBe(25);
  expect(result.columns.done.cards).toHaveLength(395);
  expect(result.columns.assigned.cards).toHaveLength(300);
  expect(result.columns.inbox.cards).toHaveLength(180);
  expect(result.columns.blocked.cards).toHaveLength(112);
  expect(result.totals).toMatchObject({ tasks: 1012, onBoard: 987 });

  /* Each conversation is one member somewhere, plus a mirror where it is shared. */
  const members = new Map<string, number>();
  for (const status of KANBAN_STATUSES) for (const card of result.columns[status].cards) for (const member of card.members) members.set(member.file.path, (members.get(member.file.path) ?? 0) + 1);
  for (const card of result.unlinked) for (const member of card.members) members.set(member.file.path, (members.get(member.file.path) ?? 0) + 1);
  expect(members.size).toBe(340);
  expect([...members.values()].every((count) => count === 1)).toBe(true);
  const mirrors = KANBAN_STATUSES.flatMap((status) => result.columns[status].cards.flatMap((card) => card.mirrors));
  expect(mirrors).toHaveLength(12);
  expect(result.unlinked).toHaveLength(40);

  /* An elided conversation still counts on its card. */
  const withElided = result.columns.assigned.cards.find((card) => card.task!.id === "t421")!;
  expect(withElided.conversations).toBe(2);
  expect(withElided.notLoaded).toBe(1);

  /* Bands plus projection for the whole corpus, reported rather than asserted:
     how fast a shared runner happens to be is not a property of the model (#1761). */
  console.log(JSON.stringify({ probe: "kanban-model-1012-tasks", ms: Math.round(elapsed) }));
});

test("a searched projection at a thousand tasks keeps every matching card", () => {
  const files = Array.from({ length: 300 }, (_, index) => file(index));
  const tasks = Array.from({ length: 1000 }, (_, index) => task(`t${index}`, KANBAN_STATUSES[index % 4]!, index < 300 ? [files[index]!.path] : []));
  const projection = projectTaskWorkflows(tasks, [], [], files);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const unfiltered = buildKanbanModel({ bands, tasks, pipelines: [], projection, now: NOW });
  const started = performance.now();
  const searched = buildKanbanModel({ bands, tasks, pipelines: [], projection, now: NOW, query: "t99" });
  console.log(JSON.stringify({ probe: "kanban-search-1000-tasks", ms: Math.round(performance.now() - started) }));
  const shownIds = (result: typeof searched) => KANBAN_STATUSES.flatMap((status) => result.columns[status].shown.map((card) => card.task!.id)).sort();
  // "t99" names t99 and t990 to t999, and nothing else among the thousand.
  const expected = shownIds(unfiltered).filter((id) => id.startsWith("t99"));
  expect(expected).toHaveLength(11);
  expect(shownIds(searched)).toEqual(expected);
});

test("columns sort by agent work, ignore metadata, and put unknown work last with stable ties", () => {
  const files = [file(1, { lastAgentWorkAt: 1000, activity: "live" }), file(2, { lastAgentWorkAt: 2000 }), file(3, { lastAgentWorkAt: 3000 }), file(4)];
  const rows = [task("old", "assigned", [files[0]!.path]), task("recent", "assigned", [files[1]!.path]),
    task("group", "assigned", [files[0]!.path, files[2]!.path]), task("never-b", "assigned", [files[3]!.path]), task("never-a", "assigned")];
  const order = (rows: BoardTask[]) => model(rows, files).columns.assigned.cards.map(card => card.task!.id);
  expect(order(rows)).toEqual(["group", "recent", "old", "never-a", "never-b"]);
  expect(order(rows.map(row => ({ ...row, text: "Renamed", updatedAt: "2099-01-01T00:00:00Z" })))).toEqual(order(rows));
  files[0] = { ...files[0]!, lastAgentWorkAt: 4000 };
  expect(order(rows).slice(0, 2)).toEqual(["group", "old"]);
  expect(model([task("other", "blocked", [files[2]!.path])], files).columns.blocked.cards[0]?.task?.id).toBe("other");
});

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/* A lane with its build stage running, and the attempt that runs it. */
function buildingLane(id: string, taskId: string, attempt: { conversationId?: string | null; agentPath?: string | null; startedAt: string }): Pipeline {
  return {
    id,
    task: `Lane ${id}`,
    project: "fixture",
    state: "running",
    taskIds: [taskId],
    cursor: { stageId: "build", state: "running", input: null, activatedBy: null },
    stages: [
      { id: "build", kind: "run", prompt: "", next: "review", effectiveRole: {} },
      { id: "review", kind: "run", prompt: "", next: null, effectiveRole: {} },
    ],
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", activatedBy: null, conversationId: null, agentPath: null, launchId: null, sessionId: null, paneId: null, flowId: null, effectiveRole: {}, output: null, verdict: null, error: null, completedAt: null, ...attempt }] }],
    createdAt: iso(NOW - 3600),
  } as unknown as Pipeline;
}

/* A completed lane whose Build conversation took more work (#1744): the phone
   screens, which summarize lanes outside the board model, read the same
   working conversations the board does, and the chip carries it. */
test("a settled stage whose conversation works again reads so on the board and on the phone summaries", () => {
  const reworking = file(321, { activity: "live", lastTurn: { startedAt: (NOW - 60) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 30) * 1000, mtime: NOW - 30 });
  const lane = buildingLane("p-rework", "t-rework", { conversationId: reworking.conversationId, agentPath: null, startedAt: iso(NOW - 3600) });
  const done = {
    ...lane,
    state: "completed",
    cursor: null,
    runs: [{ stageId: "build", attempts: [{ ...lane.runs[0]!.attempts[0]!, state: "passed", completedAt: iso(NOW - 1800) }] }],
  } as unknown as Pipeline;
  const working = workingStageConversations([done], [reworking, file(322)], NOW);
  expect([...working.keys()].sort()).toEqual([reworking.conversationId!, reworking.path].sort());
  const phone = summarizePipeline(done, new Map(), working);
  expect(phone.chips.find((chip) => chip.stage.id === "build")).toMatchObject({ state: "passed", rework: true });
  expect(phone.chips.find((chip) => chip.stage.id === "review")!.rework).toBe(false);
  const board = model([task("t-rework", "assigned", [])], [reworking], { pipelines: [done] });
  const card = board.columns.assigned.cards.find((entry) => entry.task?.id === "t-rework")!;
  expect(card.pipelines[0]!.chips.find((chip) => chip.stage.id === "build")!.rework).toBe(true);
  /* Idle, it is plain passed. */
  expect(summarizePipeline(done, new Map(), workingStageConversations([done], [file(321)], NOW)).chips[0]!.rework).toBe(false);
});

/* docs/design/model-icon-motion-brief.md, variant B: a stage's model glyph
   moves only while its agent works, at the pace of the tier its conversation
   applied. Each case is the real lane record through the same working reading
   and summary the board and the phone draw from. */
test("a stage's glyph moves only while its agent works, at the pace of the tier its conversation applied", () => {
  const busy = (index: number, extra: Partial<FileEntry> = {}) => file(index, { activity: "live", lastTurn: { startedAt: (NOW - 60) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 30) * 1000, mtime: NOW - 30, ...extra });
  const codex = (serviceTier: string | null): Partial<FileEntry> => ({ engine: "codex", root: "codex-sessions", fmt: "codex", model: "gpt-6.1-sol", serviceTier });
  const lane = (conversation: FileEntry | null, over: Record<string, unknown> = {}, attempt: Record<string, unknown> | null = {}) => {
    const base = buildingLane("p-motion", "t-motion", { conversationId: conversation?.conversationId ?? null, agentPath: conversation?.path ?? null, startedAt: iso(NOW - 600) });
    return { ...base, ...over, runs: attempt ? [{ stageId: "build", attempts: [{ ...base.runs[0]!.attempts[0]!, ...attempt }] }] : [] } as unknown as Pipeline;
  };
  const chipOf = (pipeline: Pipeline, files: readonly FileEntry[]) =>
    summarizePipeline(pipeline, new Map(), workingStageConversations([pipeline], files, NOW)).chips.find((chip) => chip.stage.id === "build")!;
  const motion = (pipeline: Pipeline, files: readonly FileEntry[]) => chipOf(pipeline, files).motion;

  /* Working: at the applied tier's pace. */
  const claude = busy(401);
  expect(motion(lane(claude), [claude])).toBe("ordinary");
  for (const [tier, pace] of [[null, "ordinary"], ["default", "ordinary"], ["priority", "fast"], ["ultrafast", "ultra"], ["flex", "ordinary"]] as const) {
    const working = busy(402, codex(tier));
    expect([tier, motion(lane(working), [working])]).toEqual([tier, pace]);
  }
  const reviewing = busy(403, codex("priority"));
  expect(motion(lane(reviewing, {}, { flowId: null, state: "running" }), [reviewing])).toBe("fast");

  /* Only the applied tier counts: an ultrafast the stage asks for, or a switch to
     it that is still requested or was refused, turns at the file's own pace. */
  const asked = busy(404, codex("default"));
  const switched = (phase: string) => ({ runtimeSwitches: [{ id: `sw-${phase}`, seq: 1, phase, to: { engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "ultrafast" }, from: { engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "default" } }] });
  expect(motion(lane(asked, { stages: [{ id: "build", kind: "run", prompt: "", next: "review", serviceTier: "ultrafast", effectiveRole: { serviceTier: "ultrafast" } }, { id: "review", kind: "run", prompt: "", next: null, effectiveRole: {} }] }, { effectiveRole: { serviceTier: "ultrafast" } }), [asked])).toBe("ordinary");
  expect(motion(lane(asked, {}, switched("requested")), [asked])).toBe("ordinary");
  expect(motion(lane(asked, {}, switched("failed")), [asked])).toBe("ordinary");

  /* Before its agent exists the stage is live and its glyph waits: the lane
     preparing its worktree, the attempt starting, the attempt queued for a CPU slot. */
  const provisioning = lane(null, { state: "provisioning", cursor: { stageId: "build", state: "pending", input: null, activatedBy: null } }, null);
  expect(chipOf(provisioning, []).state).toBe("running");
  expect(motion(provisioning, [])).toBe("waiting");
  expect(motion(lane(null, {}, { state: "spawning" }), [])).toBe("waiting");
  expect(motion(lane(null, { cursor: { stageId: "build", state: "pending", input: null, activatedBy: null } }, { state: "pending" }), [])).toBe("waiting");

  /* A paused lane waits, though its agent still answers. */
  const answering = busy(405, codex("ultrafast"));
  expect(motion(lane(answering, { state: "paused", pausedState: "running" }), [answering])).toBe("waiting");

  /* A live stage whose agent is not working holds still in full colour: its
     turn ended, or it passed and is committing. */
  const idle = file(406, codex("ultrafast"));
  expect(motion(lane(idle), [idle])).toBe("still");
  const committing = busy(407, codex("priority"));
  const settling = lane(committing, { cursor: { stageId: "build", state: "committing", input: null, activatedBy: null } }, { state: "committing", verdict: { status: "pass", findings: [] } });
  expect(chipOf(settling, [committing]).state).toBe("committing");
  expect(motion(settling, [committing])).toBe("still");

  /* Settled stages hold still, unless their conversation works again (rework). */
  const done = (conversation: FileEntry) => lane(conversation, { state: "completed", cursor: null }, { state: "passed", completedAt: iso(NOW - 300) });
  expect(motion(done(file(408)), [file(408)])).toBe("still");
  const reworking = busy(409, codex("priority"));
  expect(chipOf(done(reworking), [reworking])).toMatchObject({ state: "passed", rework: true, motion: "fast" });
  const parked = lane(file(410), { state: "needs_decision", cursor: { stageId: "build", state: "pending", input: null, activatedBy: null } }, { state: "needs_decision", completedAt: iso(NOW - 120) });
  expect(chipOf(parked, [file(410)])).toMatchObject({ state: "needs_decision", motion: "still" });
});

test("cached pipeline summaries follow clock demotion, changed work and lane edits with stable bands", () => {
  const build = createKanbanModel(), project = createTaskWorkflowProjector();
  const agent = file(321, { activity: "live", proc: "running", mtime: NOW, lastTurn: { startedAt: NOW * 1000, endedAt: null } });
  const lane = buildingLane("cached-lane", "t321", { conversationId: agent.conversationId, agentPath: agent.path, startedAt: iso(NOW) });
  const tasks = [task("t321", "assigned")], flows: Flow[] = [], pipelines = [lane];
  const projection = project(tasks, pipelines, flows, [agent]);
  const bands = buildTaskBands(layout([]), { tasks, projection, untitled: "Untitled", deferDoneVisibility: true });
  const base: KanbanModelInput = { tasks, pipelines, flows, projection, bands, files: [agent], now: NOW };
  const first = build(base);
  expect(build({ ...base, now: NOW + 30 }).columns.assigned.cards[0]).toBe(first.columns.assigned.cards[0]);
  for (const now of [NOW, NOW + 30, NOW + 299, NOW + 300, NOW + 301, NOW + 3600, NOW]) {
    expect(build({ ...base, now })).toEqual(buildKanbanModel({ ...base, now }));
  }
  for (const row of [{ ...agent, size: 200 }, { ...agent, lastAgentWorkAt: NOW * 1000 },
    { ...agent, activity: "idle" as const, lastTurn: { ...agent.lastTurn!, endedAt: NOW * 1000 } }]) {
    const next = { ...base, files: [row], projection: project(tasks, pipelines, flows, [row]) };
    expect(build(next)).toEqual(buildKanbanModel(next));
  }
  for (const state of ["paused", "completed"] as const) {
    const next = { ...base, pipelines: [{ ...lane, state }] };
    expect(build(next)).toEqual(buildKanbanModel(next));
  }
});

/* The operator's report of 2026-09-24, as the live board had it: in Assigned,
   the card whose build stage was running sat last. The stage's conversation
   was live on its host's own turn evidence, and its row had neither a turn
   boundary nor an agent-work stamp yet, so the card counted no agent work at
   all and fell below a card whose agents had been quiet for minutes. The
   field values are the board's; the ids and titles are invented. */
/* A lane paused a day ago whose running Codex attempt lost its host at the
   pause: the transcript still ends on an open turn. The card must not say
   «Working · 1» for it; only a host proven running is work in a paused lane. */
test("a paused lane's stage conversation counts as working only while its host is proven running", () => {
  const openTurn = { activity: "live" as const, lastTurn: { startedAt: (NOW - 90_000) * 1000, endedAt: null }, engine: "codex" as const };
  const cardOf = (state: string, extra: Partial<FileEntry>) => {
    const stageFile = file(611, { ...openTurn, ...extra });
    const lane = { ...buildingLane("p-paused", "t-paused", { conversationId: stageFile.conversationId, agentPath: stageFile.path, startedAt: iso(NOW - 90_000) }),
      state, ...(state === "paused" ? { pausedAt: iso(NOW - 72_000) } : {}) } as unknown as Pipeline;
    const board = model([task("t-paused", "assigned")], [stageFile], { pipelines: [lane] });
    const card = board.columns.assigned.cards.find((entry) => entry.task?.id === "t-paused")!;
    return { card, board, glyph: card.pipelines[0]!.chips.find((chip) => chip.stage.id === "build")!.motion };
  };

  /* Host gone (no process), and a host the pause killed: neither is work. */
  for (const proc of [null, "killed"] as const) {
    const { card, board, glyph } = cardOf("paused", { proc, pid: null });
    expect(card.working).toBe(0);
    expect(card.members.every((member) => !member.working)).toBe(true);
    expect(card.motion).toMatchObject({ key: "waiting", reason: "paused" });
    expect(board.columns.assigned.working).toBe(0);
    expect(["still", "waiting"]).toContain(glyph);
  }

  /* A paused lane whose agent really still runs keeps saying so. */
  const alive = cardOf("paused", { proc: "running", pid: 4_611 });
  expect(alive.card.working).toBe(1);
  expect(alive.card.motion.key).toBe("working");

  /* The rule is the paused lane's: a running lane reads the transcript as before. */
  const running = cardOf("running", { proc: null, pid: null });
  expect(running.card.working).toBe(1);
  expect(running.card.motion.key).toBe("working");
});

test("a card whose stage agent is working comes first even while its row carries no agent-work stamp", () => {
  const building = file(301, {
    activity: "live", activityReason: "turn_evidence_working", proc: "running", pid: 4_301, mtime: NOW - 114,
    authoritativeTurn: { state: "unknown", source: "empty", terminalAt: null },
  });
  const maintaining = file(302, {
    activity: "live", activityReason: "turn_evidence_working", proc: "running", pid: 4_302, mtime: NOW - 117,
    authoritativeTurn: { state: "busy", source: "lifecycle", terminalAt: null }, lastAgentWorkAt: (NOW - 119) * 1000,
  });
  const reviewed = file(303, {
    activity: "recent", mtime: NOW - 400, lastAgentWorkAt: (NOW - 408) * 1000,
    lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 408) * 1000 },
  });
  const tasks = [
    task("icons", "assigned", [], { updatedAt: iso(NOW - 122) }),
    task("maintenance", "assigned", [maintaining.path], { updatedAt: iso(NOW - 446) }),
    task("viewer", "assigned", [reviewed.path], { updatedAt: iso(NOW - 1765) }),
  ];
  const lane = buildingLane("pipeline-icons", "icons", { conversationId: building.conversationId, agentPath: building.path, startedAt: iso(NOW - 1800) });
  const cards = model(tasks, [building, maintaining, reviewed], { pipelines: [lane] }).columns.assigned.cards;
  expect(cards.map((card) => card.task!.id)).toEqual(["icons", "maintenance", "viewer"]);

  /* The card knows its agent is working and has no transcript stamp: the
     start of the running attempt is what places it among the working cards,
     and the lane's own movement is its last work. */
  const icons = cards[0]!;
  expect(icons.working).toBe(1);
  expect(icons.lastAgentWorkAtMs).toBe((NOW - 1800) * 1000);
  expect(icons.workingSinceMs).toBe((NOW - 1800) * 1000);
});

test("working cards come first, then the newest agent work, then the newest task edit", () => {
  /* In a long tool call: its last record is older than the finished card's. */
  const working = file(311, { activity: "live", lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 240) * 1000, mtime: NOW - 240 });
  const finished = file(312, { activity: "recent", lastTurn: { startedAt: (NOW - 400) * 1000, endedAt: (NOW - 60) * 1000 }, lastAgentWorkAt: (NOW - 60) * 1000, mtime: NOW - 60 });
  const earlier = file(313, { lastAgentWorkAt: (NOW - 7200) * 1000, mtime: NOW - 7200 });
  const tasks = [
    /* Edited a moment ago, and nothing has worked on it. */
    task("idle-b", "assigned", [], { updatedAt: iso(NOW - 10) }),
    task("idle-a", "assigned", [], { updatedAt: iso(NOW - 3000) }),
    task("earlier", "assigned", [earlier.path], { updatedAt: iso(NOW - 20) }),
    task("finished", "assigned", [finished.path], { updatedAt: iso(NOW - 9000) }),
    task("working", "assigned", [working.path], { updatedAt: iso(NOW - 9500) }),
  ];
  const order = model(tasks, [working, finished, earlier]).columns.assigned.cards.map((card) => card.task!.id);
  expect(order).toEqual(["working", "finished", "earlier", "idle-b", "idle-a"]);
  /* The order does not depend on the order the tasks were read in. */
  expect(model([...tasks].reverse(), [earlier, finished, working]).columns.assigned.cards.map((card) => card.task!.id)).toEqual(order);
});

test("streaming work keeps the working cards in place; a new turn moves its card up and a finished one steps down", () => {
  const since = (startedAgo: number) => ({ startedAt: (NOW - startedAgo) * 1000, endedAt: null });
  const first = file(321, { activity: "live", lastTurn: since(300), lastAgentWorkAt: (NOW - 50) * 1000 });
  const second = file(322, { activity: "live", lastTurn: since(100), lastAgentWorkAt: (NOW - 40) * 1000 });
  const idle = file(323, { lastAgentWorkAt: (NOW - 30) * 1000 });
  const tasks = [task("first", "assigned", [first.path]), task("second", "assigned", [second.path]), task("idle", "assigned", [idle.path])];
  const order = (files: FileEntry[]) => model(tasks, files).columns.assigned.cards.map((card) => card.task!.id);

  /* The turn that started last is on top, whatever the latest record says. */
  expect(order([first, second, idle])).toEqual(["second", "first", "idle"]);
  /* Both agents keep writing; the older turn writes last. Nobody moves. */
  const streamed = { ...first, lastAgentWorkAt: (NOW - 1) * 1000, mtime: NOW - 1 };
  expect(order([streamed, { ...second, lastAgentWorkAt: (NOW - 3) * 1000, mtime: NOW - 3 }, idle])).toEqual(["second", "first", "idle"]);
  /* The first agent's turn ends and a new one starts: it is the newest work now. */
  expect(order([{ ...streamed, lastTurn: since(2) }, second, idle])).toEqual(["first", "second", "idle"]);
  /* The second agent's turn ends: its card leaves the working cards and heads the rest. */
  const ended = { ...second, activity: "recent" as const, lastTurn: { startedAt: (NOW - 100) * 1000, endedAt: (NOW - 20) * 1000 }, lastAgentWorkAt: (NOW - 20) * 1000 };
  expect(order([first, ended, idle])).toEqual(["first", "second", "idle"]);
});

test("a stage in flight puts its card among the working ones, and a paused lane's does not", () => {
  const quiet = file(331, { lastAgentWorkAt: (NOW - 30) * 1000 });
  const tasks = [task("quiet", "assigned", [quiet.path]), task("staged", "assigned")];
  const lane = buildingLane("pipeline-staged", "staged", { startedAt: iso(NOW - 600) });
  const order = (pipelines: Pipeline[]) => model(tasks, [quiet], { pipelines }).columns.assigned.cards.map((card) => card.task!.id);
  expect(order([lane])).toEqual(["staged", "quiet"]);
  const paused = { ...lane, state: "paused", pausedState: "running" } as Pipeline;
  // A paused lane is not in flight: the card worked 30 s ago stands above it.
  expect(order([paused])).toEqual(["quiet", "staged"]);
  const held = model(tasks, [quiet], { pipelines: [paused] }).columns.assigned.cards.find((card) => card.task!.id === "staged")!;
  expect(held.motion.key).toBe("waiting");
  expect(cardHasLiveWork(held)).toBe(false);
});

/* The builder finished: the lane commits and publishes its result, or queues
   for a CPU slot. No agent works, and the card never says it stopped. */
test("a lane that publishes or queues waits by name, and a building one works", () => {
  const building = buildingLane("pipeline-export", "export", { startedAt: iso(NOW - 600) });
  const doneAt = iso(NOW - 240);
  const settled = (state: "committing" | "passed", extra: Partial<Pipeline> = {}) => ({ ...building,
    cursor: { stageId: "build", state: "committing", input: null, activatedBy: null },
    runs: [{ stageId: "build", attempts: [{ ...building.runs[0]!.attempts[0]!, state, completedAt: state === "passed" ? doneAt : null }] }], ...extra }) as Pipeline;
  const queued = settled("passed", { stateDetail: "Waiting for the CPU queue · 2nd · waited 7 min · high priority" });
  const stepped = [{ id: "ship", text: "Ship the export", state: "open" as const, ref: "pipeline-export" }];
  for (const steps of [undefined, stepped]) {
    const cardOf = (pipeline: Pipeline) => model([task("export", "assigned", [], steps ? { steps } : {})], [], { pipelines: [pipeline] }).columns.assigned.cards[0]!;
    expect(cardOf(building).motion).toMatchObject({ key: "working", reason: null });
    expect(cardOf(settled("committing")).motion).toMatchObject({ key: "waiting", reason: "publishing", since: null });
    const publishing = cardOf(settled("passed"));
    expect(publishing.motion).toMatchObject({ key: "waiting", reason: "publishing", since: doneAt });
    expect(taskReasonFiltersOfCard(publishing)).toEqual(["waiting"]);
    const waiting = cardOf(queued);
    expect(waiting.motion).toMatchObject({ key: "waiting", reason: "cpu-queue" });
    expect(taskReasonFiltersOfCard(waiting)).toContain("queued");
    /* The Overview keeps both: the lane is under way. */
    for (const card of [publishing, waiting]) expect(cardHasLiveWork(card)).toBe(true);
    expect(cardOf({ ...queued, state: "paused", pausedState: "running", pausedAt: iso(NOW - 60) } as Pipeline).motion).toMatchObject({ key: "waiting", reason: "paused" });
  }
  /* Another lane's agent still at work is the card's news. */
  const other = buildingLane("pipeline-other", "export", { startedAt: iso(NOW - 60) });
  expect(model([task("export", "assigned")], [], { pipelines: [settled("passed"), other] }).columns.assigned.cards[0]!.motion.key).toBe("working");
});

/* Recent first (docs/design/kanban-recent-first.md): a column sorts by work in
   flight, then by the newest agent work, lane movement included. */
function parkedLane(id: string, taskId: string, attempt: Record<string, unknown>, extra: Partial<Pipeline> = {}): Pipeline {
  return linkedPipeline(id, [{ state: "passed", ...attempt }], { taskIds: [taskId], state: "paused", pausedState: "running", ...extra } as Partial<Pipeline>);
}

function decisionLane(id: string, taskId: string, secondsAgo: number): Pipeline {
  return linkedPipeline(id, [{ state: "failed", startedAt: iso(NOW - secondsAgo - 600), completedAt: iso(NOW - secondsAgo) }], {
    taskIds: [taskId],
    state: "needs_decision",
    cursor: { stageId: "build", state: "needs_decision", input: null, activatedBy: null },
  } as unknown as Partial<Pipeline>);
}

const DAY = 24 * 60 * 60;

test("a recently worked waiting card sorts above a stale one in the same column, with no transcript loaded for it", () => {
  const stale = file(501, { lastAgentWorkAt: (NOW - 3 * DAY) * 1000, mtime: NOW - 3 * DAY });
  const tasks = [task("stale", "assigned", [], { updatedAt: iso(NOW - 10) }), task("fresh", "assigned", [], { updatedAt: iso(NOW - 4 * DAY) })];
  const pipelines = [
    parkedLane("lane-stale", "stale", { conversationId: stale.conversationId, agentPath: stale.path, startedAt: iso(NOW - 3 * DAY - 600), completedAt: iso(NOW - 3 * DAY) }),
    /* Its transcript is outside the board's file window: only the lane's own stamps date it. */
    parkedLane("lane-fresh", "fresh", { conversationId: "conversation_not_loaded", startedAt: iso(NOW - 900), completedAt: iso(NOW - 300) }),
  ];
  const cards = model(tasks, [stale], { pipelines }).columns.assigned.cards;
  expect(cards.map((card) => card.task!.id)).toEqual(["fresh", "stale"]);
  expect(cards[0]!.motion.key).toBe(cards[1]!.motion.key);
  expect(cards[0]!.lastAgentWorkAtMs).toBe((NOW - 300) * 1000);
});

test("the Stopped divider and the header count the same cards: stopped work nobody touched for three days", () => {
  const quiet = file(521, { activity: "idle", lastAgentWorkAt: (NOW - 5 * DAY) * 1000, mtime: NOW - 5 * DAY });
  const lately = file(522, { activity: "idle", lastAgentWorkAt: (NOW - 120) * 1000, mtime: NOW - 120 });
  const tasks = [task("quiet", "assigned", [quiet.path]), task("lately", "assigned", [lately.path]), task("never", "assigned")];
  const column = model(tasks, [quiet, lately]).columns.assigned;
  expect(column.cards.map((card) => card.motion.key)).toEqual(["stopped", "stopped", "stopped"]);
  expect(column.cards.map((card) => card.task!.id)).toEqual(["lately", "quiet", "never"]);
  /* «lately» stopped two minutes ago: it keeps its place among the worked cards. */
  expect(column.parked).toEqual(column.cards.filter((card) => card.task!.id !== "lately").map((card) => card.id));
  expect(column.stopped).toBe(2);
  expect(model(tasks, [quiet, lately]).columns.inbox.stopped).toBe(0);
});

test("a card worked two minutes ago stands above a card whose lane parked two days ago, in Assigned and in Done", () => {
  const worked = file(511, { lastAgentWorkAt: (NOW - 120) * 1000, mtime: NOW - 120 });
  for (const status of ["assigned", "done"] as const) {
    const tasks = [task("parked", status, [], { updatedAt: iso(NOW - 10) }), task("worked", status, [worked.path], { updatedAt: iso(NOW - 5 * DAY) })];
    const board = model(tasks, [worked], { pipelines: [decisionLane("lane-parked", "parked", 2 * DAY)] });
    const cards = board.columns[status].cards;
    expect(cards.map((card) => card.task!.id)).toEqual(["worked", "parked"]);
    /* A parked lane is its seat's: the card does not wait on the operator. */
    expect(cards[1]!.motion.key).not.toBe("needs-you");
  }
});

test("the Inbox lifts a card whose lane moved yesterday above a high-priority untouched one, and not one that moved four days ago", () => {
  const tasks = [
    task("high-untouched", "inbox", [], { priority: "high", updatedAt: iso(NOW - 10) }),
    task("normal-untouched", "inbox", [], { updatedAt: iso(NOW - 20) }),
    task("low-untouched", "inbox", [], { priority: "low", updatedAt: iso(NOW - 30) }),
    task("moved-yesterday", "inbox", [], { updatedAt: iso(NOW - 9 * DAY) }),
    task("moved-long-ago", "inbox", [], { priority: "low", updatedAt: iso(NOW - 9 * DAY) }),
  ];
  const pipelines = [
    parkedLane("lane-yesterday", "moved-yesterday", { startedAt: iso(NOW - DAY - 600), completedAt: iso(NOW - DAY) }),
    parkedLane("lane-long-ago", "moved-long-ago", { startedAt: iso(NOW - 4 * DAY - 600), completedAt: iso(NOW - 4 * DAY) }),
  ];
  const order = model(tasks, [], { pipelines }).columns.inbox.cards.map((card) => card.task!.id);
  /* The four-day lane lifts nothing; it only dates its card inside its own level. */
  expect(order).toEqual(["moved-yesterday", "high-untouched", "normal-untouched", "moved-long-ago", "low-untouched"]);
});

test("a hidden-flag task whose lane moved within three days is a card; an explicit choice, an old lane or a hidden group keep it hidden", () => {
  const recent = { startedAt: iso(NOW - 2 * DAY - 600), completedAt: iso(NOW - 2 * DAY) };
  const old = { startedAt: iso(NOW - 4 * DAY - 600), completedAt: iso(NOW - 4 * DAY) };
  const hidden = (id: string, extra: Partial<BoardTask> = {}) => task(id, "inbox", [], { board: "hidden", ...extra });
  const tasks = [
    hidden("recent"),
    hidden("chosen", { boardChoice: true }),
    hidden("old"),
    hidden("grouped", { groupHidden: { at: iso(NOW - 10), by: "operator", admitted: [] } }),
    hidden("never-worked"),
    hidden("active-and-old"),
  ];
  const pipelines = [
    parkedLane("lane-recent", "recent", recent),
    parkedLane("lane-chosen", "chosen", recent),
    parkedLane("lane-old", "old", old, { state: "completed", pausedState: undefined } as Partial<Pipeline>),
    parkedLane("lane-grouped", "grouped", recent),
    parkedLane("lane-active", "active-and-old", old, { state: "running", pausedState: undefined } as Partial<Pipeline>),
  ];
  const board = model(tasks, [], { pipelines });
  expect(board.columns.inbox.cards.map((card) => card.task!.id).sort()).toEqual(["active-and-old", "recent"]);
  expect(board.offBoard.map((entry) => entry.id).sort()).toEqual(["chosen", "never-worked", "old"]);
  expect(board.hiddenGroups.map((card) => card.task!.id)).toEqual(["grouped"]);
});

test("a card's foot age follows what orders the column: the lane's last move, else the edit", () => {
  const tasks = [task("laned", "assigned", [], { updatedAt: iso(NOW - 5 * DAY) }), task("edited", "assigned", [], { updatedAt: iso(NOW - 60) })];
  const board = model(tasks, [], { pipelines: [parkedLane("lane-laned", "laned", { startedAt: iso(NOW - 900), completedAt: iso(NOW - 300) })] });
  const byId = new Map(board.columns.assigned.cards.map((card) => [card.task!.id, card] as const));
  expect(byId.get("laned")!.lastAgentWorkAtMs).toBe((NOW - 300) * 1000);
  expect(byId.get("edited")!.lastAgentWorkAtMs).toBe(0);
  expect(board.columns.assigned.cards.map((card) => card.task!.id)).toEqual(["laned", "edited"]);
});

test("a card's agent work counts every attempt of its lanes, including a stage conversation the board draws nowhere", () => {
  const stage = file(341, { lastAgentWorkAt: (NOW - 30) * 1000 });
  const member = file(342, { lastAgentWorkAt: (NOW - 600) * 1000 });
  const tasks = [task("member", "assigned", [member.path]), task("laned", "assigned")];
  const finished = { ...buildingLane("pipeline-laned", "laned", { conversationId: stage.conversationId, agentPath: stage.path, startedAt: iso(NOW - 900) }), state: "completed", cursor: null } as unknown as Pipeline;
  finished.runs[0]!.attempts[0]!.state = "passed";
  const projection = projectTaskWorkflows([...tasks], [finished], [], [stage, member]);
  /* Only the member's conversation is laid out; the stage's is not on the board. */
  const bands = buildTaskBands(layout([member]), { tasks, projection, untitled: "Untitled task" });
  const built = buildKanbanModel({ bands, tasks, pipelines: [finished], projection, files: [stage, member], now: NOW });
  const laned = built.columns.assigned.cards.find((card) => card.task!.id === "laned")!;
  expect(built.columns.assigned.cards.map((card) => card.task!.id)).toEqual(["laned", "member"]);
  expect(laned.lastAgentWorkAtMs).toBe((NOW - 30) * 1000);
  expect(laned.workingSinceMs).toBeNull();
});

test("search narrows what is shown and never what is counted", () => {
  const tasks = [task("alpha", "inbox"), task("beta", "inbox"), task("gamma", "done")];
  const result = model(tasks, [], { query: "BETA" });
  expect(result.columns.inbox.cards).toHaveLength(2);
  expect(result.columns.inbox.shown.map((card) => card.task!.id)).toEqual(["beta"]);
  expect(result.columns.done.shown).toHaveLength(0);
  expect(result.totals.onBoard).toBe(3);
});

test("an optimistic status puts the card in its new column before the server answers", () => {
  const tasks = [task("a", "inbox"), task("b", "inbox")];
  const result = model(tasks, [], { overrides: new Map([["a", "done"]]) });
  expect(result.columns.inbox.cards.map((card) => card.task!.id)).toEqual(["b"]);
  expect(result.columns.done.cards.map((card) => card.task!.id)).toEqual(["a"]);
  expect(result.columns.done.cards[0]!.status).toBe("done");
});

test("the title is the first line of the text and the description the rest", () => {
  const result = model([task("a", "inbox", [], { text: "Restore search results\nAfter the index rebuild the results page is empty.\nSecond line." })], []);
  const card = result.columns.inbox.cards[0]!;
  expect(card.title).toBe("Restore search results");
  expect(card.description).toBe("After the index rebuild the results page is empty.\nSecond line.");
});

test("a placeholder no agent will name borrows its conversation's cleaned title instead of staying untitled", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const pending = (id: string, paths: string[], extra: Partial<BoardTask> = {}) =>
    task(id, "assigned", paths, { text: "Untitled task", origin: { kind: "conversation", key: `origin-${id}`, refinement: "pending" }, ...extra });
  const ended = file(1, { title: "**Fix** the `upload` retries after a timeout", activity: "idle", mtime: NOW - 3 * 3600 });
  const running = file(2, { title: "Rebuild the search index", activity: "live", proc: "running", mtime: NOW - 5 });
  const fresh = file(3, { title: "Draft the release notes", activity: "live", proc: "running", mtime: NOW - 5 });
  const settled = file(4, { title: "Answer the API question", activity: "idle", mtime: NOW - 30 });
  const tasks = [
    /* Its conversation ended hours ago: the card reads its conversation's title. */
    pending("ended", [ended.path]),
    /* Still working, but past the bounded wait: the same. */
    pending("slow", [running.path]),
    /* Young and working: the agent may still name it. */
    pending("young", [fresh.path], { createdAt: iso(NOW - 60) }),
    /* Young, but its conversation already stopped: nothing will name it. */
    pending("stopped", [settled.path], { createdAt: iso(NOW - 60) }),
    /* Young and working, but admitted with its first prompt: that prompt names the card at once. */
    pending("prompted", [fresh.path], { createdAt: iso(NOW - 60), text: "Add a retry budget to the uploader", origin: { kind: "launch", key: "launch-p", refinement: "pending" } }),
    /* A launch that never produced a transcript: its own admission title. */
    pending("launch", [], { text: "Exercise legacy spawn fixture", origin: { kind: "launch", key: "launch-x", refinement: "pending" } }),
  ];
  const result = model(tasks, [ended, running, fresh, settled]);
  const byId = new Map(KANBAN_STATUSES.flatMap((status) => result.columns[status].cards).map((card) => [card.task!.id, card] as const));
  const shown = (id: string) => ({ title: byId.get(id)!.titlePending ? null : byId.get(id)!.title, pending: byId.get(id)!.titlePending });
  expect(shown("ended")).toEqual({ title: "Fix the upload retries after a timeout", pending: false });
  expect(shown("slow")).toEqual({ title: "Rebuild the search index", pending: false });
  expect(shown("young")).toEqual({ title: null, pending: true });
  expect(shown("prompted")).toEqual({ title: "Add a retry budget to the uploader", pending: false });
  expect(shown("stopped")).toEqual({ title: "Answer the API question", pending: false });
  expect(shown("launch")).toEqual({ title: "Exercise legacy spawn fixture", pending: false });
  /* A task somebody named keeps its own title, whatever its conversation says. */
  const named = model([task("named", "assigned", [ended.path], { text: "Upload retries", origin: { kind: "conversation", key: "k", refinement: "titled" } })], [ended]);
  expect(named.columns.assigned.cards[0]!.title).toBe("Upload retries");
});

test("the conversation count holds only what opens: a transcript elsewhere opens by its path, a launch that never started is listed apart", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  /* A row from before launches reserved a conversation: a launch id and nothing else. */
  const legacy = (id: string, at: number) => ({ launchId: `launch-${id}`, path: null, panePid: null, state: "linked", error: null, at: iso(at), engine: "codex" });
  const ghost = task("ghost", "assigned", [], { text: "Exercise legacy spawn fixture", origin: { kind: "launch", key: "launch-ghost", refinement: "pending" }, assignments: [legacy("ghost", NOW - 3600)] as BoardTask["assignments"] });
  const starting = task("starting", "assigned", [], { assignments: [legacy("starting", NOW - 30)] as BoardTask["assignments"] });
  const dismissed = task("dismissed", "assigned", [], { assignments: [{ ...legacy("dismissed", NOW - 3600), conversationId: "conversation_dismissed", state: "failed", error: "launch did not start (dismissed)" }] as BoardTask["assignments"] });
  const elsewhere = task("elsewhere", "assigned", ["/elsewhere/conversation-9.jsonl"]);
  /* A launch that minted its conversation started, whether or not this board loaded it. */
  const minted = task("minted", "assigned", [], { assignments: [{ ...legacy("minted", NOW - 3600), conversationId: "conversation_minted" }] as BoardTask["assignments"] });
  const result = model([ghost, starting, dismissed, elsewhere, minted], []);
  const byId = new Map(KANBAN_STATUSES.flatMap((status) => result.columns[status].cards).map((card) => [card.task!.id, card] as const));
  /* The ghost: no conversation counted, one launch that did not start. */
  expect(byId.get("ghost")!.conversations).toBe(0);
  expect(byId.get("ghost")!.unstarted.map((row) => ({ launchId: row.launchId, conversationId: row.conversationId, failed: row.failed, dismissable: row.dismissable }))).toEqual([
    { launchId: "launch-ghost", conversationId: null, failed: null, dismissable: true },
  ]);
  /* A launch still inside its start grace is neither. */
  expect(byId.get("starting")!.conversations).toBe(0);
  expect(byId.get("starting")!.unstarted).toEqual([]);
  /* A dismissed launch is gone from the card, and is no conversation either. */
  expect(byId.get("dismissed")!.unstarted).toEqual([]);
  expect(byId.get("dismissed")!.conversations).toBe(0);
  /* A transcript the board did not load counts, and names the path it opens. */
  expect(byId.get("elsewhere")!.conversations).toBe(1);
  expect(byId.get("elsewhere")!.notLoadedRefs).toEqual([{ key: "conversation_elided_elsewhere_0", path: "/elsewhere/conversation-9.jsonl", conversationId: "conversation_elided_elsewhere_0" }]);
  /* A minted conversation with no path counts as not loaded and opens by its id. */
  expect(byId.get("minted")!.unstarted).toEqual([]);
  expect({ conversations: byId.get("minted")!.conversations, notLoaded: byId.get("minted")!.notLoaded }).toEqual({ conversations: 1, notLoaded: 1 });
  expect(byId.get("minted")!.notLoadedRefs).toEqual([{ key: "conversation_minted", path: null, conversationId: "conversation_minted" }]);
});

/* The two cards of the report: a task that ran lane after lane for days, its
   assignments one per stage attempt, review round and handshake retry, each
   holding the conversation it minted and no path, none of them loaded on the
   board. Some of those lanes are the task's own (one closed, one completed);
   the older ones are gone from the store. */
function laneTask(id: string, days: number, lanes: ReadonlyArray<{ pipeline: string; stages: readonly string[] }>, flows: number, extra: Array<Record<string, unknown>> = []) {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const assignments: Array<Record<string, unknown>> = [];
  let n = 0;
  const add = (clientAttemptId: string) => {
    n += 1;
    assignments.push({ launchId: `launch-${id}-${n}`, clientAttemptId, path: null, conversationId: `conversation_${id}_${n}`, panePid: null, state: "linked", error: null, at: iso(NOW - days * 86_400 + n * 600), engine: n % 2 ? "claude" : "codex" });
  };
  for (const lane of lanes) {
    lane.stages.forEach((stage, index) => {
      add(`pipeline_${lane.pipeline}_${stage}_${index + 1}`);
      if (stage === "review" && index === 1) for (let retry = 1; retry <= 3; retry += 1) add(`handshake_retry_${retry}_pipeline_${lane.pipeline}_${stage}_${index + 1}`);
    });
  }
  for (let round = 1; round <= flows; round += 1) add(`flow_${id}${round}_round${round}`);
  assignments.push(...extra);
  return task(id, "inbox", [], { assignments: assignments as unknown as BoardTask["assignments"] });
}

function ownLane(id: string, taskId: string, state: string, stages: ReadonlyArray<{ stage: string; n: number; conversationId: string }>): Pipeline {
  return {
    id,
    task: `Lane ${id}`,
    project: "fixture",
    state,
    cursor: null,
    stages: [...new Set(stages.map((entry) => entry.stage))].map((stage) => ({ id: stage, kind: "run", prompt: "", next: null, effectiveRole: {} })),
    runs: [...new Set(stages.map((entry) => entry.stage))].map((stage) => ({
      stageId: stage,
      attempts: stages.filter((entry) => entry.stage === stage).map((entry) => ({ n: entry.n, state: "passed", activatedBy: null, agentPath: null, conversationId: entry.conversationId, launchId: null, sessionId: null, paneId: null, flowId: null, effectiveRole: {}, output: null, verdict: null, error: null, startedAt: "2026-09-14T10:00:00.000Z", completedAt: "2026-09-14T10:30:00.000Z" })),
    })),
    taskIds: [taskId],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
}

test("the report's two cards: days of stage attempts that started list no launch and count as not loaded", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const sqlite = laneTask("sqlite", 5, [
    { pipeline: "lane01", stages: ["design", "build", "review", "build", "review"] },
    { pipeline: "lane02", stages: ["build", "review", "build", "review"] },
    { pipeline: "lane03", stages: ["fix", "review", "fix", "review", "fix", "review"] },
    { pipeline: "own01", stages: ["build"] },
    { pipeline: "own02", stages: ["build"] },
  ], 5);
  const flows = laneTask("flows", 4, [
    { pipeline: "lane11", stages: ["design"] },
    { pipeline: "lane12", stages: ["build", "review", "build", "review", "build"] },
    { pipeline: "lane13", stages: ["build", "review", "build", "build"] },
    { pipeline: "own11", stages: ["build"] },
  ], 3);
  const assignment = (card: BoardTask, clientAttemptId: string) => (card.assignments as Array<{ clientAttemptId?: string; conversationId?: string }>).find((row) => row.clientAttemptId === clientAttemptId)!.conversationId!;
  /* The task's own lanes, loaded on the board: one closed, one completed. A
     helper its stage agent brought in holds a client id of its own. */
  const helper = { launchId: "launch-sqlite-helper", clientAttemptId: "mcp_spawn_helper", path: null, conversationId: "conversation_sqlite_helper", panePid: null, state: "linked", error: null, at: iso(NOW - 3 * 86_400), engine: "codex" };
  sqlite.assignments.push(helper as unknown as BoardTask["assignments"][number]);
  const pipelines = [
    ownLane("own01", "sqlite", "closed", [{ stage: "build", n: 1, conversationId: assignment(sqlite, "pipeline_own01_build_1") }, { stage: "helper", n: 1, conversationId: "conversation_sqlite_helper" }]),
    ownLane("own02", "sqlite", "completed", [{ stage: "build", n: 1, conversationId: assignment(sqlite, "pipeline_own02_build_1") }]),
    ownLane("own11", "flows", "closed", [{ stage: "build", n: 1, conversationId: assignment(flows, "pipeline_own11_build_1") }]),
  ];
  const result = model([sqlite, flows], [], { pipelines });
  const byId = new Map(KANBAN_STATUSES.flatMap((status) => result.columns[status].cards).map((card) => [card.task!.id, card] as const));
  for (const [id, stored] of [["sqlite", sqlite], ["flows", flows]] as const) {
    const card = byId.get(id)!;
    expect(stored.assignments.length).toBeGreaterThanOrEqual(20);
    /* Not one of them is a launch that did not start. */
    expect(card.unstarted).toEqual([]);
    /* Each started: it counts, as a conversation this board did not load. */
    expect(card.notLoaded).toBe(stored.assignments.length);
    expect(card.conversations).toBe(stored.assignments.length);
    /* Their home is their pipeline's chips and Past attempts: the card lists none of them. */
    expect(card.notLoadedRefs).toEqual([]);
  }
});

test("a conversation of the task the board folds away stays on its card as folded, once, with its own state", () => {
  const working = file(1, { activity: "live", proc: "running", lastTurn: { startedAt: (NOW - 60) * 1000, endedAt: null } } as Partial<FileEntry>);
  const stopped = file(2, { proc: "killed", lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null } } as Partial<FileEntry>);
  const over = file(3, { proc: "killed", lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 } } as Partial<FileEntry>);
  const owner = task("t1", "assigned", [working.path, stopped.path, over.path]);
  const files = [working, stopped, over];
  const projection = projectTaskWorkflows([owner], [], [], files);
  /* The board draws a tile for the first alone. */
  const bands = buildTaskBands(layout([working]), { tasks: [owner], projection, untitled: "Untitled task", deferDoneVisibility: true });
  const card = buildKanbanModel({ bands, tasks: [owner], pipelines: [], projection, files, now: NOW }).columns.assigned.cards[0]!;
  expect(card.members.map((member) => member.file.path)).toEqual([working.path]);
  expect(card.folded.map((member) => [member.file.path, member.state])).toEqual([[stopped.path, "killed"], [over.path, "done"]]);
  expect({ conversations: card.conversations, notLoaded: card.notLoaded, working: card.working }).toEqual({ conversations: 3, notLoaded: 0, working: 1 });
  /* Opened, it is still this card's. */
  expect(conversationOwners([card], files).get(stopped.conversationId!)).toEqual({ cardId: card.id, file: stopped, stage: null });
});

test("of the same card, a launch of the task's own still shows: a minted one opens by its id, a never-minted one past the grace did not start", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const direct = { launchId: "launch-direct", clientAttemptId: "mcp_spawn_direct", path: null, conversationId: "conversation_direct", panePid: null, state: "linked", error: null, at: iso(NOW - 2 * 86_400), engine: "codex" };
  const legacy = { launchId: "launch-legacy", path: null, panePid: null, state: "linked", error: null, at: iso(NOW - 2 * 86_400), engine: "codex" };
  /* A stage attempt that never minted a conversation is its pipeline's, not the card's. */
  const stageLegacy = { launchId: "launch-stage-legacy", clientAttemptId: "pipeline_gone_build_9", path: null, panePid: null, state: "linked", error: null, at: iso(NOW - 2 * 86_400), engine: "claude" };
  const card = laneTask("mixed", 3, [{ pipeline: "lane21", stages: ["build", "review", "build", "review"] }], 2, [direct, legacy, stageLegacy]);
  const result = model([card], []);
  const built = result.columns.inbox.cards[0]!;
  expect(built.unstarted.map((row) => ({ key: row.key, launchId: row.launchId, failed: row.failed }))).toEqual([{ key: "launch-legacy", launchId: "launch-legacy", failed: null }]);
  expect(built.notLoadedRefs).toEqual([{ key: "conversation_direct", path: null, conversationId: "conversation_direct" }]);
  /* Four stage attempts, three handshake retries, two review rounds and the direct launch. */
  expect(built.notLoaded).toBe(10);
});

test("a stage attempt whose launch failed is its stage's, never a failed launch of the card", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const placeholder = file(3, {
    path: "spawn:launch-stage-failed",
    conversationId: "conversation_stage_failed",
    mtime: NOW - 120,
    spawn: { launchId: "launch-stage-failed", clientAttemptId: "pipeline_gone_build_2", accountId: null, conversationId: "conversation_stage_failed", state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached" },
  } as Partial<FileEntry>);
  const stage = task("stage", "assigned", [], { assignments: [{ launchId: "launch-stage-failed", clientAttemptId: "pipeline_gone_build_2", conversationId: "conversation_stage_failed", path: "spawn:launch-stage-failed", panePid: null, state: "spawning", error: null, at: iso(NOW - 120), engine: "claude" }] as BoardTask["assignments"] });
  const result = model([stage], [placeholder]);
  const card = KANBAN_STATUSES.flatMap((status) => result.columns[status].cards).find((entry) => entry.task?.id === "stage")!;
  expect(card.unstarted).toEqual([]);
  expect(card.conversations).toBe(0);
});

test("a failed launch is listed at once with its error, opens its launch view, and is never a conversation", () => {
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const placeholder = (id: string) => ({
    path: `spawn:launch-${id}`,
    conversationId: `conversation_${id}`,
    title: "Fix the upload retries",
    mtime: NOW - 120,
    spawn: { launchId: `launch-${id}`, clientAttemptId: null, accountId: null, conversationId: `conversation_${id}`, state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached" },
  }) as Partial<FileEntry>;
  const failedFile = file(1, placeholder("failed"));
  const dismissedFile = file(2, placeholder("dismissed"));
  const launch = (id: string, extra: Record<string, unknown> = {}) => ({ launchId: `launch-${id}`, conversationId: `conversation_${id}`, path: failedFile.path.replace("failed", id), panePid: null, state: "spawning", error: null, at: iso(NOW - 120), engine: "claude", ...extra });
  const failed = task("failed", "assigned", [], { text: "Untitled task", origin: { kind: "launch", key: "launch-failed", refinement: "pending" }, createdAt: iso(NOW - 120), assignments: [launch("failed")] as BoardTask["assignments"] });
  const dismissed = task("dismissed", "assigned", [], { assignments: [launch("dismissed", { state: "failed", error: "launch did not start (dismissed)" })] as BoardTask["assignments"] });
  const result = model([failed, dismissed], [failedFile, dismissedFile]);
  const byId = new Map(KANBAN_STATUSES.flatMap((status) => result.columns[status].cards).map((card) => [card.task!.id, card] as const));
  const card = byId.get("failed")!;
  /* Two minutes old, well inside a starting launch's grace: a failed receipt is final. */
  expect(card.conversations).toBe(0);
  expect(card.members).toEqual([]);
  expect(card.unstarted.map((row) => ({ key: row.key, error: row.failed?.error, opens: row.failed?.file.path, dismissable: row.dismissable }))).toEqual([
    { key: "launch-failed", error: "account limit reached", opens: "spawn:launch-failed", dismissable: true },
  ]);
  /* Nothing will name it now: it reads its launch's own title at once. */
  expect({ title: card.title, pending: card.titlePending }).toEqual({ title: "Fix the upload retries", pending: false });
  /* Once dismissed, the row is gone. */
  expect(byId.get("dismissed")?.unstarted ?? []).toEqual([]);
});

function pipeline(): Pipeline {
  const attempt = (n: number, state: string, activatedBy: unknown = null) => ({ n, state, activatedBy, agentPath: null, conversationId: null, launchId: null, sessionId: null, paneId: null, flowId: null, effectiveRole: {}, output: null, verdict: null, error: null });
  return {
    id: "pipeline-fixture",
    task: "Restore search results",
    project: "fixture",
    state: "running",
    cursor: { stageId: "verify", state: "running", input: null, activatedBy: null },
    stages: [
      { id: "plan", kind: "run", prompt: "", next: "build", effectiveRole: {} },
      { id: "build", kind: "run", prompt: "", next: "review", onFail: null, effectiveRole: {} },
      { id: "review", kind: "review-loop", prompt: "", next: "verify", effectiveRole: {} },
      { id: "verify", kind: "run", prompt: "", next: null, onFail: { to: "build", maxRounds: 2 }, effectiveRole: {} },
      { id: "diagnose", kind: "run", prompt: "", next: null, effectiveRole: {} },
      { id: "merge", kind: "run", prompt: "", next: null, effectiveRole: {} },
    ],
    runs: [
      { stageId: "plan", attempts: [attempt(1, "passed")] },
      { stageId: "build", attempts: [attempt(1, "passed"), attempt(2, "passed", { stageId: "verify", attempt: 1, edge: "fail" })] },
      { stageId: "review", attempts: [{ ...attempt(1, "passed"), reviewFlowSync: { roundCount: 2 } }] },
      { stageId: "verify", attempts: [attempt(1, "failed"), attempt(2, "running")] },
    ],
    taskIds: [],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
}

test("a pipeline summary follows the pass path, counts fail-edge rounds from provenance, and names waiting stages", () => {
  const withBranch = pipeline();
  withBranch.stages.find((stage) => stage.id === "build")!.onFail = { to: "diagnose", maxRounds: 1 };
  const summary = summarizePipeline(withBranch);
  expect(summary.chips.map((chip) => chip.stage.id)).toEqual(["plan", "build", "review", "verify", "merge", "diagnose"]);
  expect(summary.chips.find((chip) => chip.stage.id === "diagnose")!.branch).toBe(true);
  expect(summary.chips.find((chip) => chip.stage.id === "review")!.rounds).toBe(2);
  expect(summary.chips.find((chip) => chip.stage.id === "verify")!.state).toBe("running");
  /* Every fail edge is named, the retry loop and the forward branch alike, each
     with the rounds its attempts' provenance records. */
  expect(summary.loops.map((loop) => [loop.from.id, loop.to.id, loop.fired, loop.max])).toEqual([["build", "diagnose", 0, 1], ["verify", "build", 1, 2]]);
  expect(summary.waiting).toBe(2);
});

test("a conversation with no recorded task is a card of its own under Not on a task", () => {
  const loose = file(7);
  const result = model([task("a", "inbox")], [loose]);
  expect(result.unlinked).toHaveLength(1);
  expect(result.unlinked[0]!.task).toBeNull();
  expect(result.unlinked[0]!.origin).toBe("conversation");
  expect(result.unlinked[0]!.members.map((member) => member.file.path)).toEqual([loose.path]);
  expect(KANBAN_STATUSES.flatMap((status) => result.columns[status].cards)).toHaveLength(1);
});

test("a hidden group leaves its column for the hidden list, a resurfaced one comes back with its reason, and no task is lost", () => {
  const files = [file(1, { pendingQuestion: { kind: "question", toolUseId: "tool", transcriptPath: "/fixture/conversation-1.jsonl", pid: 1, askedAt: "2026-09-14T12:30:00.000Z" } as never }), file(2), file(3), file(4), file(5)];
  const hiddenAt = "2026-09-14T12:00:00.000Z";
  const snapshot = (paths: readonly string[]) => paths.flatMap((path) => [path, `conversation_fixture_${path.match(/(\d+)/)![1]}`]).sort();
  const tasks = [
    task("t1", "assigned", [files[0]!.path], { groupHidden: { at: hiddenAt, by: "operator", admitted: snapshot([files[0]!.path]) } }),
    task("t2", "done", [files[1]!.path], { groupHidden: { at: hiddenAt, by: "agent", admitted: snapshot([files[1]!.path]) }, color: "sky" }),
    task("t3", "inbox", [], { color: "ultraviolet" as never }),
    /* Hidden before the seat was designated on its conversation. */
    task("t4", "assigned", [files[2]!.path], { groupHidden: { at: hiddenAt, by: "operator", admitted: snapshot([files[2]!.path]) } }),
    /* A conversation joined after the hide: its admission is not in the snapshot. */
    task("t5", "blocked", [files[3]!.path, files[4]!.path], { groupHidden: { at: hiddenAt, by: "operator", admitted: snapshot([files[3]!.path]) } }),
  ];
  const seat = { conversationIds: ["conversation_fixture_3"], paths: [] };
  const built = layout(files);
  const projection = projectTaskWorkflows(tasks, [], [], files, "fixture");
  const bands = buildTaskBands(built, { tasks, projection, untitled: "Untitled", reviewFlow: "Review" });
  const model = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat, now: NOW });
  /* t1's conversation asked for a decision after the hide; t4 holds the seat;
     t5 admitted a conversation the hide never covered. All three are back. */
  expect(model.columns.assigned.cards.map((card) => card.task?.id).sort()).toEqual(["t1", "t4"]);
  expect(model.columns.blocked.cards.map((card) => card.task?.id)).toEqual(["t5"]);
  expect(model.resurfaced.map((entry) => [entry.card.task?.id, entry.reason.kind]).sort()).toEqual([["t1", "decision"], ["t4", "seat"], ["t5", "admitted"]]);
  expect(model.columns.assigned.cards.find((card) => card.task?.id === "t4")?.holdsSeat).toBe(true);
  expect(model.columns.assigned.cards.find((card) => card.task?.id === "t1")?.holdsSeat).toBe(false);
  /* t2 stays hidden, with its colour, and is counted once. */
  expect(model.columns.done.cards).toHaveLength(0);
  expect(model.hiddenGroups.map((card) => [card.task?.id, card.color])).toEqual([["t2", "sky"]]);
  /* Without a seat read the same group is hidden again: the board never
     guesses a seat it has not read. */
  const unknownSeat = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: null, now: NOW });
  expect(unknownSeat.hiddenGroups.map((card) => card.task?.id).sort()).toEqual(["t2", "t4"]);
  /* A colour this build does not know draws no label. */
  expect(model.columns.inbox.cards.find((card) => card.task?.id === "t3")?.color ?? null).toBeNull();
  /* Every task: in a column, hidden, or off the board, exactly once. */
  const placed = [...KANBAN_STATUSES.flatMap((status) => model.columns[status].cards.map((card) => card.task!.id)), ...model.hiddenGroups.map((card) => card.task!.id), ...model.offBoard.map((row) => row.id)];
  expect(placed.sort()).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  /* A hidden group's working agents still count in the header; its decision does not. */
  expect(model.totals.onBoard).toBe(4);
});

test("an agent draft is the card's own: a band-local draft on its task, any other draft on a card of its own, and neither is idle or sent to Conversations", () => {
  const tasks = [task("t1", "assigned")];
  const base = layout([]);
  (base as unknown as { drafts: unknown[] }).drafts = [
    { key: "draft::draft-on-task", id: "draft-on-task", x: 0, y: 0, w: 600, h: 400 },
    { key: "draft::draft-alone", id: "draft-alone", x: 648, y: 0, w: 600, h: 400 },
  ];
  const projection = projectTaskWorkflows([...tasks], [], [], []);
  const bands = buildTaskBands(base, { tasks, projection, draftBands: new Map([["draft-on-task", "task:t1"]]), untitled: "Untitled task" });
  const result = buildKanbanModel({ bands, tasks, pipelines: [], projection, now: NOW });

  const onTask = result.columns.assigned.cards.find((card) => card.id === "task:t1")!;
  expect(onTask.drafts).toEqual(["draft-on-task"]);
  expect(onTask.otherSurfaces).toBe(0);
  expect(onTask.idle).toBe(false);

  const alone = result.unlinked.find((card) => card.drafts.includes("draft-alone"))!;
  expect(alone.origin).toBe("draft");
  expect(alone.otherSurfaces).toBe(0);
  expect(alone.idle).toBe(false);
  /* A draft no task holds stands in Assigned, where its launch will land, and nothing else does. */
  expect(alone.status).toBe("assigned");
  expect(holdsOnlyDrafts(alone)).toBe(true);
  expect(holdsOnlyDrafts(onTask)).toBe(false);
});

test("a draft stands in Assigned, unless a reader is open in a card there: then it stays in Inbox beside it", () => {
  const live = file(1);
  const tasks = [task("t1", "assigned", [live.path])];
  const base = layout([live]);
  (base as unknown as { drafts: unknown[] }).drafts = [{ key: "draft::draft-alone", id: "draft-alone", x: 648, y: 0, w: 600, h: 400 }];
  const projection = projectTaskWorkflows([...tasks], [], [], [live]);
  const bands = buildTaskBands(base, { tasks, projection, untitled: "Untitled task" });
  const draftCard = (openReaders?: ReadonlySet<string>) => buildKanbanModel({ bands, tasks, pipelines: [], projection, files: [live], openReaders, now: NOW })
    .unlinked.find((card) => card.drafts.includes("draft-alone"))!;
  /* No reader open (or an unrelated one): the launched card will take the draft's place at the top of Assigned. */
  expect(draftCard().status).toBe("assigned");
  expect(draftCard(new Set(["conversation_fixture_9"])).status).toBe("assigned");
  /* The agent in Assigned is open to read: a draft above it would push it out of the window. */
  expect(draftCard(new Set([conversationIdentity(live)])).status).toBe("inbox");
  /* Nothing has started on a card of drafts alone, in Assigned or in Inbox: it is not stopped, and no reason is missing. */
  for (const readers of [undefined, new Set([conversationIdentity(live)])]) {
    const card = draftCard(readers);
    expect(card.motion.key).toBe("not-started");
    expect(taskReasonFiltersOfCard(card)).toEqual([]);
  }
});


test("a launched card with its reader open lands under the agent being read, where its draft stood, instead of above it", () => {
  const read = file(1, { mtime: NOW - 3_000 });
  const launchedFile = file(2, { mtime: NOW - 1 });
  const other = file(3, { mtime: NOW - 2_000 });
  const tasks = [task("read", "assigned", [read.path]), task("launched", "assigned", [launchedFile.path]), task("other", "assigned", [other.path])];
  const files = [read, launchedFile, other];
  const base = layout(files);
  const projection = projectTaskWorkflows([...tasks], [], [], files);
  const bands = buildTaskBands(base, { tasks, projection, untitled: "Untitled task" });
  const isLaunched = (entry: FileEntry) => entry.path === launchedFile.path;
  const order = (openReaders: ReadonlySet<string>, launched?: (entry: FileEntry) => boolean) =>
    buildKanbanModel({ bands, tasks, pipelines: [], projection, files, openReaders, launched, now: NOW })
      .columns.assigned.cards.map((card) => card.task!.id);
  const reading = new Set([conversationIdentity(read)]);
  const both = new Set([conversationIdentity(read), conversationIdentity(launchedFile)]);
  /* The newest agent work sorts first: without the rule the launched card stands above the card being read. */
  expect(order(both)).toEqual(["launched", "other", "read"]);
  expect(order(both, isLaunched)).toEqual(["other", "read", "launched"]);
  /* Its reader not open yet, or no reader open on another card: it sorts as any card does. */
  expect(order(reading, isLaunched)[0]).toBe("launched");
  expect(order(new Set([conversationIdentity(launchedFile)]), isLaunched)[0]).toBe("launched");
  /* A reader on a card the page did not launch is never moved. */
  const otherBoth = new Set([conversationIdentity(read), conversationIdentity(other)]);
  expect(order(otherBoth, isLaunched)).toEqual(order(otherBoth));
});


test("a launched card whose turn ended keeps its place under the agent being read while both readers stay open", () => {
  const working = (startedAt: number) => ({ activity: "live" as const, proc: "running" as const, authoritativeTurn: { state: "busy" as const, source: "lifecycle" as const, terminalAt: null }, lastTurn: { startedAt, endedAt: null } });
  const read = file(1, { ...working(NOW * 1_000 - 1_000), mtime: NOW - 3_000 });
  const launchedFile = file(2, { mtime: NOW - 1, activity: "recent", authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: "2026-09-14T12:30:00.000Z" } });
  const other = file(3, { ...working(NOW * 1_000 - 9_000), mtime: NOW - 2_000 });
  const tasks = [task("read", "assigned", [read.path]), task("launched", "assigned", [launchedFile.path]), task("other", "assigned", [other.path])];
  const files = [read, launchedFile, other];
  const projection = projectTaskWorkflows([...tasks], [], [], files);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const isLaunched = (entry: FileEntry) => entry.path === launchedFile.path;
  const order = (openReaders: ReadonlySet<string>, launched?: (entry: FileEntry) => boolean) =>
    buildKanbanModel({ bands, tasks, pipelines: [], projection, files, openReaders, launched, now: NOW })
      .columns.assigned.cards.map((card) => card.task!.id);
  const both = new Set([conversationIdentity(read), conversationIdentity(launchedFile)]);
  /* The finished card sorts under every working one: without the rule a card stands between it and the card being read. */
  expect(order(both)).toEqual(["read", "other", "launched"]);
  expect(order(both, isLaunched)).toEqual(["read", "launched", "other"]);
  /* Closing the launched card's reader lets it sort as any other. */
  expect(order(new Set([conversationIdentity(read)]), isLaunched).at(-1)).toBe("launched");
});


test("a launched card with its reader open stands first when no other card is read, above a card worked more recently", () => {
  const asking = file(1, { pendingQuestion: { kind: "question", toolUseId: "tool", transcriptPath: "/fixture/conversation-1.jsonl", pid: 1, askedAt: "2026-09-14T12:30:00.000Z" } as never, mtime: NOW - 3_000, lastAgentWorkAt: (NOW - 100) * 1000 });
  const launchedFile = file(2, { mtime: NOW - 1 });
  const tasks = [task("asking", "assigned", [asking.path]), task("launched", "assigned", [launchedFile.path])];
  const files = [asking, launchedFile];
  const base = layout(files);
  const projection = projectTaskWorkflows([...tasks], [], [], files);
  const bands = buildTaskBands(base, { tasks, projection, untitled: "Untitled task" });
  const isLaunched = (entry: FileEntry) => entry.path === launchedFile.path;
  const order = (openReaders: ReadonlySet<string>, launched?: (entry: FileEntry) => boolean) =>
    buildKanbanModel({ bands, tasks, pipelines: [], projection, files, openReaders, launched, now: NOW })
      .columns.assigned.cards.map((card) => card.task!.id);
  const reading = new Set([conversationIdentity(launchedFile)]);
  /* The newer work puts the asking card first; the launched card being read takes the window's top. */
  expect(order(new Set())).toEqual(["asking", "launched"]);
  expect(order(reading)).toEqual(["asking", "launched"]);
  expect(order(reading, isLaunched)).toEqual(["launched", "asking"]);
  /* A reader open on the needs-you card keeps the launched card under it. */
  expect(order(new Set([...reading, conversationIdentity(asking)]), isLaunched)).toEqual(["asking", "launched"]);
});


function reviewerActivityFixture() {
  const implementer = file(101, { lastAgentWorkAt: 1000 });
  const reviewer = file(102, { lastAgentWorkAt: 3000, parent: implementer.path });
  const other = file(103, { lastAgentWorkAt: 2000 });
  const role = { engine: "codex" as const, model: null, effort: null };
  const flow: Flow = {
    id: "folded-review-flow", template: "implement-review-loop", project: "fixture", cwd: "/repo",
    implementerPath: implementer.path, implementerConversationId: implementer.conversationId,
    roles: { implementer: role, reviewer: role }, baseRef: "fixture-base", baseMode: "head", mode: "auto",
    reviewerMode: "headless", roundLimit: 2, state: "reviewing", stateDetail: null,
    createdAt: "2026-09-15T00:00:00Z", closedAt: null,
    rounds: [{ n: 1, reviewerPath: reviewer.path, reviewerConversationId: reviewer.conversationId,
      findingsPath: null, triggeredBy: "marker", readyNote: null, verdict: null, findingsCount: null,
      startedAt: "2026-09-15T00:01:00Z", reviewedAt: null, relayedAt: null, error: null }],
  };
  const project = (files: FileEntry[], tasks: BoardTask[] = []) => {
    const layout = buildSchemeLayout([], [implementer, other], files, [flow]);
    const projection = projectTaskWorkflows(tasks, [], [flow], files);
    const bands = buildTaskBands(layout, { tasks, projection, untitled: "Untitled" });
    const result = buildKanbanModel({ bands, tasks, pipelines: [], flows: [flow], files, projection, now: NOW });
    return { layout, bands, result, card: result.unlinked.find(card => card.id === `flow:${flow.id}`)! };
  };
  return { implementer, reviewer, other, flow, project };
}

test("taskless flow ordering includes reviewers folded into the real review deck", () => {
  const { implementer, reviewer, other, project } = reviewerActivityFixture();
  const { layout, result, card } = project([implementer, reviewer, other]);
  expect(layout.decks[0]!.rounds.some(round => round.file?.path === reviewer.path)).toBe(true);
  expect(card.members.map(member => member.file.path)).toEqual([implementer.path]);
  expect(card.lastAgentWorkAtMs).toBe(3000);
  expect(result.unlinked[0]).toBe(card);
  const older = project([implementer, { ...reviewer, lastAgentWorkAt: null, mtime: NOW + 1000, title: "Renamed" }, other]);
  expect(older.card.lastAgentWorkAtMs).toBe(1000);
  expect(older.result.unlinked[0]).not.toBe(older.card);
});

test("folded reviewer ordering preserves historical bindings and current-generation resolution", () => {
  const { implementer, reviewer, other, flow, project } = reviewerActivityFixture();
  const membership = (slot: string) => ({ kind: "flow" as const, containerId: flow.id, role: "reviewer" as const,
    round: 1, slot, stageId: null, stageOrder: null, parentConversationId: implementer.conversationId! });
  const history = file(104, { lastAgentWorkAt: 4000, parent: implementer.path,
    durableLineage: { kind: "review", role: "reviewer", parentConversationId: implementer.conversationId!, reviewsConversationId: implementer.conversationId!, memberships: [membership("reviewer:1:prior")] } });
  const current = file(105, { conversationId: reviewer.conversationId, lastAgentWorkAt: 5000, parent: implementer.path,
    predecessorPath: reviewer.path,
    durableLineage: { kind: "review", role: "reviewer", parentConversationId: implementer.conversationId!, reviewsConversationId: implementer.conversationId!, memberships: [membership("reviewer:1:current")] } });
  const files = [implementer, { ...reviewer, migratedTo: current.path }, other, history, current,
    file(106, { lastAgentWorkAt: 9000 })];
  expect(project(files).card.lastAgentWorkAtMs).toBe(5000);
  expect(project(files.map(row => row.path === current.path ? { ...row, lastAgentWorkAt: 2500 } : row)).card.lastAgentWorkAtMs).toBe(4000);
});


test("linking a flow to a task preserves its folded reviewer activity and column", () => {
  const { implementer, reviewer, other, project } = reviewerActivityFixture();
  const linked = task("linked-flow", "blocked", [implementer.path]);
  const { bands, result } = project([implementer, reviewer, other], [linked]);
  const band = bands.find(band => band.task?.id === linked.id)!;
  expect(band.flow).toBeNull();
  expect(band.members.some(member => member.kind === "deck")).toBe(true);
  const card = result.columns.blocked.cards.find(card => card.task?.id === linked.id)!;
  expect(card.lastAgentWorkAtMs).toBe(3000);
  expect(card.status).toBe("blocked");
});

function linkedPipeline(id: string, attempts: Array<Record<string, unknown>>, extra: Partial<Pipeline> = {}): Pipeline {
  const base = pipeline();
  const attempt = (row: Record<string, unknown>, n: number) => ({ n, state: "passed", activatedBy: null, agentPath: null, conversationId: null, launchId: null, sessionId: null, paneId: null, flowId: null, effectiveRole: {}, output: null, verdict: null, error: null, startedAt: null, completedAt: null, ...row });
  return {
    ...base,
    id,
    taskIds: ["sorted"],
    runs: attempts.length ? [{ stageId: "build", attempts: attempts.map((row, index) => attempt(row, index + 1)) }] : [],
    ...extra,
  } as unknown as Pipeline;
}

function pipelineOrder(pipelines: Pipeline[], files: FileEntry[], flows: Flow[] = []) {
  const tasks = [task("sorted", "assigned")];
  const projection = projectTaskWorkflows(tasks, pipelines, flows, files);
  const bands = buildTaskBands(layout([]), { tasks, projection, untitled: "Untitled task" });
  const result = buildKanbanModel({ bands, tasks, pipelines, projection, files, flows, now: NOW });
  return result.columns.assigned.cards.find((card) => card.task?.id === "sorted")!.pipelines;
}

test("a task's pipelines run newest agent work first, whatever their insertion order, state or timestamps", () => {
  const worked = file(201, { lastAgentWorkAt: 3000 });
  const older = file(202, { lastAgentWorkAt: 1000 });
  const silent = file(203);
  const pipelines = [
    /* Never started, created last: no work evidence, so it sorts at the bottom. */
    linkedPipeline("p-never", [], { state: "draft", createdAt: "2026-09-16T00:00:00.000Z" } as Partial<Pipeline>),
    linkedPipeline("p-older", [{ conversationId: older.conversationId }], { state: "running" } as Partial<Pipeline>),
    /* Attempt timestamps are newest here, and they are not agent work. */
    linkedPipeline("p-unknown", [{ conversationId: silent.conversationId, agentPath: silent.path, state: "running", startedAt: "2026-09-16T00:00:00.000Z", completedAt: "2026-09-16T01:00:00.000Z" }]),
    linkedPipeline("p-worked", [{ conversationId: worked.conversationId }], { state: "completed" } as Partial<Pipeline>),
    /* An attempt naming a conversation this board never read stays unknown. */
    linkedPipeline("p-missing", [{ conversationId: "conversation_fixture_missing", agentPath: "/fixture/missing.jsonl" }]),
  ];
  const files = [worked, older, silent];
  const summaries = pipelineOrder(pipelines, files);
  expect(summaries.map((summary) => summary.pipeline.id)).toEqual(["p-worked", "p-older", "p-missing", "p-never", "p-unknown"]);
  expect(pipelineOrder([...pipelines].reverse(), files).map((summary) => summary.pipeline.id)).toEqual(["p-worked", "p-older", "p-missing", "p-never", "p-unknown"]);
  /* Sorting pipelines leaves each pipeline's own stage order as the graph draws it. */
  for (const summary of summaries) {
    expect(summary.chips.map((chip) => chip.stage.id)).toEqual(summarizePipeline(summary.pipeline).chips.map((chip) => chip.stage.id));
  }

  /* New work on the older pipeline moves it to the top. */
  const moved = pipelineOrder(pipelines, [worked, { ...older, lastAgentWorkAt: 4000 }, silent]);
  expect(moved.map((summary) => summary.pipeline.id).slice(0, 2)).toEqual(["p-older", "p-worked"]);
});

test("pipelines with equal work keep a stable id order", () => {
  const a = file(211, { lastAgentWorkAt: 2000 });
  const b = file(212, { lastAgentWorkAt: 2000 });
  const pipelines = [linkedPipeline("p-b", [{ conversationId: b.conversationId }]), linkedPipeline("p-a", [{ conversationId: a.conversationId }])];
  expect(pipelineOrder(pipelines, [a, b]).map((summary) => summary.pipeline.id)).toEqual(["p-a", "p-b"]);
  expect(pipelineOrder([...pipelines].reverse(), [b, a]).map((summary) => summary.pipeline.id)).toEqual(["p-a", "p-b"]);
});

test("pipeline work counts historical attempts and every generation of a migrated conversation", () => {
  const recent = file(221, { lastAgentWorkAt: 3000 });
  const retired = file(222, { lastAgentWorkAt: 1000, migratedTo: "/fixture/conversation-223.jsonl" });
  const successor = file(223, { conversationId: retired.conversationId, lastAgentWorkAt: 5000, predecessorPath: retired.path });
  const pathOnly = file(224, { lastAgentWorkAt: 4000 });
  const pipelines = [
    linkedPipeline("p-recent", [{ conversationId: recent.conversationId }]),
    /* A lineage-adopted attempt still names the old generation's path. */
    linkedPipeline("p-migrated", [{ historical: true, conversationId: null, agentPath: retired.path }, { historical: true, conversationId: retired.conversationId, agentPath: retired.path }]),
    linkedPipeline("p-path", [{ conversationId: null, agentPath: pathOnly.path }]),
  ];
  expect(pipelineOrder(pipelines, [recent, retired, successor, pathOnly]).map((summary) => summary.pipeline.id)).toEqual(["p-migrated", "p-path", "p-recent"]);
});

test("a review-loop pipeline whose only recent work is its reviewer's sorts by that reviewer", () => {
  const { implementer, reviewer, other, flow } = reviewerActivityFixture();
  const files = [{ ...implementer, lastAgentWorkAt: 500 }, reviewer, other];
  const pipelines = [
    linkedPipeline("p-other", [{ conversationId: other.conversationId }]),
    linkedPipeline("p-review", [{ conversationId: null, agentPath: null, flowId: flow.id }]),
  ];
  expect(pipelineOrder(pipelines, files, [flow]).map((summary) => summary.pipeline.id)).toEqual(["p-review", "p-other"]);
  expect(pipelineOrder(pipelines, [files[0]!, { ...reviewer, lastAgentWorkAt: null }, other], [flow]).map((summary) => summary.pipeline.id)).toEqual(["p-other", "p-review"]);
});

/* #1820: the Overview's predicate and the narrowing it rides on. */

test("live work is read from the counters' own evidence: a working member, an owed answer, a stage in flight", () => {
  const working = file(70, { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } });
  const finished = file(71, { activity: "live", lastTurn: { startedAt: (NOW - 600) * 1000, endedAt: (NOW - 300) * 1000 } });
  const tasks = [
    task("busy", "assigned", [working.path]),
    task("quiet", "assigned", [finished.path]),
    task("bare", "inbox"),
    task("piped", "blocked", [], { id: "piped" }),
  ];
  const running = pipeline();
  running.taskIds = ["piped"];
  const built = model(tasks, [working, finished], { pipelines: [running] });
  const byId = new Map(KANBAN_STATUSES.flatMap((status) => built.columns[status].cards).map((card) => [card.task!.id, card] as const));

  expect(cardHasLiveWork(byId.get("busy")!)).toBe(true);
  /* The counter reads the same closed turn and does not count it; neither does
     the Overview. */
  expect(byId.get("quiet")!.working).toBe(0);
  expect(cardHasLiveWork(byId.get("quiet")!)).toBe(false);
  expect(cardHasLiveWork(byId.get("bare")!)).toBe(false);
  /* A stage attempt in flight is a worker working, transcript or not. */
  expect(cardHasLiveWork(byId.get("piped")!)).toBe(true);
});

test("the filter narrows exactly where search narrows, and no count moves with it", () => {
  const working = file(72, { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } });
  const tasks = [task("busy", "assigned", [working.path]), task("quiet", "assigned")];
  const files = [working];
  const projection = projectTaskWorkflows(tasks, [], [], files);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const built = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, cardFilter: cardHasLiveWork, now: NOW });

  expect(built.columns.assigned.cards.map((card) => card.task!.id)).toEqual(["busy", "quiet"]);
  expect(built.columns.assigned.shown.map((card) => card.task!.id)).toEqual(["busy"]);
  expect(built.totals.onBoard).toBe(2);
  expect(built.columns.assigned.working).toBe(1);
});

test("each card names its own project, so cards from several can share one column", () => {
  const mine = file(73, { project: "atlas", activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } });
  const tasks = [task("here", "assigned", [mine.path], { project: "atlas" })];
  const built = model(tasks, [mine]);
  expect(built.columns.assigned.cards[0]!.project).toBe("atlas");
});

test("seat conversations draw no band: a seat-only task is the seat panel's, and a mixed band keeps its card without the seat tile (#1841)", () => {
  /* Conversations 1–3 are product work, 4 the live seat, 5 and 6 two seats
     the project revoked; 7 is a previous seat whose task also carries work. */
  const files = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => file(index, index === 4 || index === 1 ? { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } } as Partial<FileEntry> : {}));
  const tasks = [
    task("t1", "assigned", [files[0]!.path]),
    task("t2", "inbox", [files[1]!.path]),
    task("t3", "done", [files[2]!.path]),
    task("t4", "assigned", [files[3]!.path]),
    task("t5", "assigned", [files[4]!.path]),
    task("t6", "done", [files[5]!.path]),
    task("t7", "assigned", [files[6]!.path, files[7]!.path]),
  ];
  const projection = projectTaskWorkflows([...tasks], [], [], [...files]);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const seat = {
    conversationIds: [files[3]!.conversationId!],
    paths: [files[3]!.path],
    previous: { conversationIds: [files[4]!.conversationId!, files[5]!.conversationId!, files[6]!.conversationId!], paths: [] },
  };
  const board = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat, now: NOW });
  const carded = KANBAN_STATUSES.flatMap((status) => board.columns[status].cards.map((card) => card.task?.id));
  expect(carded.sort()).toEqual(["t1", "t2", "t3", "t7"]);
  expect(board.seatTasks.map((entry) => entry.id).sort()).toEqual(["t4", "t5", "t6"]);
  expect(board.offBoard).toEqual([]);
  expect(board.totals.tasks).toBe(4);
  expect(board.columns.assigned.cards.length).toBe(2);
  expect(board.columns.done.cards.length).toBe(1);
  /* The live seat is an agent working: the header counts it, as the sidebar
     row does, and no column does, because it has no card. */
  expect(board.totals.working).toBe(2);
  expect(board.columns.assigned.working).toBe(1);
  expect(KANBAN_STATUSES.flatMap((status) => board.columns[status].cards).some((card) => card.members.some((member) => member.file.path === files[3]!.path))).toBe(false);
  /* The mixed band keeps its card and its product conversation, without the seat tile. */
  const mixed = board.columns.assigned.cards.find((card) => card.task?.id === "t7")!;
  expect(mixed.members.map((member) => member.file.path)).toEqual([files[7]!.path]);
  expect(mixed.conversations).toBe(1);

  /* A failed seat read passes no `previous`: the bands draw as before, seats included. */
  const unread = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: { conversationIds: seat.conversationIds, paths: seat.paths }, now: NOW });
  expect(KANBAN_STATUSES.reduce((sum, status) => sum + unread.columns[status].cards.length, 0)).toBe(7);
  expect(unread.totals.working).toBe(2);
  expect(unread.seatTasks).toEqual([]);
});

test("a rotation moves the old seat's card off the board with no task write (#1841)", () => {
  const files = [1, 2].map((index) => file(index));
  const tasks = [task("seat-a", "assigned", [files[0]!.path]), task("work", "assigned", [files[1]!.path])];
  const projection = projectTaskWorkflows([...tasks], [], [], [...files]);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const before = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: { conversationIds: [], paths: [], previous: { conversationIds: [], paths: [] } }, now: NOW });
  expect(before.columns.assigned.cards.map((card) => card.task?.id).sort()).toEqual(["seat-a", "work"]);
  /* The rotation's revocation is all that changed: the same tasks, byte for byte. */
  const after = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: { conversationIds: [], paths: [], previous: { conversationIds: [files[0]!.conversationId!], paths: [] } }, now: NOW });
  expect(after.columns.assigned.cards.map((card) => card.task?.id)).toEqual(["work"]);
  expect(after.seatTasks.map((entry) => entry.id)).toEqual(["seat-a"]);
});

test("a seat conversation no task holds draws no Not-on-a-task card either (#1841)", () => {
  const files = [1, 2].map((index) => file(index));
  const tasks: BoardTask[] = [];
  const projection = projectTaskWorkflows([], [], [], [...files]);
  const bands = buildTaskBands(layout(files), { tasks, projection, untitled: "Untitled task" });
  const known = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: { conversationIds: [files[0]!.conversationId!], paths: [], previous: { conversationIds: [], paths: [] } }, now: NOW });
  expect(known.unlinked.map((card) => card.members.map((member) => member.file.path))).toEqual([[files[1]!.path]]);
  /* The same read without `previous` (a failed read) draws both. */
  const unread = buildKanbanModel({ bands, tasks, pipelines: [], projection, files, seat: { conversationIds: [files[0]!.conversationId!], paths: [] }, now: NOW });
  expect(unread.unlinked.length).toBe(2);
});

/* #1938: a lane parked in needs_review says the verdict and both heads in the
   card's progress sentence; its stop is its seat's, so the card asks nothing
   of the operator («Needs you» holds forms only, operator 2026-12-04). */
test("a needs_review lane's card says the last review failed on an unreviewed head and needs nobody (#1938)", () => {
  const en = ((key: string, params?: Record<string, string | number>) => translate("en", key as never, params)) as TFunction;
  const parked = linkedPipeline("p-review", [{ state: "passed" }], {
    state: "needs_review",
    cursor: null,
    reviewPending: {
      stageId: "verify", attempt: 1, fixStageId: "build", fixAttempt: 2,
      reviewedHead: "a".repeat(40), currentHead: "b".repeat(40), verdict: "fail", findings: 1, at: "2026-09-16T00:00:00.000Z",
    },
  } as Partial<Pipeline>);
  const tasks = [task("sorted", "assigned")];
  const projection = projectTaskWorkflows(tasks, [parked], [], []);
  const bands = buildTaskBands(layout([]), { tasks, projection, untitled: "Untitled task" });
  const card = buildKanbanModel({ bands, tasks, pipelines: [parked], projection, files: [], flows: [], now: NOW })
    .columns.assigned.cards.find((candidate) => candidate.task?.id === "sorted")!;
  expect(card.needsYou).toBe(false);
  expect(card.reasons).toEqual([]);
  const summary = card.pipelines[0]!;
  expect(pipelineProgress(en, summary, (stage) => stage.id))
    .toBe("needs review · last review fail on aaaaaaaa · current head bbbbbbbb unreviewed");
});

/* docs/design/needs-attention.md §4: a card names why it needs the operator,
   and what someone cleared, from the same reason model the phone reads. A
   lane's stop is not among them: it goes to its project's seat. */
test("a card lists its reasons oldest first and keeps what was cleared, with who cleared it", () => {
  const asked = (path: string, askedAt: string) => ({ kind: "question", toolUseId: `tool-${path}`, transcriptPath: path, pid: 1, askedAt }) as never;
  const questioner = file(301, { pendingQuestion: asked("/fixture/conversation-301.jsonl", "2026-09-14T12:30:00.000Z") });
  const cleared = file(302, {
    pendingQuestion: asked("/fixture/conversation-302.jsonl", "2026-09-14T12:00:00.000Z"),
    attentionDismissal: { at: "2026-09-14T12:10:00.000Z", by: { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" } },
  });
  const stalled = file(303, { activity: "stalled", proc: "running", mtime: NOW - 400 });
  const walled = file(304, { activity: "live", proc: "running", rateLimit: { source: "pane", accountId: null, window: null, resetAt: NOW + 900 } });
  const parked = linkedPipeline("p-parked", [{ state: "failed", startedAt: "2026-09-14T11:00:00.000Z", completedAt: "2026-09-14T11:30:00.000Z" }], {
    state: "needs_decision",
    taskIds: ["t-reasons"],
    cursor: { stageId: "build", state: "needs_decision", input: null, activatedBy: null },
  } as unknown as Partial<Pipeline>);
  const files = [questioner, cleared, stalled, walled];
  const result = model([task("t-reasons", "assigned", files.map((entry) => entry.path))], files, { pipelines: [parked] });
  const card = result.columns.assigned.cards.find((entry) => entry.task?.id === "t-reasons")!;

  expect(card.needsYou).toBe(true);
  expect(card.reasons.map((need) => [need.subject, need.kind, need.key])).toEqual([
    ["conversation", "question", "tool-/fixture/conversation-301.jsonl"],
  ]);
  expect(card.cleared.map((entry) => [entry.need.key, entry.by.kind])).toEqual([["tool-/fixture/conversation-302.jsonl", "manager"]]);
  /* A stalled member and a member at a wall keep their words and ask nothing. */
  const byPath = new Map(card.members.map((member) => [member.file.path, member] as const));
  expect(byPath.get(stalled.path)).toMatchObject({ state: "stalled", needsYou: false, need: null });
  expect(byPath.get(walled.path)).toMatchObject({ state: "limit", needsYou: false, need: null });
  expect(byPath.get(questioner.path)).toMatchObject({ state: "waiting", needsYou: true, need: { kind: "question" } });
  expect(result.columns.assigned.needsYou).toBe(1);
});

test("a parked lane never marks its card, cleared or not, before or after it moves", () => {
  const parkedAt = "2026-09-14T11:30:00.000Z";
  const lane = (dismissedAt: string | null, completedAt = parkedAt) => linkedPipeline("p-hidden", [{ state: "failed", startedAt: "2026-09-14T11:00:00.000Z", completedAt }], {
    state: "needs_decision",
    taskIds: ["t-hidden"],
    cursor: { stageId: "build", state: "needs_decision", input: null, activatedBy: null },
    dismissedAt,
    dismissedBy: dismissedAt ? { kind: "operator", surface: "phone" } : undefined,
  } as unknown as Partial<Pipeline>);
  const cardOf = (pipeline: Pipeline) => model([task("t-hidden", "assigned")], [], { pipelines: [pipeline] }).columns.assigned.cards.find((entry) => entry.task?.id === "t-hidden")!;
  /* «Needs you» holds forms only (operator, 2026-12-04): the stop is its seat's. */
  for (const card of [cardOf(lane(null)), cardOf(lane("2026-09-14T11:45:00.000Z")), cardOf(lane("2026-09-14T11:45:00.000Z", "2026-09-14T12:15:00.000Z"))]) {
    expect(card.needsYou).toBe(false);
    expect(card.motion.key).not.toBe("needs-you");
    expect(card.reasons).toEqual([]);
    expect(card.cleared).toEqual([]);
  }
  const board = model([task("t-hidden", "assigned")], [], { pipelines: [lane(null)] });
  expect(board.columns.assigned.needsYou).toBe(0);
  expect(board.totals.needsYou).toBe(0);
});

/* Task priority: the Inbox takes work of the last three days first, then high
   first and low last, keeping its own order inside each level; every other
   column ignores priority. */
function prioritized(status: TaskStatus) {
  const working = file(401, { activity: "live", lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 240) * 1000, mtime: NOW - 240 });
  const recent = file(402, { activity: "recent", lastAgentWorkAt: (NOW - 60) * 1000, mtime: NOW - 60 });
  const older = file(403, { lastAgentWorkAt: (NOW - 7200) * 1000, mtime: NOW - 7200 });
  const tasks = [
    task("low-working", status, [working.path], { priority: "low", updatedAt: iso(NOW - 9000) }),
    task("normal-recent", status, [recent.path], { updatedAt: iso(NOW - 9000) }),
    task("high-idle-old", status, [], { priority: "high", updatedAt: iso(NOW - 5000) }),
    task("normal-idle", status, [], { updatedAt: iso(NOW - 10) }),
    task("high-older", status, [older.path], { priority: "high", updatedAt: iso(NOW - 9000) }),
    task("low-idle", status, [], { priority: "low", updatedAt: iso(NOW - 20) }),
    /* A value that is no priority reads as normal. */
    task("normal-odd", status, [], { priority: "urgent" as never, updatedAt: iso(NOW - 3000) }),
  ];
  return { tasks, files: [working, recent, older] };
}

test("the Inbox lifts work of the last three days, then sorts high, normal, low", () => {
  const { tasks, files } = prioritized("inbox");
  const cards = model(tasks, files).columns.inbox.cards;
  expect(cards.map((card) => card.task!.id)).toEqual([
    "low-working", "normal-recent", "high-older",
    "high-idle-old", "normal-idle", "normal-odd", "low-idle",
  ]);
  expect(cards.map((card) => card.priority)).toEqual(["low", "normal", "high", "high", "normal", "normal", "low"]);
  /* Read order does not matter. */
  expect(model([...tasks].reverse(), [...files].reverse()).columns.inbox.cards.map((card) => card.task!.id)).toEqual(cards.map((card) => card.task!.id));
});

test("every column but the Inbox keeps today's order whatever the priorities say", () => {
  for (const status of ["assigned", "blocked", "done"] as const) {
    const { tasks, files } = prioritized(status);
    const order = (rows: BoardTask[]) => model(rows, files).columns[status].cards.map((card) => card.task!.id);
    const withPriority = order(tasks);
    expect(withPriority).toEqual(["low-working", "normal-recent", "high-older", "normal-idle", "low-idle", "normal-odd", "high-idle-old"]);
    expect(withPriority).toEqual(order(tasks.map(({ priority: _priority, ...row }) => row as BoardTask)));
  }
});

test("done expiry uses the board clock and preserves the seat, fresh decisions and reopened tasks", () => {
  const doneAt = new Date((NOW - 3 * 24 * 60 * 60) * 1000).toISOString();
  const worker = file(90);
  const asking = file(91, { pendingQuestion: { askedAt: new Date((NOW + 1) * 1000).toISOString() } as FileEntry["pendingQuestion"] });
  const seatWorker = file(92);
  const rows = [
    task("expired", "done", [worker.path], { doneAt }),
    task("asking", "done", [asking.path], { doneAt }),
    task("seat-work", "done", [seatWorker.path, worker.path], { doneAt }),
  ];
  const files = [worker, asking, seatWorker];
  const projection = projectTaskWorkflows(rows, [], [], files);
  const bands = buildTaskBands(layout(files), { tasks: rows, projection, untitled: "Task", deferDoneVisibility: true });
  const input = { bands, tasks: rows, projection, files, pipelines: [], seat: { conversationIds: [seatWorker.conversationId!], paths: [] } };
  const boundary = buildKanbanModel({ ...input, now: NOW });
  expect(boundary.columns.done.cards.map((card) => card.task!.id).sort()).toEqual(["asking", "expired", "seat-work"]);
  const later = buildKanbanModel({ ...input, now: NOW + 2 });
  expect(later.columns.done.cards.map((card) => card.task!.id).sort()).toEqual(["asking", "seat-work"]);
  expect(later.offBoard.map((task) => task.id)).toEqual(["expired"]);
  const reopened = buildKanbanModel({ ...input, now: NOW + 2, statusOverrides: new Map([["expired", "assigned" as const]]) });
  expect(reopened.columns.assigned.cards.map((card) => card.task!.id)).toEqual(["expired"]);
});

test("an older finished task the operator opened stands in Done past its retention and through the board's narrowing, as stored", () => {
  const doneAt = new Date((NOW - 30 * 24 * 60 * 60) * 1000).toISOString();
  const rows = [
    task("opened", "done", [], { doneAt, board: "shown", details: "Stored details" }),
    task("quiet", "done", [], { doneAt, board: "shown" }),
  ];
  const projection = projectTaskWorkflows(rows, [], [], []);
  const bands = buildTaskBands(layout([]), { tasks: rows, projection, untitled: "Task", deferDoneVisibility: true });
  const input = { bands, tasks: rows, projection, files: [], pipelines: [], now: NOW };
  // The stored preference alone brings neither back: both are past the window.
  const closed = buildKanbanModel(input);
  expect(closed.columns.done.cards).toEqual([]);
  expect(closed.offBoard.map((entry) => entry.id).sort()).toEqual(["opened", "quiet"]);
  const opened = buildKanbanModel({ ...input, opened: new Set(["opened"]) });
  expect(opened.columns.done.shown.map((card) => card.task!.id)).toEqual(["opened"]);
  expect(opened.offBoard.map((entry) => entry.id)).toEqual(["quiet"]);
  // The card is the stored record: its completion date and details are untouched.
  expect(opened.columns.done.shown[0]!.task).toMatchObject({ doneAt, details: "Stored details", status: "done" });
  // The Overview's permanent filter and a reason filter keep the card the operator asked for; a search still decides.
  const narrowed = buildKanbanModel({ ...input, opened: new Set(["opened"]), cardFilter: () => false, reasonFilter: "needs-you" });
  expect(narrowed.columns.done.shown.map((card) => card.task!.id)).toEqual(["opened"]);
  const searched = buildKanbanModel({ ...input, opened: new Set(["opened"]), query: "no such text" });
  expect(searched.columns.done.shown).toEqual([]);
  expect(searched.columns.done.cards.map((card) => card.task!.id)).toEqual(["opened"]);
  // One builder follows the set as it changes.
  const build = createKanbanModel();
  expect(build(input).columns.done.cards).toEqual([]);
  expect(build({ ...input, opened: new Set(["opened"]) }).columns.done.cards.map((card) => card.task!.id)).toEqual(["opened"]);
  expect(build(input).columns.done.cards).toEqual([]);
});

test("an opened older task stands over the group hide its Show found, and a hide recorded after it hides the group again", () => {
  const doneAt = new Date((NOW - 30 * 24 * 60 * 60) * 1000).toISOString();
  const found = "2026-11-03T00:00:00.000Z";
  const hiddenTask = (at: string) => task("grouped", "done", [], { doneAt, groupHidden: { at, by: "operator", admitted: [] } });
  const place = (rows: BoardTask[], opened?: ReadonlySet<string> | ReadonlyMap<string, string | null>, build = buildKanbanModel) => {
    const projection = projectTaskWorkflows(rows, [], [], []);
    const bands = buildTaskBands(layout([]), { tasks: rows, projection, untitled: "Task", deferDoneVisibility: true });
    const built = build({ bands, tasks: rows, projection, files: [], pipelines: [], now: NOW, opened });
    return { done: built.columns.done.shown.map((card) => card.task!.id), hidden: built.hiddenGroups.map((card) => card.task!.id), count: built.columns.done.cards.length };
  };
  const rows = [hiddenTask(found)];
  // Past its retention and hidden: on the board in no form.
  expect(place(rows)).toEqual({ done: [], hidden: [], count: 0 });
  // Opened with no word about a hide, or over another hide: the group stays hidden.
  expect(place(rows, new Set(["grouped"]))).toEqual({ done: [], hidden: ["grouped"], count: 0 });
  expect(place(rows, new Map([["grouped", null]]))).toEqual({ done: [], hidden: ["grouped"], count: 0 });
  expect(place(rows, new Map([["grouped", "2026-11-02T00:00:00.000Z"]]))).toEqual({ done: [], hidden: ["grouped"], count: 0 });
  // Opened over the hide the Show found: one card in Done, and the stored hide is as it was.
  expect(place(rows, new Map([["grouped", found]]))).toEqual({ done: ["grouped"], hidden: [], count: 1 });
  expect(rows[0]!.groupHidden).toEqual({ at: found, by: "operator", admitted: [] });
  // A hide recorded after the Show hides the group again; taking it off shows the card as any other.
  const later = [hiddenTask("2026-12-01T12:00:00.000Z")];
  expect(place(later, new Map([["grouped", found]]))).toEqual({ done: [], hidden: ["grouped"], count: 0 });
  expect(place([task("grouped", "done", [], { doneAt })], new Map([["grouped", found]]))).toEqual({ done: ["grouped"], hidden: [], count: 1 });
  // One builder follows the Show and the later hide.
  const build = createKanbanModel();
  expect(place(rows, new Map([["grouped", null]]), build)).toEqual({ done: [], hidden: ["grouped"], count: 0 });
  expect(place(rows, new Map([["grouped", found]]), build)).toEqual({ done: ["grouped"], hidden: [], count: 1 });
  expect(place(later, new Map([["grouped", found]]), build)).toEqual({ done: [], hidden: ["grouped"], count: 0 });
});

// A finished conversation must not hide a task that has stopped.
test("motion identifies stopped assigned work even with finished conversations", () => {
  const ended = file(990, { activity: "idle" });
  const board = model([task("t990", "assigned", [ended.path]), task("t991", "blocked")], [ended]);
  for (const status of ["assigned", "blocked"] as const) {
    const card = board.columns[status].cards[0]!;
    expect(card.motion.key).toBe("stopped");
    expect(cardHasLiveWork(card)).toBe(false);
  }
});


test("holds and provisioning use one motion in cards, headers and the Overview filter", () => {
  const hold = { kind: "operator" as const, note: "Choose what to publish", since: "2026-10-02T09:00:00.000Z", by: "agent" as const };
  const tasks = [task("t901", "blocked", [], { hold }), task("t902", "assigned"), task("t903", "blocked", [], { hold: { ...hold, kind: "worker" } })];
  const lane = buildingLane("provisioning-lane", "t902", { startedAt: "2026-10-02T09:00:00.000Z" });
  lane.state = "provisioning";
  const board = model(tasks, [], { pipelines: [lane] });
  expect(board.columns.blocked.needsYou).toBe(1);
  /* A provisioning lane has no agent yet: its card moves as working, and the
     agent counts wait for the conversation it starts. */
  expect(board.columns.assigned.cards[0]!.motion.key).toBe("working");
  expect(board.columns.assigned.working).toBe(0);
  expect(board.totals.working).toBe(0);
  const live = [...board.columns.assigned.cards, ...board.columns.blocked.cards].filter(cardHasLiveWork);
  expect(live.map(card => card.task!.id).sort()).toEqual(["t901", "t902"]);
  expect(board.columns.blocked.cards.find(card => card.task!.id === "t903")?.motion.key).toBe("waiting");
});

test("reason filters expose represented categories and narrow cards without changing counts", () => {
  const since = "2026-10-02T09:00:00.000Z";
  const cards = [
    task("queued-reason", "blocked", [], { hold: { kind: "worker", note: "After capacity frees", since, by: "operator" } }),
    task("waiting-reason", "blocked", [], { hold: { kind: "pr", ref: "123", note: "After merge", since, by: "operator" } }),
    task("postponed-reason", "blocked", [], { hold: { kind: "postponed", note: "After checks", since, until: "2026-10-04T09:00:00.000Z", by: "operator" } }),
    task("bare-reason", "blocked"),
    task("operator-reason", "blocked", [], { hold: { kind: "operator", note: "Choose a plan", since, by: "operator" } }),
  ];
  const all = model(cards, []);
  expect(new Set(all.columns.blocked.cards.flatMap(card => taskReasonFiltersOfCard(card))).size).toBe(5);
  expect(all.columns.blocked.noReason).toBe(1);
  const narrowed = model(cards, [], { reasonFilter: "queued" });
  expect(narrowed.columns.blocked.shown.map(card => card.task?.id)).toEqual(["queued-reason"]);
  expect(narrowed.columns.blocked.cards).toHaveLength(5);
  expect(narrowed.columns.blocked.noReason).toBe(all.columns.blocked.noReason);
});

test("step pipeline references derive motion and group the remaining reasons", () => {
  const held = { kind: "worker" as const, note: "When capacity is free", since: "2026-10-02T09:00:00.000Z", by: "agent" as const };
  const t = task("step-task", "assigned", [], { steps: [
    { id: "done", text: "Fixed cause", state: "done" },
    { id: "live", text: "Ship fix", state: "open", ref: "step-lane" },
    { id: "queued", text: "Remaining cause", state: "open", hold: held },
  ] });
  const lane = buildingLane("step-lane", t.id, { startedAt: "2026-10-02T09:00:00.000Z" });
  const card = model([t], [], { pipelines: [lane] }).columns.assigned.cards[0]!;
  expect(card.motion.key).toBe("working");
  expect(card.stepSummary).toMatchObject({ done: 1, total: 3, open: 2, working: 1, needsYou: 0, reasons: [{ kind: "queued", note: "When capacity is free", count: 1 }] });
  expect(taskReasonFiltersOfCard(card)).toContain("queued");
  expect(taskReasonFiltersOfCard(card)).not.toContain("no-reason");

  const allWorking = task("all-working", "assigned", [], { steps: [
    { id: "one", text: "One", state: "open", ref: "all-working-lane", hold: held },
    { id: "two", text: "Two", state: "open", ref: "all-working-lane", hold: held },
  ] });
  const workingLane = buildingLane("all-working-lane", allWorking.id, { startedAt: "2026-10-02T09:00:00.000Z" });
  const workingCard = model([allWorking], [], { pipelines: [workingLane] }).columns.assigned.cards[0]!;
  expect(workingCard.stepSummary).toMatchObject({ working: 2, reasons: [] });
  expect(taskReasonFiltersOfCard(workingCard)).not.toContain("queued");
  expect(taskReasonFiltersOfCard(workingCard)).not.toContain("no-reason");
  const pausedTask = task("paused-step-task", "assigned", [], { steps: [{ id: "pause", text: "Wait for review", state: "open", ref: "paused-step-lane" }] });
  const paused = buildingLane("paused-step-lane", pausedTask.id, { startedAt: "2026-10-02T09:00:00.000Z" });
  paused.state = "paused";
  paused.pausedAt = "2026-10-02T09:30:00.000Z";
  const pausedCard = model([pausedTask], [], { pipelines: [paused] }).columns.assigned.cards[0]!;
  expect(pausedCard.motion).toMatchObject({ key: "waiting", reason: "paused", since: paused.pausedAt });
});


test("zero-member in-flight and step work move as working and agree in header, column and Overview totals", () => {
  const t = task("t904", "assigned", [], { steps: [{ id: "live", text: "Run the cause", state: "open", ref: "step-work" }] });
  const stepLane = buildingLane("step-work", t.id, { startedAt: iso(NOW - 60) });
  const inFlight = task("t905", "assigned");
  const inFlightLane = buildingLane("in-flight", inFlight.id, { startedAt: iso(NOW - 60) });
  for (const [entry, lane] of [[t, stepLane], [inFlight, inFlightLane]] as const) {
    const board = model([entry], [], { pipelines: [lane], cardFilter: cardHasLiveWork });
    expect(board.columns.assigned.cards[0]!.members).toHaveLength(0);
    expect(board.columns.assigned.cards[0]!.motion.key).toBe("working");
    /* No transcript is loaded, so no agent is counted working anywhere. */
    expect(board.totals.working).toBe(0);
    expect(board.columns.assigned.working).toBe(0);
    expect(board.columns.assigned.shown).toHaveLength(1);
  }
});

test("a step operator hold keeps its note, age and needs-you total, and stands first in its column", () => {
  const hold = { kind: "operator" as const, note: "Choose release A or B", since: iso(NOW - 1200), by: "agent" as const };
  const board = model([task("t906", "blocked", [], { updatedAt: iso(NOW - 10) }), task("t907", "blocked", [], { updatedAt: iso(NOW - 20), steps: [{ id: "ask", text: "Choose release", state: "open", hold }] })], []);
  /* The question stands above the task edited last. */
  expect(board.columns.blocked.cards.map((entry) => entry.task!.id)).toEqual(["t907", "t906"]);
  const card = board.columns.blocked.cards[0]!;
  expect(card.task?.id).toBe("t907");
  expect(card.motion).toMatchObject({ key: "needs-you", reason: hold, since: hold.since });
  expect(card.stepSummary?.needsYou).toBe(1);
  expect(board.columns.blocked.needsYou).toBe(1);
  expect(board.totals.needsYou).toBe(1);
});


test("hidden provisioning work keeps its motion outside visible columns with zero working agents", () => {
  const hidden = task("t908", "assigned", [], { groupHidden: { at: iso(NOW), by: "operator", admitted: [] } });
  const lane = buildingLane("hidden-provisioning", hidden.id, { startedAt: iso(NOW - 60) });
  lane.state = "provisioning";
  const board = model([hidden], [], { pipelines: [lane] });
  expect(board.hiddenGroups).toHaveLength(1);
  expect(board.hiddenGroups[0]!.members).toHaveLength(0);
  expect(board.hiddenGroups[0]!.motion.key).toBe("working");
  expect(board.totals.working).toBe(0);
  expect(board.columns.assigned.working).toBe(0);
  expect(board.columns.assigned.shown).toHaveLength(0);
});

test("a hidden group's working agent remains in the header but outside the visible columns", () => {
  const agent = file(908, { activity: "live", proc: "running", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } });
  const hidden = task("t908", "assigned", [agent.path], { groupHidden: { at: iso(NOW), by: "operator", admitted: [agent.conversationId!] } });
  const board = model([hidden], [agent]);
  expect(board.hiddenGroups).toHaveLength(1);
  expect(board.hiddenGroups[0]!.motion.key).toBe("working");
  expect(board.totals.working).toBe(1);
  expect(board.columns.assigned.working).toBe(0);
  expect(board.columns.assigned.shown).toHaveLength(0);
});

test("operator-held steps retain attention across paused and running references", () => {
  const hold = { kind: "operator" as const, note: "Choose release A or B", since: iso(NOW - 1200), by: "agent" as const };
  for (const state of ["paused", "running"] as const) {
    const entry = task("t910", "blocked", [], { steps: [{ id: "ask", text: "Choose release", state: "open", ref: "held-step", hold }] });
    const lane = buildingLane("held-step", entry.id, { startedAt: iso(NOW - 600) });
    lane.state = state;
    lane.pausedAt = iso(NOW - 300);
    const board = model([task("t909", "blocked"), entry], [], { pipelines: [lane] });
    const card = board.columns.blocked.cards[0]!;
    expect(card.task?.id).toBe(entry.id);
    expect(card.motion).toMatchObject({ key: "needs-you", reason: hold, since: hold.since });
    expect(card.stepSummary).toMatchObject({ open: 1, needsYou: 1, working: 0 });
    expect(board.columns.blocked.needsYou).toBe(1);
    expect(board.totals.needsYou).toBe(1);
    const phone = buildPhoneKanban({ model: board });
    expect(phone.columns.blocked.needsYou).toBe(1);
    expect(phone.columns.blocked.pinned).toHaveLength(1);
    expect(phone.columns.blocked.pinned[0]!.card.id).toBe(card.id);
  }
});

test("terminal steps do not manufacture work while passed stages await publication", () => {
  for (const state of ["done", "dropped", "open"] as const) {
    const entry = task("t911", "done", [], { steps: [{ id: "publish", text: "Publish the fix", state, ref: "unpublished" }] });
    const lane = buildingLane("unpublished", entry.id, { startedAt: iso(NOW - 600) });
    lane.cursor!.state = "committing";
    Object.assign(lane.runs[0]!.attempts[0]!, { state: "passed", verdict: "pass", completedAt: iso(NOW - 60) });
    const board = model([entry], [], { pipelines: [lane], cardFilter: cardHasLiveWork });
    const card = board.columns.done.cards[0]!;
    expect(card.members).toHaveLength(0);
    expect(card.pipelines[0]!.chips.map(chip => chip.state)).toEqual(["passed", "pending"]);
    expect(card.motion).toMatchObject(state === "open" ? { key: "waiting", reason: "publishing" } : { key: "done", reason: null });
    /* A passed stage awaiting publication runs no agent turn. */
    expect(board.totals.working).toBe(0);
    expect(board.columns.done.working).toBe(0);
    expect(board.columns.done.shown).toHaveLength(state === "open" ? 1 : 0);
    expect(card.stepSummary).toMatchObject({ open: state === "open" ? 1 : 0, working: state === "open" ? 1 : 0 });
  }
});

test("known overdue task and step holds stay postponed; unknown reasons agree with counters", () => {
  const hold = { kind: "postponed" as const, note: "After the acceptance window", since: iso(NOW - 1200), until: iso(NOW - 60), by: "operator" as const };
  const rows = [
    task("t912", "blocked", [], { hold }),
    task("t913", "blocked", [], { steps: [{ id: "later", text: "Run the check", state: "open", hold }] }),
    task("t914", "blocked"),
    task("t915", "blocked", [], { hold: { ...hold, kind: "unstated" } }),
    task("t916", "blocked", [], { steps: [{ id: "bare", text: "Run the check", state: "open" }] }),
    task("t917", "blocked", [], { steps: [{ id: "unknown", text: "Run the check", state: "open", hold: { ...hold, kind: "unstated" } }] }),
  ];
  const board = model(rows, []);
  for (const id of ["t912", "t913"]) {
    const card = board.columns.blocked.cards.find(card => card.task?.id === id)!;
    expect(card.motion).toMatchObject({ key: "stopped", reason: hold, due: true });
    expect(taskReasonFiltersOfCard(card)).toEqual(["postponed"]);
  }
  expect(model(rows, [], { reasonFilter: "postponed" }).columns.blocked.shown.map(card => card.task?.id).sort()).toEqual(["t912", "t913"]);
  const unknown = model(rows, [], { reasonFilter: "no-reason" }).columns.blocked;
  expect(unknown.shown.map(card => card.task?.id).sort()).toEqual(["t914", "t915", "t916", "t917"]);
  expect(unknown.noReason).toBe(unknown.shown.length);
  expect(board.columns.blocked.noReason).toBe(4);
});


const malformedChecklists: Array<[string, unknown]> = [
  ["string", "invalid extension"], ["number", 7], ["boolean", true],
  ["null", null], ["object", { id: "item" }], ["empty array", []],
  ["null entry", [null]], ["primitive entries", ["bad", 4, false]],
  ["array entry", [[]]], ["missing fields", [{}]],
  ["invalid state", [{ id: "item", text: "Item", state: "invalid" }]],
  ["array state", [{ id: "item", text: "Item", state: ["open"] }]],
  ["object state", [{ id: "item", text: "Item", state: { toString: null } }]],
];

test.each(malformedChecklists)("persisted %s checklist retains its task and projects safely on desktop and phone", (_shape, steps) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-checklist-read-"));
  const file = path.join(directory, "tasks.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...task("t930", "blocked"), steps }] }));
    // First read imports legacy JSON; the second reads the SQLite collection.
    for (let read = 0; read < 2; read++) {
      const rows = loadTasks(file);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe("t930");
      const board = model(rows, []);
      expect(rows[0]!.steps).toBeUndefined();
      expect(board.columns.blocked.cards).toHaveLength(1);
      expect(board.columns.blocked.cards[0]!.stepSummary).toBeNull();
      const phone = buildPhoneKanban({ model: board });
      expect(phone.columns.blocked.cards).toHaveLength(1);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a mixed persisted checklist keeps valid entries through both board projections", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-checklist-read-"));
  const file = path.join(directory, "tasks.json");
  const valid: NonNullable<BoardTask["steps"]> = [{ id: "done", text: "Fixed cause", state: "done" }, { id: "open", text: "Remaining cause", state: "open" }];
  try {
    fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...task("t931", "blocked"), steps: [null, valid[0], {}, "bad", valid[1]] }] }));
    for (let read = 0; read < 2; read++) {
      const rows = loadTasks(file);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.steps).toEqual(valid);
      const board = model(rows, []);
      expect(board.columns.blocked.cards[0]!.stepSummary).toMatchObject({ done: 1, total: 2, open: 1 });
      const phone = buildPhoneKanban({ model: board });
      expect(phone.columns.blocked.cards[0]!.card.stepSummary).toMatchObject({ done: 1, total: 2, open: 1 });
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});


test("a waiting prototype counts once in needs-you and clears after the choice", () => {
  const review = { latestReviewId: "pr_round", waitingReviewId: "pr_round", title: "Layout", rounds: 1, createdAt: "2026-10-01T00:00:00Z" };
  const waiting = model([task("prototype", "inbox", [], { prototypeReview: review })], []);
  expect(waiting.totals.needsYou).toBe(1);
  expect(waiting.columns.inbox.needsYou).toBe(1);
  const decided = model([task("prototype", "inbox", [], { prototypeReview: { ...review, waitingReviewId: null } })], []);
  expect(decided.totals.needsYou).toBe(0);
});


test("a cleared prototype round raises no needs-you count while its choice stays open", () => {
  const review = { latestReviewId: "round-a", waitingReviewId: "round-a", title: "Layout", rounds: 1, createdAt: "2026-10-01T00:00:00Z", waitingDismissal: { at: "2026-10-02T00:00:00Z", by: { kind: "operator" as const } } };
  expect(model([task("prototype", "inbox", [], { prototypeReview: review })], []).totals.needsYou).toBe(0);
  expect(review.waitingReviewId).toBe("round-a");
});


test("finished lanes leave In progress and dead asks stop counting on desktop and phone", () => {
  const at = new Date((NOW - 7 * 86400) * 1000).toISOString();
  const endedAt = new Date((NOW - 6 * 86400) * 1000).toISOString();
  const dead = file(900, { proc: "killed", mtime: NOW - 7 * 86400, pendingPermission: { id: "old-permission", since: at, tool: "Bash", command: "make" } as FileEntry["pendingPermission"], lastTurn: { startedAt: Date.parse(at), endedAt: null } });
  const owned = task("900", "assigned", [dead.path], { createdAt: at, updatedAt: at });
  const lane = { id: "ended", project: "fixture", state: "completed", closedAt: endedAt, createdAt: at, task: "Finished lane", taskIds: [owned.id], stages: [], runs: [
    { stageId: "review", attempts: [{ n: 1, state: "needs_decision", effectiveRole: { roleId: "reviewer", engine: "codex" }, conversationId: dead.conversationId, agentPath: dead.path, startedAt: at, completedAt: endedAt }] },
  ] } as unknown as Pipeline;
  const board = model([owned], [dead], { pipelines: [lane] });
  expect(board.columns.assigned.cards).toHaveLength(0);
  expect(board.columns.inbox.cards).toHaveLength(1);
  expect(board.columns.inbox.cards[0]!.needsYou).toBe(false);
  expect(board.columns.inbox.working).toBe(0);
  const phone = buildPhoneKanban({ model: board });
  expect(phone.columns.assigned.count).toBe(0);
  expect(phone.columns.inbox.needsYou).toBe(0);
  const done = model([{ ...owned, status: "done", doneAt: endedAt }], [dead], { pipelines: [lane] });
  expect(done.columns.assigned.cards).toHaveLength(0);
});


test("a warm unchanged host-gone row loses its working count at the grace deadline", () => {
  const dead = file(901, { proc: null, activity: "live", activityReason: "structured_spawn_host_gone_turn_open", mtime: NOW - 15, lastTurn: { startedAt: (NOW - 90) * 1000, endedAt: null } });
  const owned = task("901", "assigned", [dead.path]);
  const projection = projectTaskWorkflows([owned], [], [], [dead]);
  const input = { files: [dead], tasks: [owned], pipelines: [], projection, bands: buildTaskBands(layout([dead]), { tasks: [owned], projection, untitled: "Work" }), now: NOW };
  const build = createKanbanModel();
  expect(build(input).columns.assigned.working).toBe(1);
  const later = { ...input, now: NOW + 60 };
  expect(build(later)).toEqual(buildKanbanModel(later));
  expect(build(later).columns.assigned.working).toBe(0);
});

test("the chart's group is the kanban's own working count, then the operator's queue, then the board's three-day span", () => {
  const nowMs = 1_800_000_000_000;
  const span = 3 * 24 * 60 * 60 * 1000;
  const card = (working: number, motion: string, workingSinceMs: number | null, lastAgentWorkAtMs: number) =>
    ({ working, motion: { key: motion }, workingSinceMs, lastAgentWorkAtMs }) as unknown as KanbanCard;
  expect(timelineGroup(card(2, "working", nowMs - 1000, nowMs - 1000), nowMs)).toBe("working");
  // A live agent keeps the card on top even while it also waits for the operator.
  expect(timelineGroup(card(1, "needs-you", nowMs - 1000, nowMs), nowMs)).toBe("working");
  // A stage in the cloud works without an agent on this machine.
  expect(timelineGroup({ ...card(0, "stopped", null, 0), cloud: true }, nowMs)).toBe("working");
  // The operator's queue stays his however long it has stood.
  expect(timelineGroup(card(0, "needs-you", null, nowMs - 30 * span), nowMs)).toBe("needs-you");
  // Work in flight without a live agent (a lane between turns) stands, recently.
  expect(timelineGroup(card(0, "working", nowMs - 5000, 0), nowMs)).toBe("still");
  expect(timelineGroup(card(0, "stopped", null, nowMs - span + 1), nowMs)).toBe("still");
  expect(timelineGroup(card(0, "stopped", null, nowMs - span), nowMs)).toBe("still");
  expect(timelineGroup(card(0, "stopped", null, nowMs - span - 1), nowMs)).toBe("still-long");
  expect(timelineGroup(card(0, "waiting", null, 0), nowMs)).toBe("still-long");
});

test("linked Waiting counts only operator requests on desktop, phone and Overview", () => {
  const local = task("local", "blocked", [], { machine: "here", hold: {
    kind: "operator", note: "Choose a release", since: "2026-10-02T09:00:00.000Z", by: "agent",
  } });
  const remote = { ...task("remote", "blocked"), machine: "away", runsHere: false };
  const request = { ...remote, id: "request", operatorWait: true as const };
  const tasks = [local, remote, request];
  const board = model(tasks, []);
  const ids = (cards: readonly KanbanCard[]) => cards.map(card => card.task!.id).sort();
  expect(ids(board.columns.blocked.cards)).toEqual(["local", "request"]);
  expect(board.columns.blocked.needsYou).toBe(2);
  expect(board.columns.blocked.noReason).toBe(0);
  expect(board.totals.needsYou).toBe(2);
  expect(board.columns.inbox.cards[0]?.task).toBe(remote);
  expect(remote.status).toBe("blocked");
  const assigned = { ...remote, cloudStarts: [{ key: "attempt", from: "inbox" as const }] };
  expect(model([assigned], []).columns.assigned.cards[0]?.task).toBe(assigned);
  expect(model([{ ...remote, hold: local.hold }], []).totals.needsYou).toBe(0);
  const overview = model(tasks, [], { cardFilter: cardHasLiveWork });
  expect(ids(overview.columns.blocked.shown)).toEqual(["local", "request"]);
  expect(overview.columns.inbox.shown).toHaveLength(0);
  const phone = buildPhoneKanban({ model: board });
  expect(phone.columns.blocked.count).toBe(2);
  expect(phone.columns.blocked.needsYou).toBe(2);
  expect(phone.columns.inbox.count).toBe(1);
  expect(phone.columns.inbox.cards[0]?.card.task?.machine).toBe("away");
});

test("a known live open turn stops at ten minutes, with the time of its last record", () => {
  const read = (extra: Partial<FileEntry>) => {
    const member = file(1, { proc: "running", activity: "live", mtime: NOW - 600,
      lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null }, ...extra });
    return model([task("one", "assigned", [member.path])], [member]).columns.assigned.cards[0]!.motion;
  };
  expect(read({})).toMatchObject({ key: "stopped", reason: "silent", since: new Date((NOW - 600) * 1000).toISOString() });
  expect(read({ mtime: NOW - 599 }).key).toBe("working");
  expect(read({ proc: null }).reason).not.toBe("silent");
  expect(read({ proc: "done" }).reason).not.toBe("silent");
  expect(read({ lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 650) * 1000 } }).reason).not.toBe("silent");
});

test("the clock stops a folded stage and a transcript write wakes the cached card", () => {
  const agent = file(807, { proc: "running", activity: "live", mtime: NOW - 599,
    lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: null } });
  const tasks = [task("one", "assigned")];
  const lane = buildingLane("lane", "one", { conversationId: agent.conversationId, agentPath: agent.path, startedAt: iso(NOW - 900) });
  const pipelines = [lane], files = [agent];
  const projection = projectTaskWorkflows(tasks, pipelines, [], files);
  const bands = buildTaskBands(layout([]), { tasks, projection, untitled: "Untitled", deferDoneVisibility: true });
  const build = createKanbanModel();
  const view = { tasks, files, pipelines, projection, bands, now: NOW };
  const read = (now: number, rows = files) => build({ ...view, files: rows, now }).columns.assigned.cards[0]!;
  expect(read(NOW).motion.key).toBe("working");
  expect(read(NOW + 1).motion.reason).toBe("silent");
  expect(read(NOW + 1).stageProgress).toEqual({ passed: 0, total: 2 });
  expect(read(NOW + 1, [{ ...agent, mtime: NOW }]).motion.key).toBe("working");
  expect(model(tasks, [{ ...agent, mtime: NOW - 720 }], { pipelines: [{ ...lane, state: "paused" }] }).columns.assigned.cards[0]!.motion.reason).not.toBe("silent");
});
