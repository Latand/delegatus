import { afterAll, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";

import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-tasks-read-model-"));
process.env.LLV_STATE_DIR = sandbox;

const route = await import("./route");
const { buildPipeline, loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
const { loadTasks, loadTasksForList, mutateTasks, saveTasks } = await import("@/lib/tasks/store");

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("GET derives pipelineIds including closed history and filters stale task ids", async () => {
  const task: BoardTask = {
    id: "task-read-1",
    project: "viewer",
    status: "assigned",
    text: "Read model",
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  };
  const pipeline = buildPipeline({
    id: "history1",
    task: "History",
    taskIds: [task.id, "deleted-task"],
    project: "viewer",
    repoDir: "/repo",
    stages: [{
      id: "run",
      kind: "run",
      "prompt": "run",
      next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null },
    }],
    srcPath: null,
    srcConversationId: null,
    now: "now",
  });
  pipeline.state = "closed";
  pipeline.cursor = null;
  pipeline.closedAt = "later";
  pipeline.hiddenAt = "later";
  saveTasks([task]);
  savePipelines([pipeline]);

  const response = await route.GET(new NextRequest("http://localhost/api/tasks"));
  const body = await response.json() as { tasks: Array<BoardTask & { pipelineIds: string[] }> };

  expect(body.tasks).toEqual([{ ...task, pipelineIds: [pipeline.id] }]);
  const single = await route.GET(new NextRequest("http://localhost/api/tasks?id=task-read-1"));
  expect(await single.json()).toEqual(body);
  /* The read model is derived per answer; neither store is written with it. */
  expect((loadTasks()[0] as BoardTask & { pipelineIds?: string[] }).pipelineIds).toBeUndefined();
  expect((loadPipelines()[0] as Pipeline).taskIds).toEqual([task.id, "deleted-task"]);
});


test("GET answers from the shared frozen list without writing into it, and a write reaches the next GET", async () => {
  const row = (id: string, project: string): BoardTask => ({
    id, project, status: "inbox", text: `Shared ${id}`, placement: "unplaced", assignments: [],
    createdAt: "2026-10-07T00:00:00.000Z", updatedAt: "2026-10-07T00:00:00.000Z",
  });
  saveTasks([row("shared-1", "viewer"), row("shared-2", "elsewhere")]);
  savePipelines([]);
  const shared = loadTasksForList();
  expect(Object.isFrozen(shared[0])).toBe(true);
  const snapshot = JSON.stringify(shared);

  const read = async (url: string) => (await (await route.GET(new NextRequest(url))).json()) as { tasks: Array<BoardTask & { pipelineIds: string[] }> };
  const first = await read("http://localhost/api/tasks?project=viewer");
  expect(first.tasks.map((task) => [task.id, task.pipelineIds])).toEqual([["shared-1", []]]);
  expect(await read("http://localhost/api/tasks?id=shared-1")).toEqual(first);
  expect((await read("http://localhost/api/tasks?id=missing")).tasks).toEqual([]);
  expect((await read("http://localhost/api/tasks?id=shared-2&project=viewer")).tasks).toEqual([]);
  expect((await read("http://localhost/api/tasks?id=shared-1&status=done")).tasks).toEqual([]);
  expect(loadTasksForList()).toBe(shared);
  expect(JSON.stringify(loadTasksForList())).toBe(snapshot);

  mutateTasks((current) => ({ tasks: current.map((task) => task.id === "shared-1" ? { ...task, text: "Written between reads" } : task), result: null }));
  const second = await read("http://localhost/api/tasks?project=viewer");
  expect(second.tasks[0]?.text).toBe("Written between reads");
  expect(await read("http://localhost/api/tasks?id=shared-1")).toEqual(second);
  expect(shared[0]?.text).toBe("Shared shared-1");
});

test("empty-project health read loads a board larger than 4 MiB and answers a bounded task list", async () => {
  const tasks: BoardTask[] = Array.from({ length: 1500 }, (_, index) => ({
    id: `health-task-${index}`, project: `health-project-${index % 3}`, status: "inbox",
    text: "x".repeat(3000), placement: "unplaced", assignments: [],
    createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
  }));
  saveTasks(tasks);
  savePipelines([]);
  const full = await route.GET(new NextRequest("http://localhost/api/tasks"));
  expect(full.status).toBe(200);
  expect(Buffer.byteLength(await full.text())).toBeGreaterThan(4 * 1024 * 1024);

  const bounded = await route.GET(new NextRequest("http://localhost/api/tasks?project="));
  expect(bounded.status).toBe(200);
  expect(await bounded.text()).toBe('{"tasks":[]}');
  // Empty projects cannot own tasks, so the probe remains empty as the board grows.
  const refused = await route.POST(new NextRequest("http://localhost/api/tasks", {
    method: "POST", headers: { "content-type": "application/json", host: "localhost" },
    body: JSON.stringify({ project: "", text: "Invalid project", placement: "unplaced" }),
  }));
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe("project is required");
  expect(loadTasksForList()).toHaveLength(tasks.length);
});

test("REST creates, patches, lists and undoes a hold without changing another hidden card", async () => {
  const { PATCH } = await import("./[id]/route");
  const createdResponse = await route.POST(new NextRequest("http://localhost/api/tasks", { method: "POST", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify({ project: "motion-fixture", text: "Wait for capacity", placement: "unplaced", hold: { kind: "worker", note: "After a worker is free" } }) }));
  expect(createdResponse.status).toBe(200);
  const created = (await createdResponse.json()).task as BoardTask & { revision: string };
  expect(created.status).toBe("inbox");
  expect(created.hold?.kind).toBe("worker");
  const hidden: BoardTask = { ...created, id: "hidden-hold-fixture", text: "Hidden older work", hold: undefined, groupHidden: { at: created.createdAt, by: "operator", admitted: [] } };
  saveTasks([...loadTasks(), hidden]);
  const send = (row: BoardTask & { revision: string }, body: Record<string, unknown>) => PATCH(new NextRequest("http://localhost/api/tasks", { method: "PATCH", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify({ ...body, expectedProject: row.project, expectedRevision: row.revision }) }), { params: Promise.resolve({ id: row.id }) });
  const movedResponse = await send(created, { status: "assigned" });
  expect(movedResponse.status).toBe(200);
  const moved = (await movedResponse.json()).task;
  expect(moved.hold).toBeUndefined();
  const restoredResponse = await send(moved, { status: "blocked", restoreHold: created.hold });
  expect(restoredResponse.status).toBe(200);
  const restored = (await restoredResponse.json()).task;
  expect(restored.hold).toEqual(created.hold);
  expect(restored.status).toBe("inbox");
  const editedResponse = await send(restored, { hold: { kind: "external", note: "I will check the prerequisite" } });
  expect(editedResponse.status).toBe(200);
  const edited = (await editedResponse.json()).task as BoardTask;
  expect(edited).toMatchObject({ status: "inbox", hold: { kind: "external", by: "operator" } });
  const listed = await route.GET(new NextRequest("http://localhost/api/tasks"));
  const rows = (await listed.json()).tasks as BoardTask[];
  expect(rows.find(row => row.id === created.id)?.hold).toEqual(edited.hold);
  expect(rows.find(row => row.id === hidden.id)?.hold).toBeUndefined();
  expect(rows.find(row => row.id === hidden.id)?.groupHidden).toEqual(hidden.groupHidden);
});

test("REST round-trips the 5-of-8 checklist through create, patch and list", async () => {
  const { PATCH } = await import("./[id]/route");
  const steps = [
    ...Array.from({ length: 5 }, (_, index) => ({ id: `fixed-${index + 1}`, text: `Fixed cause ${index + 1}`, state: "done" })),
    ...Array.from({ length: 3 }, (_, index) => ({ id: `open-${index + 1}`, text: `Remaining cause ${index + 1}`, state: "open", hold: { kind: "worker", note: "When capacity is free" } })),
  ];
  const createdResponse = await route.POST(new NextRequest("http://localhost/api/tasks", { method: "POST", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify({ project: "motion-fixture", text: "Resolve the audit", placement: "unplaced", steps }) }));
  expect(createdResponse.status).toBe(200);
  const created = (await createdResponse.json()).task as BoardTask & { revision: string };
  expect(created.steps).toHaveLength(8);
  const patchedResponse = await PATCH(new NextRequest("http://localhost/api/tasks", { method: "PATCH", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify({ steps, expectedProject: created.project, expectedRevision: created.revision }) }), { params: Promise.resolve({ id: created.id }) });
  expect(patchedResponse.status).toBe(200);
  const patched = (await patchedResponse.json()).task as BoardTask;
  expect(patched.steps).toHaveLength(8);
  expect(patched.steps?.[0]).toMatchObject({ id: "fixed-1", state: "done" });
  expect(patched.steps?.[5]).toMatchObject({ id: "open-1", state: "open", hold: { kind: "worker", note: "When capacity is free", by: "operator" } });
  const listed = await route.GET(new NextRequest("http://localhost/api/tasks"));
  expect(((await listed.json()).tasks as BoardTask[]).find(row => row.id === created.id)?.steps).toEqual(patched.steps);
});

test("REST replaces and clears the status note, deriving the operator author", async () => {
  const { PATCH } = await import("./[id]/route");
  const now = "2026-10-02T10:00:00.000Z";
  const task: BoardTask = { id: "note-rest", project: "viewer", text: "Review the card", status: "inbox", placement: "unplaced", assignments: [], createdAt: now, updatedAt: now };
  saveTasks([task]);
  const patch = (body: unknown) => PATCH(new NextRequest("http://localhost/api/tasks/note-rest", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" } }), { params: Promise.resolve({ id: task.id }) });
  const response = await patch({ note: "Waiting for review.", author: { kind: "agent" }, updatedAt: "spoof" });
  expect(response.status).toBe(200);
  const written = await response.json();
  expect(written.task.note).toMatchObject({ text: "Waiting for review.", author: { kind: "operator" } });
  expect(written.task.note.updatedAt).not.toBe("spoof");
  const read = await route.GET(new NextRequest("http://localhost/api/tasks"));
  expect((await read.json()).tasks[0].note).toEqual(written.task.note);
  expect((await patch({ note: "x".repeat(281) })).status).toBe(400);
  expect((await patch({ note: null })).status).toBe(200);
  expect(loadTasks()[0]!.note).toBeUndefined();
});


test("operator creates without a picked date receive a fresh 72-hour default", async () => {
  const { updateOperatorSettings } = await import("@/lib/operator/settings");
  const { defaultTaskDue } = await import("@/lib/tasks/helpers");
  const now = new Date("2026-10-23T10:12:34.567Z");
  setSystemTime(now);
  try {
    expect(updateOperatorSettings({ timeZone: "Asia/Tokyo" })).not.toBeNull();
    const request = (body: object) => new NextRequest("http://localhost/api/tasks", { method: "POST", headers: { "content-type": "application/json", host: "localhost" }, body: JSON.stringify(body) });
    const body = { project: "operator-default", text: "New dated work", placement: "unplaced", clientRequestId: "operator-default-date", defaultDue: false };
    const response = await route.POST(request(body));
    expect(response.status).toBe(200);
    const first = (await response.json()).task;
    expect(first).toMatchObject(defaultTaskDue(now.getTime(), "Asia/Tokyo"));
    setSystemTime(new Date("2026-10-30T10:12:34.567Z"));
    const replay = await route.POST(request(body));
    expect((await replay.json()).task).toMatchObject({ id: first.id, dueAt: first.dueAt });
    const fresh = await route.POST(request({ ...body, clientRequestId: "operator-default-fresh" }));
    expect((await fresh.json()).task.dueAt).toBe("2026-11-02T11:00:00.000Z");
    const picked = await route.POST(request({ ...body, clientRequestId: "operator-picked", dueAt: "2026-11-04T10:00:00Z", dueTz: "Europe/Kyiv" }));
    expect((await picked.json()).task).toMatchObject({ dueAt: "2026-11-04T10:00:00.000Z", dueTz: "Europe/Kyiv" });
  } finally { setSystemTime(); }
});

/* The board summary's lazy reads (docs/design/board-cold-load-summary.md):
   full records by id, and older finished tasks paged newest first. */
function finished(id: string, doneAt: string, project = "viewer"): BoardTask {
  return {
    id, project, status: "done", text: `Finished ${id}`, details: `Details of ${id}`, placement: "unplaced", assignments: [],
    doneAt, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: doneAt,
  };
}
const pageRows = [
  finished("page-a", "2026-11-20T00:00:00.000Z"),
  finished("page-b", "2026-11-21T00:00:00.000Z"),
  finished("page-c", "2026-11-21T00:00:00.000Z"),
  finished("page-d", "2026-11-22T00:00:00.000Z"),
  finished("page-e", "2026-11-29T00:00:00.000Z"),
  finished("page-other", "2026-11-19T00:00:00.000Z", "elsewhere"),
  { ...finished("page-open", "2026-11-01T00:00:00.000Z"), status: "inbox" as const, doneAt: undefined },
];
const read = async (query: string) => {
  const response = await route.GET(new NextRequest(`http://localhost/api/tasks${query}`));
  return { status: response.status, body: await response.json() as { tasks?: BoardTask[]; nextCursor?: string | null; error?: string } };
};

test("GET with no query still answers every task, unpaged", async () => {
  saveTasks(pageRows);
  savePipelines([]);
  const { status, body } = await read("");
  expect(status).toBe(200);
  expect(body.tasks!.map(task => task.id).sort()).toEqual(pageRows.map(task => task.id).sort());
  expect(body).not.toHaveProperty("nextCursor");
});

test("GET by id answers those full records, the stored revision included", async () => {
  saveTasks(pageRows);
  savePipelines([]);
  const { body } = await read("?id=page-b&id=page-open&id=missing");
  expect(body.tasks!.map(task => task.id).sort()).toEqual(["page-b", "page-open"]);
  const stored = loadTasks().find(task => task.id === "page-b") as BoardTask & { revision: string };
  const answered = body.tasks!.find(task => task.id === "page-b") as BoardTask & { revision: string };
  expect(answered.details).toBe("Details of page-b");
  expect(answered.revision).toBe(stored.revision);
});

test("keyed pages apply project, status and time filters before choosing the cursor", async () => {
  saveTasks(pageRows);
  savePipelines([]);
  const query = "?id=page-open&id=page-b&id=page-d&id=page-e&id=page-other&id=page-b&project=viewer&status=done&doneBefore=2026-11-28T00:00:00.000Z&limit=1";
  const first = await read(query);
  expect(first.status).toBe(200);
  expect(first.body.tasks?.map(row => row.id)).toEqual(["page-d"]);
  expect(first.body.nextCursor).toBeTruthy();
  const second = await read(query + "&cursor=" + first.body.nextCursor);
  expect(second.status).toBe(200);
  expect(second.body.tasks?.map(row => row.id)).toEqual(["page-b"]);
  expect(second.body.nextCursor).toBeNull();
});

test("GET pages finished tasks before a bound, newest first, through every page exactly once", async () => {
  saveTasks(pageRows);
  savePipelines([]);
  const seen: string[] = [];
  let cursor: string | null | undefined;
  let pages = 0;
  do {
    const { status, body } = await read(`?project=viewer&status=done&doneBefore=2026-11-28T00:00:00.000Z&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
    expect(status).toBe(200);
    seen.push(...body.tasks!.map(task => task.id));
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor && pages < 10);
  // Equal finish times fall back to the id, descending.
  expect(seen).toEqual(["page-d", "page-c", "page-b", "page-a"]);
  expect(pages).toBe(2);
  // A paging parameter alone pages at the default size, and its last page says so.
  const { body } = await read("?doneBefore=2026-11-28T00:00:00.000Z");
  expect(body.tasks!.map(task => task.id)).toEqual(["page-d", "page-c", "page-b", "page-a", "page-other"]);
  expect(body.nextCursor).toBeNull();
});

test("GET refuses bad paging input and a cursor it did not issue", async () => {
  saveTasks(pageRows);
  savePipelines([]);
  const issued = (await read("?doneBefore=2026-11-28T00:00:00.000Z&limit=1")).body.nextCursor!;
  const coded = (text: string) => Buffer.from(text, "utf8").toString("base64url");
  const forged = [
    "no separator", "[]", "{}", "null", '["2026-11-22",1]', '[1,"a","b"]', '[1,2]', '[1e99,"a"]', ' [1,"a"]', '[1.0,"a"]',
  ].map(text => `?cursor=${coded(text)}`);
  for (const query of [
    "?limit=0", "?limit=101", "?limit=two", "?limit=1&limit=2", "?doneBefore=yesterday", "?doneBefore=2026-11-28",
    "?cursor=not*base64", "?cursor=", `?cursor=${issued}=`, `?cursor=${issued}&cursor=${issued}`, ...forged,
    "?id=", `?${Array.from({ length: 51 }, (_, index) => `id=t${index}`).join("&")}`, "?pageSize=2",
  ]) {
    const { status, body } = await read(query);
    expect({ query, status }).toEqual({ query, status: 400 });
    expect(typeof body.error).toBe("string");
  }
  expect((await read(`?cursor=${issued}`)).status).toBe(200);
});

test("a page ending at a legacy offset timestamp issues a cursor the route accepts", async () => {
  /* A persisted record with an offset stamp and no doneAt sorts by instant. */
  saveTasks([
    finished("page-new", "2026-11-23T00:00:00.000Z"),
    { ...finished("page-legacy", "2026-11-21T22:00:00.000Z"), doneAt: undefined, updatedAt: "2026-11-22T00:00:00+02:00" },
    finished("page-old", "2026-11-20T00:00:00.000Z"),
  ]);
  savePipelines([]);
  const seen: string[] = [];
  let cursor: string | null | undefined;
  for (let pages = 0; pages < 5; pages += 1) {
    const { status, body } = await read(`?status=done&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
    expect(status).toBe(200);
    seen.push(...body.tasks!.map(task => task.id));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  expect(seen).toEqual(["page-new", "page-legacy", "page-old"]);
});

test("every id the store holds can end a page, whatever characters it has", async () => {
  const ids = ["plain", "pipe|in|it", "|", "quote\"and\\slash", "naïve-идея-📌", " spaced id ", "x".repeat(2_000), "line\nbreak"];
  const at = "2026-11-21T00:00:00.000Z";
  // The last one carries the offset stamp of an older writer, at the same instant.
  saveTasks([...ids.map(id => finished(id, at)), { ...finished("legacy|offset", at), doneAt: undefined, updatedAt: "2026-11-21T02:00:00+02:00" }]);
  savePipelines([]);
  const seen: string[] = [];
  let cursor: string | null | undefined;
  for (let pages = 0; pages < 20; pages += 1) {
    const { status, body } = await read(`?status=done&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
    expect({ after: seen.at(-1), status }).toEqual({ after: seen.at(-1), status: 200 });
    seen.push(...body.tasks!.map(task => task.id));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  expect(seen).toHaveLength(ids.length + 1);
  expect([...seen].sort()).toEqual([...ids, "legacy|offset"].sort());
  // Each row a page handed out opens through its own id, exactly as stored.
  for (const id of seen) {
    for (const query of [`?id=${encodeURIComponent(id)}`, `?${new URLSearchParams({ id }).toString()}`]) {
      const { status, body } = await read(query);
      expect({ id, status, tasks: body.tasks?.map(task => task.id) }).toEqual({ id, status: 200, tasks: [id] });
      expect(body.tasks![0]!.details).toBe(`Details of ${id}`);
    }
  }
});

test("an id with surrounding whitespace and its trimmed sibling are two tasks, each read by its own id", async () => {
  const at = "2026-11-21T00:00:00.000Z";
  saveTasks([finished(" spaced id ", at), finished("spaced id", at), finished("\ttabbed", at)]);
  savePipelines([]);
  const ids = async (query: string) => (await read(query)).body.tasks?.map(task => task.id);
  expect(await ids("?id=%20spaced%20id%20")).toEqual([" spaced id "]);
  expect(await ids("?id=spaced%20id")).toEqual(["spaced id"]);
  expect(await ids("?id=%20spaced%20id")).toEqual([]);
  expect(await ids("?id=%09tabbed")).toEqual(["\ttabbed"]);
  expect(await ids("?id=tabbed")).toEqual([]);
  expect((await ids("?id=%20spaced%20id%20&id=spaced%20id"))!.sort()).toEqual([" spaced id ", "spaced id"]);
  // A page names the exact id, and that id opens the same row.
  const page = await read("?status=done&limit=1");
  const first = page.body.tasks![0]!.id;
  expect(await ids(`?id=${encodeURIComponent(first)}`)).toEqual([first]);
  // Whitespace alone is an id like any other; only the empty one is refused.
  expect((await read("?id=%20")).status).toBe(200);
  expect((await read("?id=")).status).toBe(400);
  expect((await read("?id=page-a&id=")).status).toBe(400);
});

test("a keyed or paged read carries the resolved links of exactly the tasks it answers", async () => {
  saveTasks([
    { ...finished("linked-old", "2026-11-20T00:00:00.000Z"), workLinks: [{ repository: "owner/repo", number: 7, kind: "issue", addedAt: "2026-11-20T00:00:00.000Z", addedBy: "operator" }] },
    { ...finished("linked-private", "2026-11-21T00:00:00.000Z", "elsewhere"), workLinks: [{ repository: "owner/repo", number: 8, kind: "issue", addedAt: "2026-11-20T00:00:00.000Z", addedBy: "operator" }] },
    finished("plain", "2026-11-22T00:00:00.000Z"),
  ]);
  savePipelines([]);
  const keyed = (await read("?id=linked-old&id=plain")).body as { tasks: BoardTask[]; workLinks?: Record<string, { links: Array<{ number: number }> }> };
  expect(Object.keys(keyed.workLinks ?? {})).toEqual(["linked-old"]);
  expect(keyed.workLinks!["linked-old"]!.links.map(link => link.number)).toEqual([7]);
  const paged = (await read("?project=viewer&status=done&doneBefore=2026-11-28T00:00:00.000Z")).body as { workLinks?: Record<string, unknown> };
  expect(Object.keys(paged.workLinks ?? {})).toEqual(["linked-old"]);
  // The unfiltered list stays as it was.
  expect(await read("")).toMatchObject({ body: { tasks: expect.any(Array) } });
  expect((await read("")).body).not.toHaveProperty("workLinks");
});

test("list, keyed and paged reads keep the request mark and omit the operator's words", async () => {
  const at = "2026-11-20T00:00:00.000Z";
  saveTasks([{ ...finished("marked", at), operatorRequest: {
    askedAt: at, markedAt: at, via: "board", markedBy: { kind: "operator" }, quote: "Original request",
  } }]);
  for (const query of ["", "?id=marked", "?project=viewer&status=done&doneBefore=2026-11-28T00:00:00.000Z"]) {
    expect((await read(query)).body).toMatchObject({ tasks: [{ id: "marked", operatorRequest: { askedAt: at, quote: null } }] });
  }
  expect(loadTasks()[0]?.operatorRequest?.quote).toBe("Original request");
});

/* Last in the file: it claims an owner, which puts this sandbox in team mode. */
test("only the owner's create in Assigned is stamped as an operator request", async () => {
  const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
  const { internalServiceHeaders } = await import("@/lib/agent/callerClaims");
  const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { mintSession, MEMBER_COOKIE } = await import("@/lib/team/sessions");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const now = new Date("2026-12-09T10:00:00.000Z");
  setSystemTime(now);
  savePipelines([]);
  saveTasks([]);
  let sequence = 0;
  const create = async (status: string | undefined, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) => route.POST(new NextRequest("http://localhost/api/tasks", {
    method: "POST", headers: { "content-type": "application/json", host: "localhost", ...headers },
    body: JSON.stringify({ project: "request-fixture", text: `Ask ${++sequence}`, placement: "unplaced", ...(status ? { status } : {}), ...extra }),
  }));
  const made = async (response: Response) => {
    expect(response.status).toBe(200);
    return (await response.json()).task as BoardTask;
  };
  try {
    const solo = await made(await create("assigned"));
    expect(solo.status).toBe("assigned");
    expect(solo.operatorRequest).toEqual({ askedAt: solo.createdAt, via: "board", quote: null, markedBy: { kind: "server" }, markedAt: solo.createdAt });
    expect(loadTasks().find(row => row.id === solo.id)?.operatorRequest).toEqual(solo.operatorRequest);

    const inbox = await made(await create(undefined));
    expect(inbox.status).toBe("inbox");
    expect(inbox.operatorRequest).toBeUndefined();

    const until = "2026-12-12T10:00:00.000Z";
    const held = await made(await create("assigned", {}, { hold: { kind: "postponed", note: "after the next window", until } }));
    expect(held).toMatchObject({ status: "assigned", hold: { kind: "postponed", until }, operatorRequest: { askedAt: held.createdAt, via: "board" } });
    expect(loadTasks().find(row => row.id === held.id)).toMatchObject({ status: "assigned", hold: held.hold, operatorRequest: held.operatorRequest });

    /* The body cannot declare the mark: this route passes no caller rule. */
    const declared = await create("assigned", {}, { operatorRequest: { askedAt: "2026-12-01", quote: "Do it" } });
    expect(declared.status).toBe(400);

    setCallerConversationResolverForTests(() => "conversation_agent");
    try {
      expect((await made(await create("assigned", { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) }))).operatorRequest).toBeUndefined();
    } finally {
      setCallerConversationResolverForTests(null);
    }
    expect((await made(await create("assigned", internalServiceHeaders("mcp")))).operatorRequest).toBeUndefined();

    const team = teamStore();
    const ownerId = `m_${"a".repeat(32)}`, memberId = `m_${"b".repeat(32)}`;
    const cookies = new Map<string, string>();
    for (const [id, role] of [[ownerId, "owner"], [memberId, "member"]] as const) {
      team.insertMember({ id, role, name: role, status: "active", color: "teal", telegram: null, createdAt: now.toISOString(), createdBy: "claim", revokedAt: null });
      cookies.set(id, `${MEMBER_COOKIE}=${mintSession(team, id, "claim", { surface: "desktop", browser: "chrome" }, now.getTime()).value}`);
    }
    const workspaceId = `w_${"d".repeat(32)}`;
    createWorkspace(team, team.owner()!, { id: workspaceId, name: "Request fixture", projects: ["request-fixture"] });
    team.putWorkspaceMember(workspaceId, memberId, "member", ownerId, now.toISOString());

    const byOwner = await made(await create("assigned", { cookie: cookies.get(ownerId)! }));
    expect(byOwner.operatorRequest).toMatchObject({ via: "board", markedBy: { kind: "server" }, askedAt: byOwner.createdAt });
    const byMember = await made(await create("assigned", { cookie: cookies.get(memberId)! }));
    expect(byMember.status).toBe("inbox");
    expect(byMember.operatorRequest).toBeUndefined();
  } finally {
    resetTeamStoreForTests();
    setSystemTime();
  }
});
