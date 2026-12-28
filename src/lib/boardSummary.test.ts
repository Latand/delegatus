import { expect, test } from "bun:test";

import { buildNeedsYouQueue } from "@/components/attention/attentionQueue";
import { KANBAN_STATUSES, buildKanbanModel, type KanbanModel } from "@/components/kanban/kanbanModel";
import { stageIdentity } from "@/components/kanban/stageIdentity";
import { taskChronology } from "@/components/kanban/taskChronologyModel";
import { conversationTaskId, conversationTaskIndex } from "@/components/feed/fileGrant";
import { laneAnswerDelivery, laneQuestion } from "@/components/pipelines/laneQuestion";
import { pipelineLinkedTasks, stageAccess, stageAgentRowModel, stageOverrideBody } from "@/components/pipelines/pipelineModel";
import type { SchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands } from "@/components/scheme/taskBands";
import { projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";
import { createFilesClientCache } from "@/hooks/useFiles";
import { seatAgendaAsks } from "@/lib/attention/seatAgenda";
import { projectTaskTimelines } from "@/lib/board/taskTimeline";

import { BoardEncoder } from "./boardEncoding";
import { BOARD_TEXT_CLIP, boardSummary, boardSummaryLanes, clipText, type BoardSummaryInput } from "./boardSummary";
import type { Flow } from "./flows/types";
import { laneStopKind } from "./pipelines/laneStop";
import { renderStagePrompt } from "./pipelines/prompts";
import type { Pipeline } from "./pipelines/types";
import type { PrototypeReviewNotice } from "./prototypeReview/types";
import { DONE_TASK_BOARD_RETENTION_MS } from "./tasks/boardVisibility";
import { admissionSnapshot, type SeatRefs } from "./tasks/groupHide";
import type { BoardTask, TaskAssignment } from "./tasks/types";
import type { FileEntry } from "./types";

/* A synthetic corpus with every inclusion rule of the board summary and its
   negative (docs/design/board-cold-load-summary.md). Ids, order and clocks
   are fixed. */

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const NOW = NOW_MS / 1000;
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const LONG = "Long agent text. ".repeat(120);

function file(index: number, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path: `/fixture/conversation-${index}.jsonl`, conversationId: `conversation_fixture_${index}`, title: `Conversation ${index}`,
    project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 600, size: 100,
    activity: "idle", proc: null, pid: null, parent: null, model: null, pendingQuestion: null, waitingInput: null, name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}

function row(key: string, extra: Partial<TaskAssignment> = {}): TaskAssignment {
  return { path: `/elsewhere/${key}.jsonl`, conversationId: `conversation_${key}`, panePid: null, state: "linked", error: null, at: "2026-11-01T10:00:00.000Z", ...extra };
}

function task(id: string, status: BoardTask["status"], assignments: TaskAssignment[], extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project: "fixture", text: `Task ${id}\nWhat ${id} is about`, status, placement: "unplaced", assignments,
    createdAt: "2026-11-01T09:00:00.000Z", updatedAt: "2026-11-01T09:00:00.000Z",
    revision: `task-v1:00000000-0000-4000-8000-${String(id.length).padStart(12, "0")}`,
    ...(status === "done" ? { doneAt: iso(NOW_MS - 10 * DAY), doneAdmissions: admissionSnapshot(assignments) } : {}),
    ...extra,
  } as BoardTask;
}

const files = [
  file(0),
  file(1),
  file(2),
  /* Asked for a decision an hour ago: after the expiry of task «asked». */
  file(3, { pendingQuestion: { kind: "question", toolUseId: "tool-ask", transcriptPath: "/fixture/conversation-3.jsonl", pid: 4103,
    askedAt: iso(NOW_MS - 60 * 60 * 1000), questions: [{ question: "Which one?", header: "Pick", multiSelect: false, options: [] }] } }),
  file(4),
];
const seat: SeatRefs = { conversationIds: ["conversation_seat"], paths: [], previous: { conversationIds: [], paths: [] } };

const manyRows = Array.from({ length: 30 }, (_, index) => row(`old-${index}`, { at: iso(NOW_MS - (40 - index) * DAY) }));
const tasks: BoardTask[] = [
  task("open", "blocked", [row("live", { path: files[0]!.path, conversationId: files[0]!.conversationId, state: "delivered", at: iso(NOW_MS - DAY) }), ...manyRows, row("old-3")], {
    details: "Agent context for the open task.", note: { text: "Waiting on the held task", author: { kind: "operator" }, updatedAt: iso(NOW_MS - DAY) },
    summary: { headline: "Outcome", text: LONG, author: { kind: "operator" }, updatedAt: iso(NOW_MS - DAY) },
    hold: { kind: "task", ref: "held", note: "Waits for the held task", since: iso(NOW_MS - DAY), by: "operator" },
    sync: { s: { text: "2026-11-01T10:00:00.000Z" }, o: "0a1b2c3d" }, dueAt: iso(NOW_MS + DAY),
    dueHistory: { firstAt: iso(NOW_MS - 2 * DAY), slips: 2 },
  }),
  task("inbox", "inbox", [], { details: LONG }),
  task("recent", "done", [row("recent", { path: files[1]!.path, conversationId: files[1]!.conversationId, state: "delivered" })], { doneAt: iso(NOW_MS - DAY) }),
  task("expired", "done", [row("expired-a"), row("expired-b")]),
  task("admitted", "done", [row("admitted-a")], { doneAdmissions: [] }),
  task("asked", "done", [row("asked", { path: files[3]!.path, conversationId: files[3]!.conversationId, state: "delivered" })]),
  task("seat", "done", [row("seat", { conversationId: "conversation_seat", path: "/seat/seat.jsonl", state: "delivered" })]),
  task("lane-bound", "done", [row("lane-bound")]),
  task("held", "done", [row("held")]),
  task("noticed", "done", [row("noticed")]),
  task("old-lane", "done", [row("old-lane")]),
];

const role = { roleId: "builder", engine: "codex", model: "model", effort: "high", access: "read-write", promptScaffold: "Stage scaffold. ".repeat(200) };
function attempt(n: number, state: string, extra: Record<string, unknown> = {}) {
  return {
    n, state, conversationId: `conversation_attempt_${n}_${state}`, agentPath: `/fixture/attempt-${n}-${state}.jsonl`, launchId: `launch-${n}-${state}`,
    sessionId: null, paneId: null, input: LONG, output: LONG, historical: false, flowId: null, activatedBy: null, error: null,
    startedAt: iso(NOW_MS - (5 - n) * 60 * 60 * 1000), completedAt: state === "running" ? null : iso(NOW_MS - (4 - n) * 60 * 60 * 1000),
    effectiveRole: { ...role, promptScaffold: "Frozen scaffold. ".repeat(400) },
    definition: { prompt: LONG, runtime: { engine: "codex" }, role: { roleId: "builder" } },
    accounting: { spans: [{ text: LONG }] },
    verdict: state === "failed" ? { status: "fail", findings: [LONG, "Second finding"] } : null,
    report: state === "failed" || state === "needs_decision" ? { seq: n, at: iso(NOW_MS - DAY), actor: { kind: "operator" }, verdict: { status: state === "failed" ? "fail" : "needs_decision", findings: [LONG] },
      summary: LONG, result: "Visible result", taskSummary: { headline: "Outcome", text: LONG }, provenance: {}, calls: 1 } : null,
    ...extra,
  };
}
function lane(id: string, state: Pipeline["state"], taskIds: string[], extra: Partial<Pipeline> = {}): Pipeline {
  return {
    id, project: "fixture", task: `Lane ${id}`, taskIds, spec: LONG, branch: `pipeline/${id}`, state, stateDetail: null,
    cursor: state === "running" ? { stageId: "build", input: LONG, state: "running", activatedBy: null } : null,
    stages: [{ id: "build", kind: "run", prompt: "Editable prompt", next: "review", effectiveRole: role }, { id: "review", kind: "run", prompt: "Review prompt", next: null, effectiveRole: role }],
    runs: [
      { stageId: "build", attempts: [attempt(1, "failed"), attempt(2, "failed"), attempt(3, state === "running" ? "running" : "passed")] },
      { stageId: "review", attempts: state === "needs_decision" ? [attempt(1, "needs_decision")] : [] },
    ],
    stageReports: [1, 2, 3].map(seq => ({ seq, at: iso(NOW_MS - DAY), actor: { kind: "operator" }, stageId: "build", attempt: seq, status: "fail", findings: 1, replaces: null, summary: LONG })),
    decisionAnswers: [{ clientRequestId: `answer-${id}`, expectedRevision: "r", stageId: "review", attempt: 1, nextAttempt: 2, question: LONG, answer: "Go", actor: { kind: "operator" }, at: iso(NOW_MS - 2 * DAY) }],
    delivery: { target: { repository: "fixture/repo", branch: `pipeline/${id}`, pr: null, remote: "origin" }, disposition: "owner", publish: "enabled", ownerId: "owner", epoch: 1, active: true, journal: [{ at: iso(NOW_MS - DAY), kind: "claim", ownerId: "owner", epoch: 1, conversationId: null, reason: LONG }], operation: { id: "publication-1", epoch: 1, sha: "a".repeat(40), state: "pending", result: { ok: false, error: LONG } } },
    createdAt: iso(NOW_MS - 20 * DAY), closedAt: state === "completed" ? iso(NOW_MS - DAY) : null,
    ...extra,
  } as unknown as Pipeline;
}
const pipelines: Pipeline[] = [
  lane("running", "running", ["open", "lane-bound"]),
  lane("recent-done", "completed", ["recent"]),
  lane("old-done", "completed", ["old-lane"], { closedAt: iso(NOW_MS - 10 * DAY) }),
  lane("parked", "needs_decision", ["open"]),
];
const notices = [{ id: "notice-1", project: "fixture", taskId: "noticed" }] as unknown as PrototypeReviewNotice[];
const flows: Flow[] = [];

function input(extra: Partial<BoardSummaryInput> = {}): BoardSummaryInput {
  return {
    now: NOW_MS, files, tasks, flows, pipelines, seat, notices,
    revisionOf: id => `revision-${id}`,
    launchRoutes: { "spawn:launch-a": "conversation_alias_0", "spawn:launch-b": "conversation_unknown" },
    conversationAliases: { conversation_alias_0: files[0]!.conversationId! },
    ...extra,
  };
}

function layout(entries: readonly FileEntry[]): SchemeLayout {
  const nodes = entries.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  return { nodes, groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])), width: entries.length * 648, height: 880 } as unknown as SchemeLayout;
}

function board(rows: readonly BoardTask[], lanes: readonly Pipeline[], now: number): KanbanModel {
  const projection = projectTaskWorkflows([...rows], [...lanes], [], [...files]);
  const bands = buildTaskBands(layout(files), { tasks: rows, projection, untitled: "Untitled task", deferDoneVisibility: true });
  return buildKanbanModel({ bands, tasks: rows, pipelines: lanes, projection, files, seat, now });
}

/* Fields only an opened card, sheet or editor reads. An opened surface reads
   the full task and lane first, so the summary may blank them: the agent
   details, the list of conversations not loaded here, stage prompts of a
   completed lane and prompt scaffolds. */
const OPENED_ONLY = new Set(["details", "notLoadedRefs", "prompt", "promptScaffold"]);

/** Records by identity: a lane by id, a task by id, a conversation by path. */
function stable(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (OPENED_ONLY.has(key)) return undefined;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if ("runs" in item && "stages" in item) return `lane:${(item as Pipeline).id}`;
      if ("assignments" in item && "placement" in item) return `task:${(item as BoardTask).id}`;
      if ("fmt" in item && "engine" in item && "path" in item) return `file:${(item as FileEntry).path}`;
    }
    return item;
  });
}

function boardDigest(model: KanbanModel) {
  const cards = [...KANBAN_STATUSES.flatMap(status => model.columns[status].cards), ...model.unlinked];
  return {
    cards: cards.map(card => stable({ ...card, task: card.task?.id ?? null })),
    hiddenGroups: model.hiddenGroups.map(card => card.id),
    resurfaced: model.resurfaced.map(entry => [entry.card.id, entry.reason.kind]),
    seatTasks: model.seatTasks.map(row => row.id),
  };
}

/** The tray's rows besides the cards: what a dropped task would change. */
const trayDigest = (model: KanbanModel) => ({ ...boardDigest(model), offBoard: model.offBoard.map(row => row.id) });

const ids = (rows: readonly { id: string }[]) => rows.map(entry => entry.id).sort();

test("the summary carries open tasks, recent finishes and every task a rule names, and counts the rest", () => {
  const summary = boardSummary(input());
  expect(ids(summary.tasks)).toEqual(["admitted", "asked", "held", "inbox", "lane-bound", "noticed", "open", "recent", "seat"]);
  expect(summary.boardWindow).toEqual({ retainedAt: iso(NOW_MS - DONE_TASK_BOARD_RETENTION_MS), textClip: BOARD_TEXT_CLIP, omitted: { fixture: { tasks: 2, set: expect.stringMatching(/^[0-9a-f]{16}$/) } } });
  // The window moves in whole hours, so an unchanged store rebuilds the same body.
  expect(boardSummary(input({ now: NOW_MS + 59 * 60 * 1000 }))).toEqual(summary);
  expect(boardSummary(input({ now: NOW_MS + 60 * 60 * 1000 })).boardWindow.retainedAt).toBe(iso(NOW_MS - DONE_TASK_BOARD_RETENTION_MS + 60 * 60 * 1000));
  expect(ids(summary.pipelines)).toEqual(["old-done", "parked", "recent-done", "running"]);
  // An alias-mapped route resolves to a carried conversation; the other cannot.
  expect(summary.launchRoutes).toEqual({ "spawn:launch-a": "conversation_alias_0" });
});

test("a project's omitted tasks carry a fingerprint that moves with their membership and revisions alone", () => {
  const old = (id: string, revision: string, project = "fixture") => ({ ...task(id, "done", [], { project, doneAt: iso(NOW_MS - 30 * DAY), updatedAt: iso(NOW_MS - 30 * DAY) }), revision }) as BoardTask;
  const omitted = (rows: BoardTask[]) => boardSummary(input({ tasks: rows, pipelines: [], notices: [], seat: null })).boardWindow.omitted;
  const base = omitted([old("one", "r1"), old("two", "r1"), old("far", "r1", "elsewhere")]);
  expect(base.fixture!.tasks).toBe(2);
  expect(omitted([old("far", "r1", "elsewhere"), old("two", "r1"), old("one", "r1")])).toEqual(base);
  // One task replaced by another at the same count, and one edited in place.
  for (const rows of [[old("one", "r1"), old("three", "r1")], [old("one", "r2"), old("two", "r1")]]) {
    const next = omitted([...rows, old("far", "r1", "elsewhere")]);
    expect(next.fixture!.tasks).toBe(2);
    expect(next.fixture!.set).not.toBe(base.fixture!.set);
    expect(next.elsewhere).toEqual(base.elsewhere!);
  }
});

test("without a readable seat record the seat's expired task is not kept for the seat", () => {
  expect(ids(boardSummary(input({ seat: null })).tasks)).not.toContain("seat");
});

test("a carried task retains its completed lane outside the window", () => {
  const named = tasks.map(row => row.id === "open" ? { ...row, hold: { ...row.hold!, ref: "old-lane" } } : row);
  const summary = boardSummary(input({ tasks: named }));
  expect(ids(summary.tasks)).toContain("old-lane");
  expect(ids(summary.pipelines)).toContain("old-done");
});

test("task rows keep card fields, the stored revision and the board's assignment answers", () => {
  const summary = boardSummary(input());
  const open = summary.tasks.find(row => row.id === "open")!;
  const stored = tasks.find(row => row.id === "open")!;
  expect(open).not.toHaveProperty("details");
  expect(open).not.toHaveProperty("sync");
  expect((open as { revision?: string }).revision).toBe((stored as { revision?: string }).revision);
  expect(open.dueHistory).toEqual(stored.dueHistory);
  expect(open.summary!.text).toBe(clipText(LONG));
  expect(open.summary!.text.length).toBe(BOARD_TEXT_CLIP);
  // The resolving row (also the newest) and the first row of the other signature stay.
  expect(open.assignments.map(entry => entry.conversationId)).toEqual([files[0]!.conversationId, "conversation_old-0"]);
  // 30 removed rows hold 29 identities: «old-3» appears twice.
  expect(open.omitted).toEqual({ details: true, assignments: 30, positions: [0, 1], recorded: 29, texts: true });
  const inbox = summary.tasks.find(row => row.id === "inbox")!;
  expect(inbox.omitted).toEqual({ details: true });
  // The stored rows are untouched.
  expect(stored.assignments).toHaveLength(32);
  expect(stored.details).toBe("Agent context for the open task.");
});

test("an expired task's admissions are filtered to its kept rows, so resurfacing compares like with like", () => {
  const rows = [row("a"), row("b"), row("c"), row("new", { at: iso(NOW_MS) })];
  const admitted = admissionSnapshot(rows.slice(0, 3));
  const source = task("resurfacing", "done", rows, { doneAdmissions: admitted });
  const projected = boardSummary(input({ tasks: [source] })).tasks[0]!;
  // The unadmitted row is kept; the rows it was compared against may go.
  expect(projected.assignments.some(entry => entry.conversationId === "conversation_new")).toBe(true);
  const keys = new Set(projected.assignments.flatMap(entry => [entry.conversationId, entry.path].filter(Boolean)));
  expect(projected.doneAdmissions!.every(key => keys.has(key))).toBe(true);
  expect(projected.doneAdmissions!.length).toBeLessThan(admitted.length);
});

test("lanes keep attempt skeletons, the latest report per stage and their stored revision", () => {
  const summary = boardSummary(input());
  const running = summary.pipelines.find(row => row.id === "running")!;
  // Frozen prompts, the specification and report prose are read with the lane.
  for (const row of summary.pipelines) {
    expect(row).not.toHaveProperty("spec");
    for (const stage of row.stages) {
      const frozen = row.state === "completed" || row.state === "closed" || row.runs.some(run => run.stageId === stage.id && run.attempts.length);
      expect(stage.prompt).toBe(frozen ? "" : pipelines.find(lane => lane.id === row.id)!.stages.find(full => full.id === stage.id)!.prompt);
    }
  }
  expect(running.boardRevision).toBe("revision-running");
  expect(running.omitted).toEqual({ texts: true });
  expect(running.stageProgress).toEqual({ passed: 0, total: 2 });
  expect(pipelines[0]!.stageProgress).toBeUndefined();
  expect(running.cursor!.input).toBeNull();
  expect(running.stages[0]!.effectiveRole!.promptScaffold).toBeNull();
  const [older, , latest] = running.runs[0]!.attempts;
  expect(older!.input).toBeNull();
  expect(older).not.toHaveProperty("accounting");
  expect(older!.definition).toEqual({ runtime: { engine: "codex" }, role: { roleId: "builder" } } as never);
  expect(older!.verdict!.findings).toEqual(["", ""]);
  expect(older!.report!.summary).toBeNull();
  expect(older!.report!.result).toBe("Visible result");
  expect(older!.report).not.toHaveProperty("taskSummary");
  expect(older!.report).not.toHaveProperty("provenance");
  expect(latest!.state).toBe("running");
  expect(running.stageReports!.map(entry => entry.seq)).toEqual([3]);
  // Empty text says there is one to read; null says the stage wrote none.
  expect(running.stageReports![0]!.summary).toBe("");
  const silent = boardSummaryLanes([], [{ ...pipelines[0]!, stageReports: [{ ...pipelines[0]!.stageReports![0]!, summary: null }] }]).pipelines[0]!;
  expect(silent.stageReports![0]!.summary).toBeNull();
  expect(running.delivery!.journal).toEqual([]);
  expect(running.delivery!.operation).toEqual({ id: "publication-1", epoch: 1, sha: "a".repeat(40), state: "pending" });
  expect(running.decisionAnswers![0]!.question.length).toBe(BOARD_TEXT_CLIP);
  // A question the lane asks keeps the author's whole text.
  const parked = summary.pipelines.find(row => row.id === "parked")!;
  expect(parked.runs[1]!.attempts[0]!.report!.summary).toBe(LONG);
  // The stored lanes are untouched.
  expect(pipelines[0]!.runs[0]!.attempts[0]!.input).toBe(LONG);
});

test("a passing visual check's frame list stays out of the summary and in the stored lane", () => {
  const verdict = { status: "pass", confidence: 0.9, findings: [LONG], frames: [{ path: "board.png", sha256: "a".repeat(64), width: 390, lang: "uk", theme: "light" }] };
  const passed = (n: number) => attempt(n, "passed", { verdict, report: { seq: n, at: iso(NOW_MS - DAY), actor: { kind: "operator" }, verdict, summary: "Checked", result: null, provenance: {}, calls: 1 } });
  const source = lane("critic", "running", ["open"], { runs: [{ stageId: "build", attempts: [passed(1), passed(2)] }] } as unknown as Partial<Pipeline>);
  const attempts = boardSummaryLanes([], [source]).pipelines[0]!.runs[0]!.attempts;
  expect(attempts).toHaveLength(2);
  for (const row of attempts) for (const kept of [row.verdict!, row.report!.verdict]) {
    expect(kept).toMatchObject({ status: "pass", confidence: 0.9 });
    expect(kept).not.toHaveProperty("frames");
  }
  expect(source.runs[0]!.attempts[0]!.verdict!.frames).toHaveLength(1);
});

test("stage previews use the revision-matched lane for the complete prompt", async () => {
  const source = pipelines[0]!;
  const projected = boardSummaryLanes([], [source]).pipelines[0]!;
  expect(stageAgentRowModel(projected, "build")).toEqual(stageAgentRowModel(source, "build"));
  expect(stageIdentity(projected, projected.stages[0]!)).toEqual(stageIdentity(source, source.stages[0]!));
  expect(stageAccess(projected, projected.stages[0]!)).toBe(stageAccess(source, source.stages[0]!));
  const cache = createFilesClientCache(async url => url.startsWith("/api/files")
    ? Response.json({ files: [], tasks: [], pipelines: [{ ...projected, boardRevision: "r1" }] })
    : Response.json({ pipeline: source, revision: "r1" }));
  try {
    await cache.revalidate();
    expect(await cache.readPipelineRecord(source.id)).toBe(true);
    const full = cache.read().pipelines[0]!;
    expect(full.stages).toEqual(source.stages);
    expect(full.spec).toBe(source.spec);
    expect(full.stageReports).toEqual(source.stageReports);
    expect(renderStagePrompt(full, full.stages[0]!, full.stages[0]!.effectiveRole, "Relay")).toBe(renderStagePrompt(source, source.stages[0]!, source.stages[0]!.effectiveRole, "Relay"));
    expect(full.runs[0]!.attempts[0]!.report).toEqual(source.runs[0]!.attempts[0]!.report);
  } finally { cache.dispose(); }
  const form = { prompt: "Changed", roleId: "", engine: "codex", model: "other", effort: "high" } as const;
  expect(stageOverrideBody(projected.stages[0]!, form)).toEqual(stageOverrideBody(source.stages[0]!, form));
});

for (const [label, clock] of [["now", NOW_MS], ["one minute after a carried finish leaves the window", NOW_MS + 2 * DAY + 60_000], ["four days later", NOW_MS + 4 * DAY]] as const) {
  test(`the board, needs-you, the seat agenda and the timeline read the same from the summary: ${label}`, () => {
    const summary = boardSummary(input());
    const now = clock / 1000;
    const full = board(tasks, pipelines, now);
    const projected = board(summary.tasks, summary.pipelines, now);
    expect(boardDigest(projected)).toEqual(boardDigest(full));
    expect(projected.offBoard.length + summary.boardWindow.omitted.fixture!.tasks).toBe(full.offBoard.length);

    const queue = (rows: readonly BoardTask[], lanes: readonly Pipeline[]) =>
      buildNeedsYouQueue(files, lanes, now, [], undefined, rows, notices, []).map(entry => stable(entry));
    expect(queue(summary.tasks, summary.pipelines)).toEqual(queue(tasks, pipelines));

    const agenda = (rows: readonly BoardTask[], lanes: readonly Pipeline[]) => seatAgendaAsks({ files, pipelines: lanes, tasks: rows }, now, "fixture");
    expect(agenda(summary.tasks, summary.pipelines)).toEqual(agenda(tasks, pipelines));

    const members = files.map(entry => ({ taskId: "open", file: entry }));
    const timeline = (rows: readonly BoardTask[], lanes: readonly Pipeline[]) => stable(projectTaskTimelines({ project: "fixture", tasks: rows, pipelines: lanes, members, nowMs: clock }));
    expect(timeline(summary.tasks, summary.pipelines)).toEqual(timeline(tasks, pipelines));
  });
}

test("each kept task is one the board would miss: dropping it changes what the board shows", () => {
  const summary = boardSummary(input());
  const full = trayDigest(board(summary.tasks, summary.pipelines, NOW));
  for (const id of ["admitted", "asked", "seat", "lane-bound", "held", "noticed", "recent", "open", "inbox"]) {
    const without = trayDigest(board(summary.tasks.filter(row => row.id !== id), summary.pipelines, NOW));
    expect({ id, same: stable(without) === stable(full) }).toEqual({ id, same: false });
  }
});

test("the summary survives v2 deltas and full resets in the files cache", async () => {
  const data = (lanes: Pipeline[]) => ({
    files: [], tasks: [{ id: "task", text: "Task", assignments: [] }],
    ...boardSummaryLanes([], lanes), readProjection: "board-summary",
  });
  const encoder = new BoardEncoder();
  const first = encoder.encode("summary", "epoch", data([pipelines[0]!]), 1);
  const updated = structuredClone(pipelines[0]!);
  updated.runs[0]!.attempts[2]!.error = "Updated error";
  const next = encoder.encode("summary", "epoch", data([updated]), 2);
  const full = (value: typeof first) => new Response(value.body, { headers: { ETag: value.etag, "x-llv-board-protocol": "2" } });
  const delta = (value: typeof first) => new Response(JSON.stringify({ deltas: [JSON.parse(value.delta!.body)] }), {
    headers: { ETag: value.etag, "x-llv-board-protocol": "2", "x-llv-files-delta-base": value.delta!.base },
  });
  const replies = [() => full(first), () => delta(next), () => full(next)];
  const cache = createFilesClientCache(async () => replies.shift()!());
  try {
    await cache.revalidate();
    expect(cache.read().pipelines).toEqual(data([pipelines[0]!]).pipelines);
    await cache.revalidate();
    expect(cache.read().pipelines).toEqual(data([updated]).pipelines);
    await cache.revalidate();
    expect(cache.certifiedGlobal()?.raw).toEqual(JSON.parse(next.body));
  } finally { cache.dispose(); }
});

test("pruned membership keeps the latest live row, ordinary work and new admissions", () => {
  const rows = [row("seat"), row("ordinary"), row("new"), row("live", { at: iso(NOW_MS - 5 * 3600000) }),
    row("failed", { at: iso(NOW_MS - 2 * 3600000), state: "failed" })];
  const hidden = task("mixed", "assigned", rows, {
    groupHidden: { by: "operator", at: iso(NOW_MS - DAY), admitted: admissionSnapshot(rows.filter(item => item !== rows[2])) },
  });
  const summary = boardSummary(input({ tasks: [hidden] }));
  expect(summary.tasks[0]!.assignments).toEqual(rows);
  expect(boardDigest(board(summary.tasks, [], NOW))).toEqual(boardDigest(board([hidden], [], NOW)));
});

test("expired owners, restored lanes and blocked merges keep their task relationships", () => {
  const linked = task("linked", "done", [row("fixture_0")]);
  const expired = ["restored", "blocked", "survivor"].map(id => task(id, "done", []));
  const lanes = expired.map(item => lane(item.id, "completed", [item.id], {
    closedAt: iso(NOW_MS - 8 * DAY), restored: item.id === "restored",
    ...(item.id === "blocked" ? { merge: { state: "blocked" } } : {}),
    ...(item.id === "survivor" ? { unconfirmedHosts: [{ stageId: "build", attempt: 1, conversationId: null,
      agentPath: null, paneId: null, operationId: null, detail: "Unconfirmed", at: iso(NOW_MS - DAY) }] } : {}),
  } as Partial<Pipeline>));
  const summary = boardSummary(input({ tasks: [linked, ...expired], pipelines: lanes }));
  expect(ids(summary.tasks)).toEqual(["blocked", "linked", "restored", "survivor"]);
  expect(ids(summary.pipelines)).toEqual(ids(lanes));
  expect(board(summary.tasks, [], NOW).unlinked.map(card => card.id)).toEqual(board([linked], [], NOW).unlinked.map(card => card.id));
});

test("the projected lane keeps each stage's newest report in journal order", () => {
  const entry = (seq: number, stageId: string, attemptN: number) => ({
    seq, at: iso(NOW_MS - DAY), actor: { kind: "operator" }, stageId, attempt: attemptN, status: "fail", findings: 0, replaces: null, summary: seq === 2 ? null : "text",
  });
  const source = lane("retry", "running", ["open"], { stageReports: [entry(1, "check", 1), entry(2, "repair", 1), entry(3, "check", 2)] as never });
  const projected = boardSummary(input({ pipelines: [source] })).pipelines[0]!;
  expect(projected.stageReports!.map(report => `${report.stageId}#${report.seq}`)).toEqual(["repair#2", "check#3"]);
  expect(projected.stageReports!.at(-1)).toMatchObject({ stageId: "check", seq: 3 });
});

test("a lane that names no task keeps the tasks its conversations link: carried rows stay, left-out tasks are named by project", () => {
  const origin = "/fixture/origin.jsonl";
  const started = (id: string, extra: Partial<BoardTask> = {}) =>
    task(id, "done", [], { source: { path: origin, ts: null, text: "", fingerprint: `source-${id}`, engine: "codex" }, ...extra } as Partial<BoardTask>);
  const between = (key: string, hours: number, extra: Partial<TaskAssignment> = {}) => row(key, { at: iso(NOW_MS - 20 * DAY + hours * 60 * 60 * 1000), ...extra });
  const rows = [
    // Finished long ago and left out: linked by where the lane started, by its conversation and by an attempt's transcript.
    started("sourced"),
    task("joined", "done", [row("joined", { conversationId: "conversation_origin" })]),
    task("attempted", "done", [row("attempted", { path: "/fixture/attempt-1-passed.jsonl" })]),
    started("elsewhere", { project: "other" }),
    // Open, with the lane's conversation between two other rows of the same kind.
    task("working", "assigned", [between("first", 0), between("origin", 1, { path: origin }), between("last", 2)]),
    task("unrelated", "done", [row("unrelated")]),
  ];
  const legacy = lane("legacy", "running", [], { srcPath: origin, srcConversationId: "conversation_origin",
    runs: [{ stageId: "build", attempts: [attempt(1, "passed")] }] } as unknown as Partial<Pipeline>);
  // A lane that names its tasks links those alone, wherever it started.
  const named = lane("named", "running", ["working"], { srcPath: origin, runs: [] });
  const summary = boardSummary(input({ files: [], tasks: rows, pipelines: [legacy, named], seat: null, notices: [] }));
  const [projected, projectedNamed] = summary.pipelines as [Pipeline, Pipeline];
  expect(ids(summary.tasks)).toEqual(["working"]);
  expect(summary.tasks[0]!.assignments.map(entry => entry.path)).toEqual(["/elsewhere/first.jsonl", origin, "/elsewhere/last.jsonl"]);
  expect(summary.tasks[0]!.omitted).toBeUndefined();
  expect(projected.boardLinkedTaskIds).toEqual({ fixture: ["sourced", "joined", "attempted"], other: ["elsewhere"] });
  expect(projectedNamed).not.toHaveProperty("boardLinkedTaskIds");
  // What the lane's menu lists: the board's own matches and the tasks read by the named ids.
  const listed = (lanePipeline: Pipeline, board: readonly BoardTask[]) => [
    ...pipelineLinkedTasks(lanePipeline, board).map(entry => entry.id),
    ...(lanePipeline.taskIds?.length ? lanePipeline.taskIds : Object.values(lanePipeline.boardLinkedTaskIds ?? {}).flat()).filter(id => !board.some(entry => entry.id === id)),
  ].sort();
  expect(listed(projected, summary.tasks)).toEqual(pipelineLinkedTasks(legacy, rows).map(entry => entry.id).sort());
  expect(listed(projected, summary.tasks)).toEqual(["attempted", "elsewhere", "joined", "sourced", "working"]);
  expect(listed(projectedNamed, summary.tasks)).toEqual(["working"]);
  // Without the lane the same rows are pruned and nothing is named.
  const alone = boardSummary(input({ files: [], tasks: rows, pipelines: [named], seat: null, notices: [] }));
  expect(alone.tasks[0]!.assignments.map(entry => entry.path)).toEqual(["/elsewhere/first.jsonl", "/elsewhere/last.jsonl"]);
});

test("the attempt a lane stands stopped on keeps its whole diagnostic: the chronology reads its last line and the stop keeps its class", () => {
  const diagnostic = `committing the passed stage: ${"log ".repeat(160)}fatal: index.lock exists`;
  const late = `${"log ".repeat(160)}committing the passed stage: fatal: index.lock exists`;
  const failed = (n: number, error: string) => attempt(n, "failed", { error, verdict: null, report: null });
  const stoppedLane = (id: string, error: string, stateDetail: string | null) => lane(id, "needs_decision", ["open"], {
    stateDetail, cursor: { stageId: "build", input: LONG, state: "needs_decision", activatedBy: null },
    runs: [{ stageId: "build", attempts: [failed(1, diagnostic), failed(2, error)] }, { stageId: "review", attempts: [failed(1, diagnostic)] }],
  } as unknown as Partial<Pipeline>);
  const stored = [stoppedLane("stopped", diagnostic, diagnostic), stoppedLane("classed", late, null)];
  const projected = boardSummary(input({ pipelines: stored })).pipelines;
  expect(diagnostic.length).toBeGreaterThan(BOARD_TEXT_CLIP);
  // The stop's own attempt is whole; an earlier attempt and another stage's are clipped as before.
  expect(projected[0]!.runs[0]!.attempts.map(entry => entry.error)).toEqual([clipText(diagnostic), diagnostic]);
  expect(projected[0]!.runs[1]!.attempts[0]!.error).toBe(clipText(diagnostic));
  const stop = (pipeline: Pipeline) => taskChronology({ taskCreatedAt: iso(NOW_MS - 20 * DAY), pipelines: [pipeline], past: [], cleared: [], seatConversationIds: [] }).find(entry => entry.stop)!;
  for (const [index, source] of stored.entries()) {
    expect(stop(projected[index]!).detail).toBe(stop(source).detail!);
    expect(stop(projected[index]!).detail!.endsWith("fatal: index.lock exists")).toBe(true);
    expect(laneStopKind(projected[index]!)).toEqual(laneStopKind(source));
  }
  // The producer's phrase stands past the clip: the stop's class is read from the whole text.
  expect(laneStopKind(projected[1]!)).toEqual({ kind: "commit", stageId: "build" });
  // A lane that stands on no stop keeps no long diagnostic.
  const running = lane("moving", "running", ["open"], { runs: [{ stageId: "build", attempts: [failed(1, diagnostic)] }] } as unknown as Partial<Pipeline>);
  expect(boardSummary(input({ pipelines: [running] })).pipelines[0]!.runs[0]!.attempts[0]!.error).toBe(clipText(diagnostic));
});

test("a lane's question reads whole from the summary, whichever record holds its words", () => {
  const asking = (id: string, extra: Record<string, unknown>, summary: string | null) => {
    const asked = attempt(1, "needs_decision", { verdict: { status: "needs_decision", findings: [] }, output: null, ...extra });
    const base = lane(id, "needs_decision", ["open"], { cursor: { stageId: "review", input: LONG, state: "needs_decision", activatedBy: null } } as never);
    return { ...base, runs: [base.runs[0]!, { stageId: "review", attempts: [asked] }],
      stageReports: [{ seq: 1, at: iso(NOW_MS - DAY), actor: { kind: "operator" }, stageId: "review", attempt: 1, status: "needs_decision", findings: 0, replaces: null, summary }] } as unknown as Pipeline;
  };
  /* The attempt's own report holds the question; an attempt that lost it leaves the lane's journal entry. */
  const lanes = [asking("reported", {}, "A shorter line"), asking("journalled", { report: null }, LONG)];
  const projected = boardSummary(input({ pipelines: lanes })).pipelines;
  for (const [index, full] of lanes.entries()) {
    expect(laneQuestion(full)!.text).toBe(LONG.trim());
    expect(laneQuestion(projected[index]!)).toEqual({ ...laneQuestion(full)!, stage: projected[index]!.stages[1]! });
  }
  /* The same entry on a lane that moved on is history: its text is read with the lane. */
  const [moved] = boardSummary(input({ pipelines: [{ ...lanes[1]!, state: "running" } as Pipeline] })).pipelines;
  expect(moved!.stageReports![0]!.summary).toBe("");
});

test("an accepted answer waiting for its launch reads the same from the summary", () => {
  const base = lane("answered", "running", ["open"]);
  const continuation = attempt(2, "pending", { decisionAnswerId: "answer-answered", conversationId: null, agentPath: null, launchId: null });
  const full = { ...base, runs: [base.runs[0]!, { stageId: "review", attempts: [attempt(1, "needs_decision"), continuation] }] } as unknown as Pipeline;
  const [projected] = boardSummary(input({ pipelines: [full] })).pipelines;
  expect(laneAnswerDelivery(full)!.state).toBe("waiting");
  expect(laneAnswerDelivery(projected!)).toMatchObject({ state: "waiting", answer: { clientRequestId: "answer-answered", stageId: "review" }, stage: { id: "review" } });
});

test("every conversation in the feed keeps the task its files are read for", () => {
  /* A second old task holds a loaded conversation, and its other rows are pruned. */
  const holder = task("holder", "done", [...manyRows, row("loaded", { path: files[4]!.path, conversationId: files[4]!.conversationId })]);
  const all = input({ tasks: [...tasks, holder] });
  const summary = boardSummary(all);
  const full = conversationTaskIndex(all.tasks, all.pipelines);
  const kept = conversationTaskIndex(summary.tasks, summary.pipelines);
  expect(files.map(entry => conversationTaskId(kept, entry))).toEqual(files.map(entry => conversationTaskId(full, entry)));
  expect(conversationTaskId(kept, files[4]!)).toBe("holder");
  /* A lane's stage conversations stand under the lane's task, also when that task is left out. */
  for (const run of pipelines[2]!.runs) for (const entry of run.attempts) expect(kept.get(entry.conversationId!)).toBe(full.get(entry.conversationId!)!);
});
