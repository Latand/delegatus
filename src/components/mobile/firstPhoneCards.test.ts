import { expect, test } from "bun:test";

import { withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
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

test("the first links use a supplied name and preserve an older client's title", () => {
  const cards = open("inbox", { tasks: [task("short", "inbox", { name: "Links", text: "Repair all links" }),
    task("old", "inbox", { text: "Check the translations" })] });
  expect(cards.map(card => card.title).sort()).toEqual(["Check the translations", "Links"]);
});

test("a running task reserves its current stage, age and next stage", () => {
  const [card] = open("assigned", {
    tasks: [task("one", "assigned", { icon: "wrench", note: { text: "Wait for the export", updatedAt: ago(120), by: "agent" } as unknown as BoardTask["note"] })],
    pipelines: [lane("lane-one", "one")],
    workLinks: { tasks: {}, pipelines: { "lane-one": { noPr: false, links: [{ repository: "example/repo", number: 71, kind: "pr" }, { repository: "example/repo", number: 9, kind: "issue" }] } } } as unknown as Parameters<typeof firstPhoneCards>[0]["workLinks"],
  });
  expect(card).toMatchObject({ title: "Task one", href: "#task=one", icon: true, heading: undefined });
  expect(has(card!.rows, "bc-chain")).toBe(true);
  expect(words(card!.rows)).toMatch(/implement.*5.*review/i);
});

test("the rows and their ages are written in the reader's language", () => {
  const board = { tasks: [task("one", "assigned")], pipelines: [lane("lane-one", "one", { state: "paused", pausedAt: ago(720) } as Partial<Pipeline>)] };
  const [en] = open("assigned", board), [uk] = open("assigned", board, "uk");
  expect(words(uk!.rows)).toMatch(/12\sхв/);
  expect(words(en!.rows)).not.toMatch(/[а-яіїє]/i);
  expect(words(uk!.rows)).not.toMatch(/\d(?:m|h)\b/);
});

test("a finished lane takes one quiet line", () => {
  const [card] = open("done", { tasks: [task("one", "done", { doneAt: ago(60) })], pipelines: [lane("lane-one", "one", { state: "completed", cursor: null, closedAt: ago(60) } as Partial<Pipeline>)] });
  expect(words(card!.rows)).toMatch(/finished|done|completed/i);
  expect(has(card!.rows, "bc-head")).toBe(false);
});

test("the first link reserves the full card’s not-started line and no absent icon", () => {
  const [card] = open("inbox", { tasks: [task("one", "inbox", { text: "Zzyzx" })] });
  expect(has(card!.rows, "bc-plain")).toBe(true);
  expect(words(card!.rows)).toBe("Not started");
  expect(card!.icon).toBe(false);
});

test("a conversation that asks keeps the room of its answer, and one on no task stands under its heading", () => {
  const question = { kind: "question", toolUseId: "tool-one", transcriptPath: "/fixture/loose.jsonl", pid: 1, askedAt: ago(300), questions: [{ question: "Which ledger?", header: "Ledger", multiSelect: false, options: [] }] };
  const cards = open("inbox", { tasks: [task("one", "inbox")], files: [
    loose({ pendingQuestion: question as unknown as FileEntry["pendingQuestion"] }), loose({ path: "/fixture/quiet.jsonl", conversationId: "conversation_quiet", title: "Read the ledger", name: "quiet" }),
  ] });
  const asking = cards.find((card) => card.href === "#c=conversation_loose")!;
  expect(has(asking.rows, "bc-answer")).toBe(true);
  expect(words(asking.rows)).toContain("Which ledger?");
  expect(has(asking.rows, "bc-plain")).toBe(true);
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

test("a project with an empty saved column still has tappable Tracks links, capped even on a large board", () => {
  const tasks = Array.from({ length: 300 }, (_, i) => task("new-" + i, "inbox"));
  const preview = firstPhoneCards({ tasks, files: [], pipelines: [], flows: [] }, "fixture", "assigned", null, NOW, "en");
  expect(preview.cards).toHaveLength(0);
  const inbox = preview.tracks!.find(group => group.group === "new")!;
  expect(inbox.count).toBe(300);
  expect(inbox.rows).toHaveLength(48);
  for (const row of inbox.rows) expect(row.href).toBe("#task=" + row.key.slice("task:".length));
});

test("the first Tracks rows reserve a long title in full and leave the seat to the dock", () => {
  const title = "Check the layout ".repeat(40).trimEnd();
  const file = loose({});
  const preview = firstPhoneCards({ tasks: [task("long", "inbox", { text: title })], files: [file], pipelines: [], flows: [] },
    "fixture", "assigned", { paths: [file.path], conversationIds: [], previous: { paths: [], conversationIds: [] } }, NOW, "en");
  expect(preview.tracks!.flatMap(group => group.rows).map(row => row.title)).toEqual([title]);
});

test("the first phone track previews only the first question from the operator summary", () => {
  const waiting = task("layout", "assigned", { prototypeReviews: [{
    id: "layout-form", taskId: "layout", project: "fixture", title: "Layout", createdAt: ago(20),
    source: { conversationId: null }, publicationKey: "layout", inputDigest: "layout", variants: [],
    questions: [{ id: "side", text: "Which side should the menu use?", options: [{ label: "Left", recommended: true }, { label: "Right" }] },
      { id: "position", text: "How high?", options: [{ label: "Top", recommended: true }] }],
  }] });
  const tasks = withPrototypeReviewSummaries([waiting], new Map());
  const preview = firstPhoneCards({ tasks, files: [], pipelines: [], flows: [] }, "fixture", "assigned", null, NOW, "en");
  expect(preview.tracks?.[0]?.rows[0]?.line).toBe("Which side should the menu use?");
  expect(JSON.stringify(preview)).not.toContain("How high?");
});
