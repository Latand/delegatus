import { expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import type { FirstBox } from "./firstPhoneCardRows";
import { firstPhoneCards } from "./firstPhoneCards";

/* The rows the first answer carries for a card, over invented records. The
   browser case «cold board links» compares them with the drawn cards. */

const NOW = 1_800_000_000;
const ago = (seconds: number) => new Date((NOW - seconds) * 1000).toISOString();

function task(id: string, status: TaskStatus, extra: Partial<BoardTask> = {}): BoardTask {
  return { id, project: "fixture", text: `Task ${id}`, status, placement: "unplaced", assignments: [], createdAt: ago(9_000), updatedAt: ago(9_000), ...extra } as BoardTask;
}

function lane(id: string, taskId: string, extra: Partial<Pipeline> = {}): Pipeline {
  return {
    id, task: `Lane ${id}`, project: "fixture", state: "running", taskIds: [taskId], cursor: { stageId: "implement", state: "running", input: null, activatedBy: null },
    stages: [{ id: "implement", kind: "run", prompt: "", next: "review", effectiveRole: {} }, { id: "review", kind: "run", prompt: "", next: null, effectiveRole: {} }],
    runs: [{ stageId: "implement", attempts: [{ n: 1, state: "running", activatedBy: null, agentPath: null, conversationId: null, effectiveRole: {}, output: null, verdict: null, error: null, startedAt: ago(300) }] }],
    createdAt: ago(9_000), ...extra,
  } as unknown as Pipeline;
}

const loose = (extra: Partial<FileEntry>) => ({
  path: "/fixture/loose.jsonl", conversationId: "conversation_loose", title: "Look at the ledger", project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude",
  mtime: NOW - 600, size: 100, activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: "loose", ...extra,
}) as FileEntry;

function open(status: TaskStatus, board: { tasks?: BoardTask[]; pipelines?: Pipeline[]; files?: FileEntry[]; workLinks?: Parameters<typeof firstPhoneCards>[0]["workLinks"] }, locale: "en" | "uk" = "en") {
  return firstPhoneCards({ files: board.files ?? [], tasks: board.tasks ?? [], pipelines: board.pipelines ?? [], flows: [], workLinks: board.workLinks }, "fixture", status, null, NOW, locale).cards;
}

const words = (boxes: readonly FirstBox[]): string => boxes.map((box) => box.t ?? words(box.b ?? [])).filter(Boolean).join(" ");
const has = (boxes: readonly FirstBox[], name: string): boolean => boxes.some((box) => box.c?.split(" ").includes(name) || has(box.b ?? [], name));

test("a running task's card carries its state, its stage chain and its pull request", () => {
  const [card] = open("assigned", {
    tasks: [task("one", "assigned", { icon: "wrench", note: { text: "Wait for the export", updatedAt: ago(120), by: "agent" } as unknown as BoardTask["note"] })],
    pipelines: [lane("lane-one", "one")],
    workLinks: { tasks: {}, pipelines: { "lane-one": { noPr: false, links: [{ repository: "example/repo", number: 71, kind: "pr" }, { repository: "example/repo", number: 9, kind: "issue" }] } } } as unknown as Parameters<typeof firstPhoneCards>[0]["workLinks"],
  });
  expect(card).toMatchObject({ title: "Task one", href: "#task=one", icon: true, frame: null, foot: [], heading: undefined });
  expect(has(card!.rows, "card-state")).toBe(true);
  expect(has(card!.rows, "pb-pills")).toBe(true);
  expect(words(card!.rows)).toContain("Implement → +1");
  expect(words(card!.rows)).toContain("Wait for the export");
  expect(words(card!.rows)).toContain("#71 +1");
});

test("the rows and their ages are written in the reader's language", () => {
  const board = { tasks: [task("one", "assigned")], pipelines: [lane("lane-one", "one", { state: "paused", pausedAt: ago(720) } as Partial<Pipeline>)] };
  const [en] = open("assigned", board), [uk] = open("assigned", board, "uk");
  expect(words(uk!.rows)).toContain(" хв");
  expect(words(en!.rows)).not.toMatch(/[а-яіїє]/i);
  expect(words(uk!.rows)).not.toMatch(/\d(?:m|h)\b/);
});

test("a finished lane takes one quiet line", () => {
  const [card] = open("done", { tasks: [task("one", "done", { doneAt: ago(60) })], pipelines: [lane("lane-one", "one", { state: "completed", cursor: null, closedAt: ago(60) } as Partial<Pipeline>)] });
  expect(has(card!.rows, "pb-ended")).toBe(true);
  expect(has(card!.rows, "pb-pills")).toBe(false);
});

test("a task nobody started draws no state line, and a task without an icon keeps no place for one", () => {
  const [card] = open("inbox", { tasks: [task("one", "inbox", { text: "Zzyzx" })] });
  expect(has(card!.rows, "card-state")).toBe(false);
  expect(card!.icon).toBe(false);
});

test("a conversation that asks keeps the room of its Dismiss, and one on no task stands under its heading", () => {
  const question = { kind: "question", toolUseId: "tool-one", transcriptPath: "/fixture/loose.jsonl", pid: 1, askedAt: ago(300), questions: [{ question: "Which ledger?", header: "Ledger", multiSelect: false, options: [] }] };
  const cards = open("inbox", { tasks: [task("one", "inbox")], files: [
    loose({ pendingQuestion: question as unknown as FileEntry["pendingQuestion"] }), loose({ path: "/fixture/quiet.jsonl", conversationId: "conversation_quiet", title: "Read the ledger", name: "quiet" }),
  ] });
  const asking = cards.find((card) => card.href === "#c=conversation_loose")!;
  expect(asking.dismiss).toBe(true);
  expect(asking.frame).not.toBeNull();
  expect(words(asking.rows)).toContain("Which ledger?");
  expect(asking.badges).toHaveLength(1);
  expect(cards.filter((card) => card.heading).map((card) => card.href)).toEqual(["#c=conversation_quiet"]);
});

test("Overview includes only live work from the selected workspace, including an empty selection", () => {
  const board = {
    tasks: [task("one", "assigned"), task("two", "assigned", { project: "other" })],
    pipelines: [lane("lane-one", "one"), lane("lane-two", "two", { project: "other" })],
    files: [], flows: [],
  };
  const links = (projects?: string[]) => firstPhoneCards(board, "__overview__", "assigned", null, NOW, "en", projects)
    .cards.map(card => card.href).sort();
  expect(links(["fixture"])).toEqual(["#task=one"]);
  expect(links([])).toEqual([]);
  expect(links()).toEqual(["#task=one", "#task=two"]);
});

test("Inbox opens the working child of an idle conversation", () => {
  const parent = loose({});
  const child = loose({ parent: parent.path, name: "child", title: "Check balance", path: "/fixture/child.jsonl",
    conversationId: "conversation_child", spawnOrigin: "viewer", activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null },
    lastAgentWorkAt: (NOW - 30) * 1000 });
  expect(open("inbox", { files: [parent, child] }).map(card => card.href)).toEqual(["#c=conversation_child"]);
});
