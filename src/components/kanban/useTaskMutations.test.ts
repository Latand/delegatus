import { expect, test } from "bun:test";

import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

import { drawnTasks, TaskStatusMutations, type PatchBody, type PatchResult, type TaskMutationPorts } from "./useTaskMutations";

/* The optimistic status controller against scripted ports: no server, no
   state directory, no timers. Every answer the ports give is explicit, so each
   test states exactly which server outcome it exercises. */

const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function task(id: string, status: TaskStatus, revision: number, project = "fixture"): BoardTask {
  return {
    id,
    project,
    text: `Task ${id}`,
    status,
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-14T10:00:00.000Z",
    updatedAt: "2026-09-14T10:00:00.000Z",
    revision: REV(revision),
  } as BoardTask;
}

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function scripted() {
  const patches: Array<{ id: string; body: PatchBody & { status?: TaskStatus }; answer: Deferred<PatchResult> }> = [];
  const reads: Array<{ id: string; answer: Deferred<BoardTask | null> }> = [];
  let changed = 0;
  const ports: TaskMutationPorts = {
    patch(id, body) {
      const answer = deferred<PatchResult>();
      patches.push({ id, body, answer });
      return answer.promise;
    },
    read(id) {
      const answer = deferred<BoardTask | null>();
      reads.push({ id, answer });
      return answer.promise;
    },
    changed() { changed += 1; },
  };
  return { ports, patches, reads, changed: () => changed };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a move shows at once, is written with the revision guard, and stays until the poll shows it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const done = mutations.move(original, "assigned");
  expect(mutations.statuses().get("a")).toBe("assigned");
  expect(mutations.pending("a")).toBe(true);
  await flush();
  expect(server.patches).toHaveLength(1);
  expect(server.patches[0]!.body).toEqual({ status: "assigned", expectedProject: "fixture", expectedRevision: REV(1) });

  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  expect((await done).kind).toBe("saved");
  expect(mutations.pending("a")).toBe(false);
  expect(server.changed()).toBe(1);

  /* A poll that has not caught up yet keeps the optimistic column. */
  mutations.reconcile([original]);
  expect(mutations.statuses().get("a")).toBe("assigned");
  /* The poll carrying the confirmed write releases it. */
  mutations.reconcile([task("a", "assigned", 2)]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("a server-normalized Waiting request settles every surface on the accepted work column", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.move(task("a", "assigned", 1), "blocked", { hold: { kind: "external", note: "Prerequisite cleared" } });
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: { ...task("a", "inbox", 2), hold: { kind: "external", note: "Prerequisite cleared", since: "2026-09-14T10:00:00.000Z", by: "operator" } } });
  expect((await done).kind).toBe("saved");
  expect(mutations.statuses().get("a")).toBe("inbox");
  mutations.reconcile([task("a", "assigned", 1)]);
  expect(mutations.statuses().get("a")).toBe("inbox");
  mutations.reconcile([{ ...task("a", "inbox", 2), hold: { kind: "external", note: "Prerequisite cleared", since: "2026-09-14T10:00:00.000Z", by: "operator" } } as BoardTask]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("a queued move records the actual status and hold its guarded Undo must restore", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "assigned", 1);
  const hold = { kind: "resource" as const, note: "Wait for memory", since: original.updatedAt, by: "operator" as const };
  const first = mutations.move(original, "blocked", { hold });
  const second = mutations.move(original, "blocked", { hold: { kind: "operator", note: "Grant access" } });
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: { ...task("a", "inbox", 2), hold } });
  expect(await first).toMatchObject({ kind: "saved", from: "assigned", fromHold: null });
  await flush();
  expect(server.patches[1]!.body.expectedRevision).toBe(REV(2));
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "blocked", 3) });
  expect(await second).toMatchObject({ kind: "saved", from: "inbox", fromHold: hold });
});

test("a refused write returns the card to the column it came from", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.move(task("a", "assigned", 1), "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 500, error: "disk full" });
  const outcome = await done;
  expect(outcome).toEqual({ kind: "failed", from: "assigned", to: "done", error: "disk full", status: 500 });
  expect(mutations.statuses().has("a")).toBe(false);
  expect(server.changed()).toBe(0);
});

test("a network failure is a refusal with status 0, never an unhandled rejection", async () => {
  const mutations = new TaskStatusMutations({
    patch: async () => { throw new Error("offline"); },
    read: async () => null,
    changed: () => {},
  });
  const outcome = await mutations.move(task("a", "inbox", 1), "blocked");
  expect(outcome.kind).toBe("failed");
  expect(outcome.kind === "failed" && outcome.status).toBe(0);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("409 when the server already holds the target status: settled without a second write", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.move(task("a", "inbox", 1), "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale" });
  await flush();
  server.reads[0]!.answer.resolve(task("a", "done", 7));
  const outcome = await done;
  expect(outcome.kind).toBe("settled");
  expect(server.patches).toHaveLength(1);
  expect(mutations.statuses().get("a")).toBe("done");
  mutations.reconcile([task("a", "done", 7)]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("409 when only other fields moved: re-sent once with the stored guard", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.move(task("a", "inbox", 1), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale" });
  await flush();
  server.reads[0]!.answer.resolve({ ...task("a", "inbox", 4), text: "Renamed elsewhere" } as BoardTask);
  await flush();
  expect(server.patches).toHaveLength(2);
  expect(server.patches[1]!.body).toEqual({ status: "assigned", expectedProject: "fixture", expectedRevision: REV(4) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "assigned", 5) });
  expect((await done).kind).toBe("saved");
});

test("409 from a display-remapped project: the stored project and the same revision are re-sent", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  /* `/api/files` remaps a merged project's name; the store still holds the alias. */
  const done = mutations.move(task("a", "blocked", 3, "merged-display"), "done");
  await flush();
  expect(server.patches[0]!.body.expectedProject).toBe("merged-display");
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedProject does not match" });
  await flush();
  server.reads[0]!.answer.resolve(task("a", "blocked", 3, "stored-alias"));
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "done", expectedProject: "stored-alias", expectedRevision: REV(3) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 4, "stored-alias") });
  expect((await done).kind).toBe("saved");
});

test("409 when the status changed elsewhere: the card follows the server and the operator decides", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.move(task("a", "inbox", 1), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale" });
  await flush();
  server.reads[0]!.answer.resolve(task("a", "blocked", 9));
  const outcome = await done;
  expect(outcome).toMatchObject({ kind: "conflict", from: "inbox", to: "assigned", serverStatus: "blocked" });
  expect(server.patches).toHaveLength(1);
  expect(mutations.statuses().get("a")).toBe("blocked");
  /* An older poll does not pull it back; the server's row releases it. */
  mutations.reconcile([task("a", "inbox", 1)]);
  expect(mutations.statuses().get("a")).toBe("blocked");
  mutations.reconcile([task("a", "blocked", 9)]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("moves of one task queue; the second is guarded by the revision the first returned", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const first = mutations.move(original, "assigned");
  const second = mutations.move(original, "done");
  expect(mutations.statuses().get("a")).toBe("done");
  await flush();
  expect(server.patches).toHaveLength(1);
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  expect((await first).kind).toBe("saved");
  await flush();
  expect(server.patches).toHaveLength(2);
  expect(server.patches[1]!.body).toEqual({ status: "done", expectedProject: "fixture", expectedRevision: REV(2) });
  expect(mutations.pending("a")).toBe(true);
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 3) });
  expect((await second).kind).toBe("saved");
  expect(mutations.statuses().get("a")).toBe("done");
  expect(mutations.pending("a")).toBe(false);
});

test("moves of different tasks are written concurrently", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const a = mutations.move(task("a", "inbox", 1), "assigned");
  const b = mutations.move(task("b", "assigned", 1), "blocked");
  await flush();
  expect(server.patches.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
  server.patches.find((entry) => entry.id === "b")!.answer.resolve({ ok: false, status: 500, error: "boom" });
  server.patches.find((entry) => entry.id === "a")!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  expect((await a).kind).toBe("saved");
  expect((await b).kind).toBe("failed");
  expect(mutations.statuses().get("a")).toBe("assigned");
  expect(mutations.statuses().has("b")).toBe(false);
});

test("undo is the inverse move through the same guarded path", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const moved = mutations.move(original, "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "done", 2) });
  await moved;
  const undone = mutations.move(original, "inbox");
  expect(mutations.statuses().get("a")).toBe("inbox");
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "inbox", expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "inbox", 3) });
  expect((await undone).kind).toBe("saved");
});

test("a move to the column a task already sits in writes nothing", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  expect((await mutations.move(task("a", "done", 1), "done")).kind).toBe("noop");
  expect(server.patches).toHaveLength(0);
});

test("a queued move that fails after an earlier one landed keeps the landed column until the poll shows it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const first = mutations.move(original, "assigned");
  const second = mutations.move(original, "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await first;
  await flush();
  server.patches[1]!.answer.resolve({ ok: false, status: 500, error: "boom" });
  expect((await second).kind).toBe("failed");
  expect(mutations.statuses().get("a")).toBe("assigned");
  mutations.reconcile([original]);
  expect(mutations.statuses().get("a")).toBe("assigned");
  mutations.reconcile([task("a", "assigned", 2)]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("a newer revision written elsewhere is adopted from the poll, so the next move needs no 409", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await first;
  /* An agent renames the task: the poll carries revision 3. */
  mutations.reconcile([{ ...task("a", "assigned", 3), text: "Renamed by an agent" } as BoardTask]);
  const second = mutations.move(task("a", "assigned", 3), "done");
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "done", expectedProject: "fixture", expectedRevision: REV(3) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 4) });
  expect((await second).kind).toBe("saved");
  expect(server.reads).toHaveLength(0);
});

test("a poll older than this device's own write never replaces the revision that write returned", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await first;
  /* The poll that raced the write still shows revision 1. */
  mutations.reconcile([task("a", "inbox", 1)]);
  const second = mutations.move(task("a", "inbox", 1), "done");
  await flush();
  expect(server.patches[1]!.body.expectedRevision).toBe(REV(2));
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 3) });
  expect((await second).kind).toBe("saved");
});

test("the guard keeps the stored project when a poll carries a display-remapped one", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1, "stored-alias"), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2, "stored-alias") });
  await first;
  mutations.reconcile([task("a", "blocked", 5, "merged-display")]);
  const second = mutations.move(task("a", "blocked", 5, "merged-display"), "done");
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "done", expectedProject: "stored-alias", expectedRevision: REV(5) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 6, "stored-alias") });
  expect((await second).kind).toBe("saved");
});

/* ── Field edits (#1695 K4b): colour, group hide, text ─────────────────── */

const withFields = (base: BoardTask, extra: Partial<BoardTask>): BoardTask => ({ ...base, ...extra }) as BoardTask;

test("a hide shows at once, is fenced, and stays until the poll carries it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "done", 1);
  const done = mutations.edit(original, { field: "hide", value: true });
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  expect(mutations.pending("a")).toBe(true);
  await flush();
  expect(server.patches[0]!.body).toEqual({ hide: true, expectedProject: "fixture", expectedRevision: REV(1) });
  const stored = withFields(task("a", "done", 2), { groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } });
  server.patches[0]!.answer.resolve({ ok: true, task: stored });
  expect((await done).kind).toBe("saved");
  mutations.reconcile([original]);
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  mutations.reconcile([stored]);
  expect(mutations.edits().has("a")).toBe(false);
});

test("a hide refused because the task holds the seat rolls back at once and is never retried", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.edit(task("a", "assigned", 1), { field: "hide", value: true });
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, code: "TASK_HIDE_PROTECTED", error: "holds the seat" });
  expect(await done).toEqual({ kind: "failed", field: "hide", error: "holds the seat", status: 409, code: "TASK_HIDE_PROTECTED" });
  expect(server.reads).toHaveLength(0);
  expect(server.patches).toHaveLength(1);
  expect(mutations.edits().has("a")).toBe(false);
});

test("a colour whose revision went stale is sent once more with the stored guard; clearing sends none", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.edit(withFields(task("a", "inbox", 1), { color: "teal" }), { field: "color", value: null });
  await flush();
  expect(server.patches[0]!.body).toEqual({ color: "none", expectedProject: "fixture", expectedRevision: REV(1) });
  server.patches[0]!.answer.resolve({ ok: false, status: 409, code: "TASK_REVISION_MISMATCH", error: "stale" });
  await flush();
  server.reads[0]!.answer.resolve(withFields(task("a", "blocked", 5), { color: "teal" }));
  await flush();
  expect(server.patches[1]!.body).toEqual({ color: "none", expectedProject: "fixture", expectedRevision: REV(5) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "blocked", 6) });
  expect((await done).kind).toBe("saved");
  expect(mutations.edits().get("a")).toEqual({ color: null });
});

test("a title saved over text an agent changed meanwhile is a conflict carrying their text, and nothing is overwritten", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.edit(task("a", "assigned", 1), { field: "text", value: "Operator title" });
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale" });
  await flush();
  server.reads[0]!.answer.resolve(withFields(task("a", "assigned", 3), { text: "Agent title" }));
  const outcome = await done;
  expect(outcome).toMatchObject({ kind: "conflict", field: "text", serverValue: "Agent title" });
  expect(server.patches).toHaveLength(1);
  expect(mutations.edits().get("a")).toEqual({ text: "Agent title" });
});

test("a text save whose stored text is still the one it started from is re-sent once", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const done = mutations.edit(task("a", "assigned", 1), { field: "text", value: "Renamed" });
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale" });
  await flush();
  /* Only the status moved elsewhere; the text is still the original. */
  server.reads[0]!.answer.resolve(task("a", "blocked", 4));
  await flush();
  expect(server.patches[1]!.body).toEqual({ text: "Renamed", expectedProject: "fixture", expectedRevision: REV(4) });
  server.patches[1]!.answer.resolve({ ok: true, task: withFields(task("a", "blocked", 5), { text: "Renamed" }) });
  expect((await done).kind).toBe("saved");
});

test("a status move and an edit of the same task queue: the edit is guarded by the revision the move returned", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const move = mutations.move(original, "assigned");
  const recolour = mutations.edit(original, { field: "color", value: "sky" });
  await flush();
  expect(server.patches).toHaveLength(1);
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await move;
  await flush();
  expect(server.patches[1]!.body).toEqual({ color: "sky", expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: true, task: withFields(task("a", "assigned", 3), { color: "sky" }) });
  expect((await recolour).kind).toBe("saved");
});

test("hiding a group that came back is a new hide: it is written, and the old hide on a poll does not settle it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const old = withFields(task("a", "assigned", 1), { groupHidden: { at: "2026-09-14T09:00:00.000Z", by: "operator", admitted: [] } });
  /* Without `replaces`, a row that has a hide already shows it: nothing to write. */
  expect(await mutations.edit(old, { field: "hide", value: true })).toEqual({ kind: "noop", field: "hide" });
  const done = mutations.edit(old, { field: "hide", value: true, replaces: "2026-09-14T09:00:00.000Z" });
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  await flush();
  expect(server.patches[0]!.body).toEqual({ hide: true, expectedProject: "fixture", expectedRevision: REV(1) });
  const rehidden = withFields(task("a", "assigned", 2), { groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator", admitted: [] } });
  server.patches[0]!.answer.resolve({ ok: true, task: rehidden });
  expect((await done).kind).toBe("saved");
  /* A poll still carrying the old hide keeps the new one on screen. */
  mutations.reconcile([old]);
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  mutations.reconcile([rehidden]);
  expect(mutations.edits().has("a")).toBe(false);
});

test("a bulk hide shows every card at once and writes them one task at a time", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const rows = [task("a", "done", 1), task("b", "done", 1), task("c", "done", 1)];
  let previous: Promise<unknown> = Promise.resolve();
  const outcomes = rows.map((row) => {
    const outcome = mutations.edit(row, { field: "hide", value: true }, { after: previous });
    previous = outcome;
    return outcome;
  });
  expect([...mutations.edits().keys()]).toEqual(["a", "b", "c"]);
  await flush();
  expect(server.patches.map((patch) => patch.id)).toEqual(["a"]);
  /* A refusal of one task does not stop the rest. */
  server.patches[0]!.answer.resolve({ ok: false, status: 409, code: "TASK_HIDE_PROTECTED", error: "holds the seat" });
  await flush();
  expect(server.patches.map((patch) => patch.id)).toEqual(["a", "b"]);
  server.patches[1]!.answer.resolve({ ok: true, task: withFields(task("b", "done", 2), { groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } }) });
  await flush();
  expect(server.patches.map((patch) => patch.id)).toEqual(["a", "b", "c"]);
  server.patches[2]!.answer.resolve({ ok: true, task: withFields(task("c", "done", 2), { groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator" } }) });
  expect((await Promise.all(outcomes)).map((outcome) => outcome.kind)).toEqual(["failed", "saved", "saved"]);
  expect([...mutations.edits().keys()]).toEqual(["b", "c"]);
});

/* ── Polls older than this device's own later writes (#1695 K4b review) ── */

const hiddenRow = (id: string, revision: number) => withFields(task(id, "done", revision), { groupHidden: { at: "2026-09-14T12:00:00.000Z", by: "operator", admitted: [] } });

async function answer(server: ReturnType<typeof scripted>, index: number, result: PatchResult) {
  await flush();
  server.patches[index]!.answer.resolve(result);
  await flush();
}

test("hide then Undo: the poll carrying the hide's own revision keeps Undo on screen; the Undo's revision or a newer foreign one releases it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "done", 1);
  const hide = mutations.edit(original, { field: "hide", value: true });
  await answer(server, 0, { ok: true, task: hiddenRow("a", 2) });
  await hide;
  const undo = mutations.edit(original, { field: "hide", value: false });
  await answer(server, 1, { ok: true, task: task("a", "done", 3) });
  await undo;
  mutations.reconcile([hiddenRow("a", 2)]);
  expect(mutations.edits().get("a")).toEqual({ hide: false });
  mutations.reconcile([original]);
  expect(mutations.edits().get("a")).toEqual({ hide: false });
  /* A revision nobody on this device wrote is newer: it decides. */
  mutations.reconcile([hiddenRow("a", 9)]);
  expect(mutations.edits().has("a")).toBe(false);
});

test("rename A then rename B: the poll carrying A's revision keeps B", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "assigned", 1);
  const first = mutations.edit(original, { field: "text", value: "Title A" });
  await answer(server, 0, { ok: true, task: withFields(task("a", "assigned", 2), { text: "Title A" }) });
  await first;
  const second = mutations.edit(original, { field: "text", value: "Title B" });
  await answer(server, 1, { ok: true, task: withFields(task("a", "assigned", 3), { text: "Title B" }) });
  await second;
  expect(server.patches[1]!.body).toMatchObject({ expectedRevision: REV(2) });
  mutations.reconcile([withFields(task("a", "assigned", 2), { text: "Title A" })]);
  expect(mutations.edits().get("a")).toEqual({ text: "Title B" });
  mutations.reconcile([withFields(task("a", "assigned", 3), { text: "Title B" })]);
  expect(mutations.edits().has("a")).toBe(false);
});

test("colour then hide: the colour's poll keeps both the colour and the hide", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "done", 1);
  const colour = mutations.edit(original, { field: "color", value: "sky" });
  await answer(server, 0, { ok: true, task: withFields(task("a", "done", 2), { color: "sky" }) });
  await colour;
  const hide = mutations.edit(original, { field: "hide", value: true });
  await answer(server, 1, { ok: true, task: withFields(hiddenRow("a", 3), { color: "sky" }) });
  await hide;
  mutations.reconcile([withFields(task("a", "done", 2), { color: "sky" })]);
  expect(mutations.edits().get("a")).toEqual({ color: "sky", hide: true });
  mutations.reconcile([withFields(hiddenRow("a", 3), { color: "sky" })]);
  expect(mutations.edits().has("a")).toBe(false);
});

test("two status moves: the poll carrying the first move's revision keeps the second", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const first = mutations.move(original, "assigned");
  await answer(server, 0, { ok: true, task: task("a", "assigned", 2) });
  await first;
  const second = mutations.move(original, "done");
  await answer(server, 1, { ok: true, task: task("a", "done", 3) });
  await second;
  mutations.reconcile([task("a", "assigned", 2)]);
  expect(mutations.statuses().get("a")).toBe("done");
  mutations.reconcile([task("a", "blocked", 7)]);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("a title saved while an agent rewrote only the description is put onto their text and sent once; a moved title is still a conflict", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = withFields(task("a", "assigned", 1), { text: "Old title\nOld description" });
  const rebase = (stored: string) => (stored.split("\n", 1)[0] === "Old title" ? `New title${stored.slice(stored.indexOf("\n"))}` : null);
  const done = mutations.edit(original, { field: "text", value: "New title\nOld description", rebase });
  await answer(server, 0, { ok: false, status: 409, code: "TASK_REVISION_MISMATCH", error: "stale" });
  server.reads[0]!.answer.resolve(withFields(task("a", "assigned", 4), { text: "Old title\nAgent description" }));
  await flush();
  expect(server.patches[1]!.body).toEqual({ text: "New title\nAgent description", expectedProject: "fixture", expectedRevision: REV(4) });
  server.patches[1]!.answer.resolve({ ok: true, task: withFields(task("a", "assigned", 5), { text: "New title\nAgent description" }) });
  expect((await done).kind).toBe("saved");
  expect(mutations.edits().get("a")).toEqual({ text: "New title\nAgent description" });
  expect(server.patches).toHaveLength(2);

  const again = mutations.edit(withFields(task("b", "assigned", 1), { text: "Old title" }), { field: "text", value: "Mine", rebase: (stored) => (stored.split("\n", 1)[0] === "Old title" ? "Mine" : null) });
  await answer(server, 2, { ok: false, status: 409, code: "TASK_REVISION_MISMATCH", error: "stale" });
  server.reads[1]!.answer.resolve(withFields(task("b", "assigned", 2), { text: "Agent title" }));
  expect(await again).toMatchObject({ kind: "conflict", serverValue: "Agent title" });
  expect(server.patches).toHaveLength(3);
});

test("a refused Undo of a saved hide keeps the group hidden on screen until a poll says otherwise", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "done", 1);
  const hide = mutations.edit(original, { field: "hide", value: true });
  await answer(server, 0, { ok: true, task: hiddenRow("a", 2) });
  await hide;
  const undo = mutations.edit(original, { field: "hide", value: false });
  expect(mutations.edits().get("a")).toEqual({ hide: false });
  await answer(server, 1, { ok: false, status: 500, error: "disk full" });
  expect((await undo).kind).toBe("failed");
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  /* The row from before the hide is older than what the board shows. */
  mutations.reconcile([original]);
  expect(mutations.edits().get("a")).toEqual({ hide: true });
  mutations.reconcile([hiddenRow("a", 2)]);
  expect(mutations.edits().has("a")).toBe(false);

  /* With nothing confirmed before it, a refusal simply rolls back. */
  const colour = mutations.edit(task("b", "inbox", 1), { field: "color", value: "sky" });
  await answer(server, 2, { ok: false, status: 500, error: "disk full" });
  await colour;
  expect(mutations.edits().has("b")).toBe(false);
});

/* ── #1856: undo and redo write fenced on this controller's own revision ── */

test("a fenced move is guarded by this board's own last revision, never by one a poll adopted", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "done", 2) });
  await first;
  expect(mutations.ownRevision("a")).toBe(REV(2));
  /* An agent wrote the task meanwhile; the poll brings its revision. */
  mutations.reconcile([task("a", "done", 7)]);
  const undo = mutations.move(task("a", "done", 7), "inbox", { fenced: true });
  expect(mutations.statuses().get("a")).toBe("inbox");
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "inbox", expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale", code: "TASK_REVISION_MISMATCH" });
  await flush();
  expect(server.reads).toHaveLength(1);
  server.reads[0]!.answer.resolve(task("a", "done", 7));
  const outcome = await undo;
  /* Refused with no second write, and the card shows the stored column. */
  expect(outcome).toMatchObject({ kind: "conflict", serverStatus: "done" });
  expect(server.patches).toHaveLength(2);
  expect(mutations.statuses().get("a")).toBe("done");
});

test("a fenced move whose stored status still matches is refused all the same, where a fresh move would retry", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "assigned");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await first;
  const undo = mutations.move(task("a", "assigned", 2), "inbox", { fenced: true });
  await flush();
  server.patches[1]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale", code: "TASK_REVISION_MISMATCH" });
  await flush();
  /* Only the text moved elsewhere: the status is still where the undo starts. */
  server.reads[0]!.answer.resolve({ ...task("a", "assigned", 5), text: "Task a, rewritten by an agent" });
  expect((await undo).kind).toBe("conflict");
  expect(server.patches).toHaveLength(2);
});

test("a fenced text edit is refused on 409 without a rebase, and the board shows the stored text", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const written = (text: string, revision: number): BoardTask => ({ ...task("a", "assigned", revision), text });
  const edit = mutations.edit(written("Old title\nBody", 1), { field: "text", value: "New title\nBody" });
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: written("New title\nBody", 2) });
  await edit;
  const undo = mutations.edit(written("New title\nBody", 2), { field: "text", value: "Old title\nBody", rebase: () => "never used" }, { fenced: true });
  expect(mutations.edits().get("a")?.text).toBe("Old title\nBody");
  await flush();
  expect(server.patches[1]!.body).toEqual({ text: "Old title\nBody", expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: false, status: 409, error: "expectedRevision is stale", code: "TASK_REVISION_MISMATCH" });
  await flush();
  server.reads[0]!.answer.resolve(written("New title\nBody rewritten by an agent", 4));
  const outcome = await undo;
  expect(outcome).toMatchObject({ kind: "conflict", field: "text", serverValue: "New title\nBody rewritten by an agent" });
  expect(server.patches).toHaveLength(2);
  expect(mutations.edits().get("a")?.text).toBe("New title\nBody rewritten by an agent");
});

test("a fenced write of a task this board never wrote sends nothing and is refused", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const undo = mutations.edit(task("a", "assigned", 3), { field: "hide", value: false }, { fenced: true });
  await flush();
  expect(server.patches).toHaveLength(0);
  server.reads[0]!.answer.resolve(task("a", "assigned", 3));
  expect((await undo).kind).toBe("conflict");
  expect(server.patches).toHaveLength(0);
});

test("a fenced write that saves moves the fence, so the next undo or redo is guarded by it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "done", 2) });
  await first;
  const undo = mutations.move(task("a", "done", 2), "inbox", { fenced: true });
  await flush();
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "inbox", 3) });
  expect((await undo).kind).toBe("saved");
  const redo = mutations.move(task("a", "inbox", 3), "done", { fenced: true });
  await flush();
  expect(server.patches[2]!.body).toEqual({ status: "done", expectedProject: "fixture", expectedRevision: REV(3) });
  server.patches[2]!.answer.resolve({ ok: true, task: task("a", "done", 4) });
  expect((await redo).kind).toBe("saved");
  expect(mutations.ownRevision("a")).toBe(REV(4));
});

test("a save of this board over someone else's revision starts a new lineage, and a fenced write of the older one sends nothing", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const rename = mutations.edit({ ...task("a", "assigned", 1), text: "Old" }, { field: "text", value: "New" });
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: { ...task("a", "assigned", 2), text: "New" } });
  const renamed = await rename;
  expect(renamed).toMatchObject({ kind: "saved", lineage: 0 });
  /* An agent writes the text; the poll brings it, and a colour change of this
     board saves on top of it. */
  mutations.reconcile([{ ...task("a", "assigned", 3), text: "New, by an agent" }]);
  const colour = mutations.edit(task("a", "assigned", 3), { field: "color", value: "sky" });
  await flush();
  expect(server.patches[1]!.body.expectedRevision).toBe(REV(3));
  server.patches[1]!.answer.resolve({ ok: true, task: { ...task("a", "assigned", 4), text: "New, by an agent" } });
  expect(await colour).toMatchObject({ kind: "saved", lineage: 1 });
  expect(mutations.ownRevision("a")).toBe(REV(4));

  /* The rename's undo is from lineage 0: refused on a read, with no PATCH. */
  const undo = mutations.edit({ ...task("a", "assigned", 4), text: "New, by an agent" }, { field: "text", value: "Old" }, { fenced: true, lineage: (renamed as { lineage: number }).lineage });
  await flush();
  expect(server.patches).toHaveLength(2);
  server.reads[0]!.answer.resolve({ ...task("a", "assigned", 4), text: "New, by an agent" });
  expect(await undo).toMatchObject({ kind: "conflict", serverValue: "New, by an agent" });
  expect(server.patches).toHaveLength(2);

  /* A write of lineage 1 is still fenced on the board's own revision. */
  const recolour = mutations.edit(task("a", "assigned", 4), { field: "color", value: null }, { fenced: true, lineage: 1 });
  await flush();
  expect(server.patches[2]!.body.expectedRevision).toBe(REV(4));
  server.patches[2]!.answer.resolve({ ok: true, task: task("a", "assigned", 5) });
  expect(await recolour).toMatchObject({ kind: "saved", lineage: 1 });
});

test("a chain of this board's own writes stays in one lineage", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const first = mutations.move(task("a", "inbox", 1), "assigned");
  const second = mutations.move(task("a", "inbox", 1), "done");
  await flush();
  server.patches[0]!.answer.resolve({ ok: true, task: task("a", "assigned", 2) });
  await flush();
  expect(server.patches[1]!.body.expectedRevision).toBe(REV(2));
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "done", 3) });
  expect(await first).toMatchObject({ kind: "saved", lineage: 0 });
  expect(await second).toMatchObject({ kind: "saved", lineage: 0 });
});

test("moving out of Waiting and undo restores the exact hold with the move fence", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const hold = { kind: "worker" as const, note: "When a worker is free", since: "2026-09-19T10:00:00.000Z", by: "agent" as const };
  const original = { ...task("held", "blocked", 1), hold };
  const moved = mutations.move(original, "assigned");
  await flush();
  const assigned = task("held", "assigned", 2);
  server.patches[0]!.answer.resolve({ ok: true, task: assigned });
  await moved;
  const undone = mutations.move(assigned, "blocked", { fenced: true, restoreHold: hold });
  await flush();
  expect(server.patches[1]!.body).toEqual({ status: "blocked", restoreHold: hold, expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: true, task: { ...task("held", "blocked", 3), hold } });
  expect((await undone).kind).toBe("saved");
});


test("a saved reason is drawn before the poll and an older poll cannot replace it", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = { ...task("held", "blocked", 1), hold: { kind: "worker" as const, note: "When free", since: "2026-09-19T10:00:00.000Z", by: "operator" as const } };
  const operation = mutations.move(original, "blocked", { hold: { kind: "resource", note: "After memory is free" } });
  await flush();
  const saved = { ...task("held", "blocked", 2), hold: { ...original.hold, kind: "resource" as const, note: "After memory is free" } };
  server.patches[0]!.answer.resolve({ ok: true, task: saved });
  await operation;
  mutations.reconcile([original]);
  const drawn = drawnTasks([original], mutations.edits(), new Map())[0]!;
  expect(drawn.hold).toEqual(saved.hold);
  expect(mutations.holdFor(original)).toEqual(saved.hold);
});

/* Audit B4: «show on board» from the tray rides the same queue as a hide. */
test("showing an off-board task draws it on the board at once, is guarded, and a refusal takes it off again", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const offBoard = withFields(task("a", "inbox", 1), { board: "hidden" });
  const done = mutations.edit(offBoard, { field: "board", value: "shown" });
  expect(mutations.edits().get("a")).toEqual({ board: "shown" });
  expect(drawnTasks([offBoard], mutations.edits(), new Map())[0]!.board).toBe("shown");
  await flush();
  expect(server.patches).toHaveLength(1);
  expect(server.patches[0]!.body).toEqual({ board: "shown", expectedProject: "fixture", expectedRevision: REV(1) });
  server.patches[0]!.answer.resolve({ ok: false, status: 409, code: "TASK_BOARD_FULL", error: "board is full" });
  expect(await done).toEqual({ kind: "failed", field: "board", error: "board is full", status: 409, code: "TASK_BOARD_FULL" });
  expect(mutations.edits().has("a")).toBe(false);
  expect(drawnTasks([offBoard], mutations.edits(), new Map())[0]!.board).toBe("hidden");
});

/* Audit B28: an undo of an edit whose write is still out. */
test("an undo queued behind an unanswered edit is drawn at once and leaves with the fence that edit's answer set", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const saved = deferred<boolean>();
  let lineage: number | undefined;
  let outcomeOfEdit: boolean | undefined;
  void mutations.edit(original, { field: "text", value: "Renamed" }).then((outcome) => {
    if (outcome.kind === "saved") lineage = outcome.lineage;
    outcomeOfEdit = outcome.kind === "saved";
    saved.resolve(outcomeOfEdit);
  });
  const undo = mutations.edit(original, { field: "text", value: original.text }, { fenced: true, lineage: () => lineage, after: saved.promise, unless: () => outcomeOfEdit === false });
  /* The reversal shows before the edit it undoes has answered. */
  expect(mutations.edits().get("a")).toEqual({ text: original.text });
  await flush();
  expect(server.patches).toHaveLength(1);
  server.patches[0]!.answer.resolve({ ok: true, task: withFields(task("a", "inbox", 2), { text: "Renamed" }) });
  await flush();
  expect(server.patches).toHaveLength(2);
  expect(server.patches[1]!.body).toEqual({ text: original.text, expectedProject: "fixture", expectedRevision: REV(2) });
  server.patches[1]!.answer.resolve({ ok: true, task: task("a", "inbox", 3) });
  expect((await undo).kind).toBe("saved");
});

test("an undo queued behind an edit that did not save is dropped before it leaves, and the stored value shows", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const original = task("a", "inbox", 1);
  const saved = deferred<boolean>();
  let outcomeOfEdit: boolean | undefined;
  void mutations.move(original, "assigned").then((outcome) => {
    outcomeOfEdit = outcome.kind === "saved";
    saved.resolve(outcomeOfEdit);
  });
  const undo = mutations.move(original, "inbox", { fenced: true, after: saved.promise, unless: () => outcomeOfEdit === false });
  expect(mutations.statuses().get("a")).toBe("inbox");
  await flush();
  server.patches[0]!.answer.resolve({ ok: false, status: 500, error: "store busy" });
  expect(await undo).toEqual({ kind: "noop" });
  expect(server.patches).toHaveLength(1);
  expect(mutations.statuses().has("a")).toBe(false);
});

test("High on a card that already reads High is saved while the operator's form holds it, and once only", async () => {
  const server = scripted();
  const mutations = new TaskStatusMutations(server.ports);
  const plain = withFields(task("a", "blocked", 1), { priority: "high" });
  expect((await mutations.edit(plain, { field: "priority", value: "high" })).kind).toBe("noop");
  const held = withFields(task("a", "blocked", 1), { priority: "high", prototypeReview: { operatorOnly: true } as never });
  const done = mutations.edit(held, { field: "priority", value: "high" });
  await flush();
  expect(server.patches.map((entry) => entry.body)).toEqual([{ priority: "high", expectedProject: "fixture", expectedRevision: REV(1) }]);
  const released = withFields(task("a", "inbox", 2), { priority: "high" });
  server.patches[0]!.answer.resolve({ ok: true, task: released });
  expect((await done).kind).toBe("saved");
  mutations.reconcile([released]);
  expect((await mutations.edit(released, { field: "priority", value: "high" })).kind).toBe("noop");
  expect(server.patches).toHaveLength(1);
});
