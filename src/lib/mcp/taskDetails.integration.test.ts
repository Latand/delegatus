import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
/**
 * Agent-facing `details` through both published surfaces (#1834): the MCP
 * `create_task` / `update_task` / `get_task` / `list_tasks` tools an agent
 * calls, and the HTTP POST/PATCH the board sends. The field is the agent's
 * context, and `text` stays the human's title and description, so what these
 * cases pin is the independence of the two on every surface — set, replace and
 * clear — plus the truncation `list_tasks` applies to keep its already large
 * answer bounded, and the guidance the tools publish about which is which.
 */
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { TaskWithRevision } from "@/lib/tasks/revision";

// Establish every state root before importing production bindings.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-details-")));
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) {
  const dir = path.join(sandbox, key);
  fs.mkdirSync(dir, { recursive: true });
  process.env[key] = dir;
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "runtime.sock");
process.env.LLV_RUNTIME_HOST_CONTROL_SOCKET = path.join(sandbox, "absent.sock");
const { persistProjectAliases } = await import("@/lib/projects/aliases");
expect(persistProjectAliases([
  { source: "details-project-fixture-old", target: "details-project", displayName: "details-project" },
  { source: "details-list-fixture-old", target: "details-list", displayName: "details-list" },
])).toBe(true);
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
for (const project of ["details-project", "details-list"]) {
  const clientRequestId = `details-seat-${project}`;
  const conversationId = `conversation-${project}`;
  beginOrchestratorSeatIntent({ project, mandate: "own the board", clientRequestId, mode: "existing", conversationId });
  completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null });
}
const { viewerMcpBindings, productionDomainDependencies } = await import("./bindings");
const { LIST_TASKS_DETAILS_CHARS } = await import("./bindings");
const { createMcpToolService, createViewerMcpServer, SqliteMcpReceiptStore } = await import("./server");
const { TASKS_FILE, loadTasks } = await import("@/lib/tasks/store");
const { NextRequest } = await import("next/server");
const { PATCH } = await import("@/app/api/tasks/[id]/route");
const { POST } = await import("@/app/api/tasks/route");
expect(TASKS_FILE.startsWith(sandbox + path.sep)).toBe(true);

const HUMAN = "Fold agent context away\nThe card reads for a human first.";
const CONTEXT = "Lane ffb09e5c. Fences: PipelineSection.tsx. Gates: tsc, tests by path, build, privacy.";

type TaskAnswer = {
  ok?: boolean;
  task: TaskWithRevision;
  tasks?: Array<TaskWithRevision & { detailsTruncated?: boolean }>;
  count?: number;
  replayed?: boolean;
  refined?: Array<{ taskId: string; result: string }>;
};

async function protocol(namespace: string, conversationId?: string) {
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, `receipts-${namespace}.sqlite`));
  const bindings = conversationId ? viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "agent", role: "builder", conversationId }),
  }) : viewerMcpBindings();
  const server = createViewerMcpServer(createMcpToolService(bindings, receipts));
  const client = new Client({ name: "task-details-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  let sequence = 0;
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: { ...(name === "create_task" || name === "update_task" ? { full: true } : {}), ...(name === "list_tasks" ? { compact: false } : {}), clientRequestId: `d1834-${namespace}-${++sequence}`, ...args } })).structuredContent as TaskAnswer;
  return { client, call, close: async () => { await client.close(); await server.close(); receipts.close(); } };
}

const json = (body: unknown, method: string) => new NextRequest("http://localhost/api/tasks", {
  method,
  headers: { "content-type": "application/json", host: "localhost" },
  body: JSON.stringify(body),
});

test("create_task carries details, update_task sets, replaces and clears it, and text is never touched", async () => {
  const p = await protocol("details");
  try {
    const created = await p.call("create_task", withTaskDue({ project: "details-project", text: HUMAN, details: CONTEXT }));
    expect(created.task.details).toBe(CONTEXT);
    expect(created.task.text).toBe(HUMAN);
    const id = created.task.id;

    /* An update carrying only details leaves the text byte for byte. */
    const replaced = await p.call("update_task", { taskId: id, details: "A shorter state card." });
    expect(replaced.task).toMatchObject({ details: "A shorter state card.", text: HUMAN });
    expect(loadTasks().find((row) => row.id === id)!.text).toBe(HUMAN);

    /* And the reverse: only text moves the human part. */
    const retitled = await p.call("update_task", { taskId: id, text: "A new human title\nAnd its description." });
    expect(retitled.task).toMatchObject({ text: "A new human title\nAnd its description.", details: "A shorter state card." });

    /* null clears it, and the row keeps no empty field behind. */
    const cleared = await p.call("update_task", { taskId: id, details: null });
    expect("details" in cleared.task).toBe(false);
    const stored = loadTasks().find((row) => row.id === id)!;
    expect("details" in stored).toBe(false);
    expect(stored.text).toBe("A new human title\nAnd its description.");

    /* get_task returns the whole field once it is written again. */
    await p.call("update_task", { taskId: id, details: CONTEXT });
    const read = await p.call("get_task", { taskId: id });
    expect(read.task.details).toBe(CONTEXT);
  } finally {
    await p.close();
  }
});

test("list_tasks truncates details and says so; get_task still answers with the whole of it", async () => {
  const p = await protocol("list");
  try {
    const long = "state ".repeat(LIST_TASKS_DETAILS_CHARS);
    const created = await p.call("create_task", withTaskDue({ project: "details-list", text: HUMAN, details: long }));
    const short = await p.call("create_task", withTaskDue({ project: "details-list", text: "Short one\nNo long context.", details: "brief" }));

    const listed = await p.call("list_tasks", { project: "details-list" });
    const cut = listed.tasks!.find((row) => row.id === created.task.id)!;
    expect(cut.details).toHaveLength(LIST_TASKS_DETAILS_CHARS);
    expect(long.startsWith(cut.details!)).toBe(true);
    expect(cut.detailsTruncated).toBe(true);
    /* A row that fits is returned as it is, with no marker. */
    const kept = listed.tasks!.find((row) => row.id === short.task.id)!;
    expect(kept.details).toBe("brief");
    expect(kept.detailsTruncated).toBeUndefined();
    /* Truncation is presentation of the answer, never of the stored row. */
    expect(loadTasks().find((row) => row.id === created.task.id)!.details).toBe(long.trim());
    expect((await p.call("get_task", { taskId: created.task.id })).task.details).toBe(long.trim());
  } finally {
    await p.close();
  }
});

test("the tools publish details as its own field, and say the text is the human's", async () => {
  const p = await protocol("schema");
  try {
    const { tools } = await p.client.listTools();
    for (const name of ["create_task", "update_task"]) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      const properties = tool.inputSchema.properties as Record<string, { type?: unknown; description?: string }>;
      expect(properties.details).toBeDefined();
    }
  } finally {
    await p.close();
  }
});

test("the HTTP surface accepts details on create and on patch, on the same terms", async () => {
  const created = await POST(json({ project: "details-http", text: HUMAN, details: CONTEXT, placement: "unplaced" }, "POST"));
  const createdBody = await created.json() as { task: TaskWithRevision };
  expect(createdBody.task.details).toBe(CONTEXT);

  const patched = await PATCH(json({ details: "Replaced by the operator." }, "PATCH"), { params: Promise.resolve({ id: createdBody.task.id }) });
  const patchedBody = await patched.json() as { task: TaskWithRevision };
  expect(patchedBody.task).toMatchObject({ details: "Replaced by the operator.", text: HUMAN });

  const cleared = await PATCH(json({ details: "" }, "PATCH"), { params: Promise.resolve({ id: createdBody.task.id }) });
  const clearedBody = await cleared.json() as { task: TaskWithRevision };
  expect("details" in clearedBody.task).toBe(false);
  expect(clearedBody.task.text).toBe(HUMAN);

  const refused = await PATCH(json({ details: 17 }, "PATCH"), { params: Promise.resolve({ id: createdBody.task.id }) });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ field: "details" });
});

async function placedTask(input: object): Promise<TaskAnswer> {
  const response = await POST(json({ ...input, placement: "unplaced" }, "POST"));
  expect(response.status).toBe(200);
  const answer = await response.json() as TaskAnswer;
  expect(answer).toMatchObject({ ok: true, task: { placement: "unplaced" } });
  return answer;
}

test("HTTP refuses a picture without placement before task or copy commit", async () => {
  const { reportMediaRows } = await import("@/lib/reportMedia/lookup");
  const file = path.join(sandbox, "LLV_STATE_DIR", "scratch", "rejected.png");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from([137,80,78,71,13,10,26,10]));
  try {
    const response = await POST(json({ project: "details-http", text: file, clientRequestId: "no-placement" }, "POST"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "task position is required" });
    expect(loadTasks().some(task => task.text === file)).toBe(false);
    expect(reportMediaRows().some(row => row.path === file)).toBe(false);
  } finally { fs.unlinkSync(file); }
});

test.each(["http", "mcp"] as const)("%s retains plain task pictures and a failed side stays missing on retry", async transport => {
  const { setSystemTime } = await import("bun:test");
  const { GET: tasksGET } = await import("@/app/api/tasks/route");
  const { GET: image } = await import("@/app/api/image/route");
  const { taskPictureLinks } = await import("@/lib/reportMedia/taskLink");
  const links = async (id: string) => {
    const response = await tasksGET(new NextRequest("http://localhost/api/tasks?id=" + id, { headers: { host: "localhost" } }));
    expect(response.status).toBe(200);
    return taskPictureLinks((await response.json()).tasks[0]).map(item => item.src);
  };
  const open = (src: string) => image(new NextRequest("http://localhost" + src, { headers: { host: "localhost" } }));
  const p = transport === "mcp" ? await protocol("material-tasks") : null;
  const dir = path.join(process.env.LLV_STATE_DIR!, "scratch", "task-" + transport);
  const a = path.join(dir, "a.png"), b = path.join(dir, "b.png"), c = path.join(dir, "c.png");
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const { pictureRaces } = await import("@/lib/reportMedia/pictureRace.fixture");
    let raceTask = "";
    let failureLinks: string[] = [];
    for (const kind of ["create", "update"]) {
      await pictureRaces(path.join(dir, kind), async details => {
        if (kind === "create") {
          const body = withTaskDue({ project: "details-project", text: "Intake", details, clientRequestId: "race-create-" + transport });
          const answer: TaskAnswer = p ? await p.call("create_task", body) : await placedTask(body);
          raceTask = answer.task.id;
        } else if (p) expect((await p.call("update_task", { taskId: raceTask, details, clientRequestId: "race-update" })).task.details).toBe(details);
        else expect((await PATCH(json({ details }, "PATCH"), { params: Promise.resolve({ id: raceTask }) })).ok).toBe(true);
        const urls = await links(raceTask);
        expect(urls).toHaveLength(5);
        failureLinks = urls;
        return async name => {
          const url = urls.find(src => new URL(src, "http://localhost").searchParams.get("path") === name)!;
          const response = await open(url);
          if (!response.ok) return (await response.json()).error;
          await response.arrayBuffer();
          return new URL(url, "http://localhost").searchParams.get("mention")!;
        };
      });
    }
    setSystemTime(new Date("2098-12-14T10:00:00Z"));
    fs.writeFileSync(a, bytes);
    const input = withTaskDue({ project: "details-project", text: "Frame " + a, details: b, clientRequestId: "pictures-" + transport });
    const create = () => p ? p.call("create_task", input) : placedTask(input);
    const id = (await create()).task.id;
    const initial = await links(id);
    expect(initial).toHaveLength(2);
    expect(Buffer.from(await (await open(initial[0]!)).arrayBuffer())).toEqual(bytes);
    expect((await (await open(initial[1]!)).json()).error).toBe("unavailable-missing");
    fs.unlinkSync(a);
    fs.writeFileSync(b, bytes);
    const replay = await create();
    expect(replay.task.id).toBe(id);
    if (p) expect(replay.replayed).toBe(true);
    expect(await links(id)).toEqual(initial);
    expect((await open(initial[1]!)).status).toBe(404);
    fs.writeFileSync(c, bytes);
    const update = { details: c + " " + path.join(dir, "missing.png") };
    const refused = { details: c, expectedProject: "details-project", expectedRevision: "stale-revision" };
    if (p) {
      const result = await p.client.callTool({ name: "update_task",
        arguments: { taskId: id, ...refused, clientRequestId: "stale-update" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("TASK_REVISION_MISMATCH");
    } else {
      const result = await PATCH(json(refused, "PATCH"), { params: Promise.resolve({ id }) });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ code: "TASK_REVISION_MISMATCH" });
    }
    expect(await links(id)).toEqual(initial);
    const { reportMediaRows } = await import("@/lib/reportMedia/lookup");
    expect(reportMediaRows().some(row => row.path === c)).toBe(false);
    const change = async (repeated = false) => {
      if (p) {
        const answer = await p.call("update_task", { taskId: id, clientRequestId: "pictures-update", ...update });
        expect(answer.task.details).toBe(update.details);
        expect(answer.replayed).toBe(repeated);
      } else {
        // PATCH repeats content. It has no create or MCP receipt key.
        const response = await PATCH(json(update, "PATCH"), { params: Promise.resolve({ id }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ task: update });
      }
    };
    await change();
    const updated = await links(id);
    expect(updated).toHaveLength(3);
    expect(updated[0]).toBe(initial[0]!);
    fs.writeFileSync(c, Buffer.concat([bytes, Buffer.from("replacement")]));
    await change(true);
    expect(await links(id)).toEqual(updated);
    expect((await open(initial[1]!)).status).toBe(404);
    for (const bad of [updated[1]! + "&live=1", updated[1]! + "&pictureTask=" + id, updated[1]! + "&taskId=" + id,
      updated[1]!.replace("pictureTask=" + id, "pictureTask=" + raceTask), updated[1]!.replace("&pictureTask=" + id, ""),
      updated[1]!.replace("pictureTask=" + id, "taskId=" + id)]) {
      expect((await open(bad)).ok).toBe(false);
    }
    const restart = async (revoked: boolean) => {
      const child = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { NextRequest } from "next/server";
      import { GET as image } from "@/app/api/image/route";
      import { GET as tasks } from "@/app/api/tasks/route";
      import { taskPictureLinks } from "@/lib/reportMedia/taskLink";
      const request = src => new NextRequest("http://localhost" + src, { headers: { host: "localhost" } });
      const response = await tasks(request("/api/tasks?id=" + process.env.TEST_TASK));
      const links = taskPictureLinks((await response.json()).tasks[0]);
      assert.deepEqual(links.map(item => item.src), JSON.parse(process.env.TEST_LINKS));
      for (const [i, link] of links.slice(0, 2).entries()) {
        const original = await image(request(link.src));
        if (i === 1 && process.env.TEST_REVOKED === "yes") {
          assert.equal(original.status, 404);
          continue;
        }
        assert.equal(original.status, 200);
        assert.deepEqual(Buffer.from(await original.arrayBuffer()), Buffer.from([137,80,78,71,13,10,26,10]));
      }
      assert.equal((await image(request(links[2].src))).status, 404);
      const failures = JSON.parse(process.env.TEST_FAILURES);
      for (const [i, reason] of ["write", "changed", "changed", null, "changed"].entries()) {
        const response = await image(request(failures[i]));
        if (reason) assert.equal((await response.json()).error, "unavailable-" + reason);
        else {
          assert.equal(response.status, 200);
          await response.arrayBuffer();
        }
      }
    `], { env: { ...process.env, TEST_TASK: id, TEST_LINKS: JSON.stringify(updated),
        TEST_FAILURES: JSON.stringify(failureLinks), TEST_REVOKED: revoked ? "yes" : "no" }, stdout: "ignore", stderr: "pipe" });
      const [diagnostic, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(code, diagnostic).toBe(0);
    };
    await restart(false);
    // A neighbouring policy-two row names identical bytes. Revoke this row only.
    const { reportMediaRoot } = await import("@/lib/reportMedia/lookup");
    const index = path.join(reportMediaRoot(), "index.json");
    const rows = JSON.parse(fs.readFileSync(index, "utf8"));
    const target = rows.find((row: { path: string }) => row.path === c);
    const { GET: artifact } = await import("@/app/api/artifact/route");
    const direct = new URLSearchParams({ path: path.join(reportMediaRoot(), target.file) });
    for (const [route, get] of [["image", image], ["artifact", artifact]] as const) {
      expect((await get(new NextRequest("http://localhost/api/" + route + "?" + direct,
        { headers: { host: "localhost" } }))).ok).toBe(false);
    }
    const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
    expect((await image(new NextRequest("http://localhost" + updated[1]!, {
      headers: { host: "localhost", [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture" },
    }))).ok).toBe(false);
    // A pre-marker task row still needs its exact task link and source
    // policy when read on the board. It carries no origin claim.
    delete target.taskPicture;
    delete target.identity;
    delete target.source;
    fs.writeFileSync(index + ".next", JSON.stringify(rows));
    fs.renameSync(index + ".next", index);
    const { MATERIAL_HEADER } = await import("@/lib/artifact/materialSource");
    const legacy = await image(new NextRequest("http://localhost" + updated[1]!, {
      headers: { host: "localhost", [MATERIAL_HEADER]: "1" },
    }));
    expect(legacy.status).toBe(200);
    expect(JSON.parse(legacy.headers.get(MATERIAL_HEADER)!)).toMatchObject({ source: { kind: "unknown" } });
    expect(Buffer.from(await legacy.arrayBuffer())).toEqual(bytes);
    expect((await image(new NextRequest("http://localhost" + updated[1]!, {
      headers: { host: "localhost", [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture" },
    }))).ok).toBe(false);
    const noTask = new URL(updated[1]!, "http://localhost");
    noTask.searchParams.delete("pictureTask");
    const wrong = new URL(noTask);
    wrong.searchParams.set("pictureTask", raceTask);
    for (const [route, get] of [["image", image], ["artifact", artifact]] as const) {
      for (const query of [noTask.searchParams, wrong.searchParams, direct]) {
        for (const capability of [false, true]) {
          const headers = { host: "localhost", ...(capability ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture" } : {}) };
          expect((await get(new NextRequest("http://localhost/api/" + route + "?" + query, { headers }))).ok).toBe(false);
        }
      }
    }
    await restart(false);
    target.hiddenPathPolicy = 1;
    target.taskPicture = true;
    fs.writeFileSync(index + ".next", JSON.stringify(rows));
    fs.renameSync(index + ".next", index);
    await change(true);
    expect(await links(id)).toEqual(updated);
    await restart(true);
    expect(reportMediaRows().filter(row => row.path === c)).toHaveLength(1);
    expect((await open(updated[1]!)).status).toBe(404);
    expect(Buffer.from(await (await open(updated[0]!)).arrayBuffer())).toEqual(bytes);
  } finally { setSystemTime(); await p?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("expired task admission survives create replay and a newly occupied path", async () => {
  const { spyOn } = await import("bun:test");
  const { taskPictureLinks } = await import("@/lib/reportMedia/taskLink");
  const { GET: image } = await import("@/app/api/image/route");
  const name = path.join(sandbox, "LLV_STATE_DIR", "scratch", "expired.png");
  const input = { project: "details-http", text: "Expired frame " + name, clientRequestId: "expiry-replay" };
  const submit = async () => {
    const { task } = await placedTask(input);
    const url = taskPictureLinks(task)[0]!.src;
    expect(new URL(url, "http://localhost").searchParams.get("mention")).toMatch(/^[a-f0-9]{64}$/);
    return url;
  };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const expired = AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  const hook = spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 10_000 ? expired : timeout(ms));
  let original: string;
  try { original = await submit(); } finally { hook.mockRestore(); }
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, Buffer.from([137,80,78,71,13,10,26,10]));
  try {
    expect(await submit()).toBe(original);
    const response = await image(new NextRequest("http://localhost" + original, { headers: { host: "localhost" } }));
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("unavailable-expired");
  } finally { fs.unlinkSync(name); }
});

test("MCP refine binds the linked placeholder once and a cold board reads the original", async () => {
  const { setSystemTime } = await import("bun:test");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { taskPictureLinks } = await import("@/lib/reportMedia/taskLink");
  const { reportMediaRows } = await import("@/lib/reportMedia/lookup");
  const at = "2098-12-14T11:00:00Z";
  const taskId = "task-refine-picture";
  const conversationId = "conversation_refine_picture";
  const file = path.join(sandbox, "LLV_STATE_DIR", "scratch", "refine.png");
  const bytes = Buffer.from([137,80,78,71,13,10,26,10,7]);
  const p = await protocol("refinement", conversationId);
  try {
    setSystemTime(new Date(at));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    saveTasks([...loadTasks(), { id: taskId, project: "details-project", text: "Placeholder",
      status: "assigned", placement: "unplaced", createdAt: at, updatedAt: at,
      origin: { kind: "conversation", key: conversationId, refinement: "pending" },
      assignments: [{ conversationId, path: null, panePid: null, state: "linked", error: null, at }] }]);
    const args = { taskId, clientRequestId: "refine-picture", refine: { text: "Result\n" + file } };
    const outsider = await protocol("refinement-denied", "conversation_unlinked");
    try {
      const denied = await outsider.client.callTool({ name: "update_task",
        arguments: { ...args, clientRequestId: "refine-denied" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("only a conversation linked to the task");
      expect(loadTasks().find(task => task.id === taskId)?.origin?.refinement).toBe("pending");
      expect(reportMediaRows().some(row => row.path === file)).toBe(false);
    } finally { await outsider.close(); }
    expect(await p.call("update_task", args)).toMatchObject({ replayed: false, refined: [{ taskId, result: "applied" }] });
    const links = () => taskPictureLinks(loadTasks().find(task => task.id === taskId)!);
    const original = links();
    expect(original).toHaveLength(1);
    fs.unlinkSync(file);
    expect(await p.call("update_task", args)).toMatchObject({ replayed: true });
    expect(await p.call("update_task", { ...args, clientRequestId: "refine-again" }))
      .toMatchObject({ refined: [{ taskId, result: "replayed" }] });
    expect(await p.call("update_task", { ...args, clientRequestId: "retitle", refine: { text: "Different" } }))
      .toMatchObject({ refined: [{ taskId, result: "already-named" }] });
    expect(links()).toEqual(original);
    expect(reportMediaRows().filter(row => row.path === file)).toHaveLength(1);
    const child = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { NextRequest } from "next/server";
      import { GET as tasks } from "@/app/api/tasks/route";
      import { GET as image } from "@/app/api/image/route";
      import { taskPictureLinks } from "@/lib/reportMedia/taskLink";
      const request = src => new NextRequest("http://localhost" + src, { headers: { host: "localhost" } });
      const response = await tasks(request("/api/tasks?id=" + process.env.TEST_TASK));
      assert.equal(response.status, 200);
      const links = taskPictureLinks((await response.json()).tasks[0]);
      assert.deepEqual(links, JSON.parse(process.env.TEST_LINKS));
      const picture = await image(request(links[0].src));
      assert.equal(picture.status, 200);
      assert.deepEqual(Buffer.from(await picture.arrayBuffer()), Buffer.from([137,80,78,71,13,10,26,10,7]));
    `], { env: { ...process.env, TEST_TASK: taskId, TEST_LINKS: JSON.stringify(original) }, stdout: "ignore", stderr: "pipe" });
    const [diagnostic, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code, diagnostic).toBe(0);
  } finally { setSystemTime(); await p.close(); fs.rmSync(file, { force: true }); }
}, 30_000);

test.each(["marked", "legacy", "done", "before", "only-source"] as const)("%s grants are independent across replay and fresh processes", async mode => {
  const root = fs.mkdtempSync(path.join(sandbox, "grants-"));
  const env = { ...process.env, HOME: root, LLV_STATE_DIR: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"), XDG_CONFIG_HOME: path.join(root, "config"),
    LLV_EVIDENCE_ROOTS: path.join(root, "sources") };
  try {
    const phases = ["grant", "revoked-source", "revoked-task", "restored"];
    if (mode === "legacy") phases.push("detached");
    else if (mode !== "marked") phases.push("retired", "retired-cold");
    for (const phase of phases) {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../reportMedia/taskAccess.fixture.ts"), root, phase, mode],
        { env, stdout: "ignore", stderr: "pipe" });
      const [diagnostic, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(code, phase + " " + diagnostic).toBe(0);
    }
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}, 30_000);

test("a stream reuses the unchanged task and stops when PATCH removes the picture", async () => {
  const { setSystemTime, spyOn } = await import("bun:test");
  const tasks = await import("@/lib/tasks/store");
  const { taskPictureLinks } = await import("@/lib/reportMedia/taskLink");
  const { GET } = await import("@/app/api/image/route");
  const file = path.join(sandbox, "LLV_STATE_DIR", "scratch", "stream.png");
  const bytes = Buffer.alloc(16 * 1024 * 1024);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  const input = { project: "details-http", text: "Stream\n" + file, clientRequestId: "stream-task" };
  try {
    setSystemTime(new Date("2098-12-14T12:00:00Z"));
    const { task } = await placedTask(input);
    const url = taskPictureLinks(task)[0]!.src;
    fs.unlinkSync(file);
    const read = () => GET(new NextRequest("http://localhost" + url, { headers: { host: "localhost" } }));
    const { Database } = await import("bun:sqlite");
    const loads = spyOn(tasks, "loadTasksByIds");
    try {
      const first = await read();
      expect(first.status).toBe(200);
      const state = await import("@/lib/state/sqliteStateStore");
      const asyncFiles = (await import("node:fs/promises")).default;
      const revisions = spyOn(state, "readStateCollectionRevisions");
      const queries = spyOn(Database.prototype, "query");
      const stats = spyOn(fs, "statSync");
      const reads = spyOn(fs, "readFileSync");
      const asyncStats = spyOn(asyncFiles, "stat");
      try {
        expect(Buffer.from(await first.arrayBuffer()).equals(bytes)).toBe(true);
        expect(loads).toHaveBeenCalledTimes(1);
        expect(revisions).toHaveBeenCalledTimes(0);
        expect(queries).toHaveBeenCalledTimes(0);
        expect(stats).toHaveBeenCalledTimes(0);
        expect(reads).toHaveBeenCalledTimes(0);
        expect(asyncStats.mock.calls.length).toBeGreaterThan(0);
      } finally {
        asyncStats.mockRestore();
        reads.mockRestore();
        stats.mockRestore();
        queries.mockRestore();
        revisions.mockRestore();
      }
    } finally { loads.mockRestore(); }
    const next = await read();
    expect(next.status).toBe(200);
    const reader = next.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      const change = await PATCH(json({ text: "Removed" }, "PATCH"), { params: Promise.resolve({ id: task.id }) });
      expect(change.status).toBe(200);
      const drain = async () => { while (!(await reader.read()).done) { /* allow a queued block */ } };
      await expect(drain()).rejects.toThrow("task picture unavailable");
      expect((await placedTask(input)).task.id).toBe(task.id);
      expect((await read()).status).toBe(404);
    } finally { await reader.cancel().catch(() => {}); }
  } finally { setSystemTime(); fs.rmSync(file, { force: true }); }
}, 30_000);

const caches = ["delegatus", "agent-log-viewer", "live-log-viewer"];
test.each(caches.flatMap(active => [false, true].map(linked => ({ active, linked }))))("capture excludes active and inactive caches %j", async ({ active, linked }) => {
  const { reportMediaRoot, reportMediaRows } = await import("@/lib/reportMedia/lookup");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { setSystemTime } = await import("bun:test");
  const at = "2098-12-14T11:00:00Z";
  const old = process.env.XDG_CACHE_HOME!;
  const suffix = active + (linked ? "-linked" : "-plain");
  const root = path.join(process.env.LLV_STATE_DIR!, "scratch", "capture-" + suffix);
  const cache = path.join(root, "cache");
  const conversationId = "conversation_cache_" + suffix.replaceAll("-", "_");
  const p = await protocol("cache-" + suffix, conversationId);
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  try {
    setSystemTime(new Date(at));
    process.env.XDG_CACHE_HOME = cache;
    const paths: string[] = [];
    // A real preferred directory wins. A preferred symlink loses to a
    // real legacy installation. The former name also wins by fallback.
    fs.mkdirSync(cache, { recursive: true });
    for (const name of caches) {
      if (active === "live-log-viewer" && name !== active) continue;
      const real = path.join(root, "physical", name);
      fs.mkdirSync(real, { recursive: true });
      if (active === "agent-log-viewer" && name === "delegatus") {
        const inactive = path.join(root, "inactive");
        fs.mkdirSync(inactive);
        fs.symlinkSync(inactive, path.join(cache, name), "dir");
      } else fs.mkdirSync(path.join(cache, name), { recursive: true });
      const link = path.join(cache, name, "report-media");
      if (linked) fs.symlinkSync(real, link, "dir");
      else fs.mkdirSync(link);
      const file = path.join(link, "frame.png");
      fs.writeFileSync(file, bytes);
      paths.push(file);
      const resolved = fs.realpathSync(file);
      if (resolved !== file) paths.push(resolved);
    }
    expect(reportMediaRoot()).toBe(path.join(cache, active, "report-media"));
    const control = path.join(root, "independent.png");
    fs.writeFileSync(control, bytes);
    const details = [...paths, control].join("\n");
    const verify = () => {
      const rows = reportMediaRows();
      expect(rows.filter(row => paths.includes(row.path))).toHaveLength(0);
      return rows.filter(row => row.path === control).length;
    };
    let expected = 0;
    for (const kind of ["http", "mcp"]) {
      const args = withTaskDue({ project: "details-project", text: "Cache check", details,
        clientRequestId: "cache-create-" + suffix + kind });
      const submit = () => kind === "http" ? placedTask(args) : p.call("create_task", args);
      const created = await submit();
      expect(created.task.details).toBe(details);
      expect((await submit()).task.id).toBe(created.task.id);
      expect(verify()).toBe(++expected);
      const { task } = await placedTask({ project: "details-project", text: "Update cache",
        clientRequestId: "cache-empty-" + suffix + kind });
      for (let pass = 0; pass < 2; pass++) {
        if (kind === "http") expect((await PATCH(json({ details }, "PATCH"), { params: Promise.resolve({ id: task.id }) })).status).toBe(200);
        else expect((await p.call("update_task", { taskId: task.id, details, clientRequestId: "cache-edit-" + suffix })).task.details).toBe(details);
      }
      expect(verify()).toBe(++expected);
    }
    // Refinement keeps exactly two description lines and accepts 600 characters.
    for (const [i, file] of paths.entries()) {
      const taskId = "task-cache-" + suffix + i;
      saveTasks([...loadTasks(), { id: taskId, project: "details-project", text: "Placeholder",
        status: "assigned", placement: "unplaced", createdAt: at, updatedAt: at,
        origin: { kind: "conversation", key: conversationId, refinement: "pending" },
        assignments: [{ conversationId, path: null, panePid: null, state: "linked", error: null, at }] }]);
      const text = ["Result", file, control].join("\n");
      expect(text.length).toBeLessThanOrEqual(600);
      const args = { taskId, clientRequestId: "cache-refine-" + suffix + i, refine: { text } };
      expect(await p.call("update_task", args)).toMatchObject({ refined: [{ result: "applied" }] });
      expect(await p.call("update_task", args)).toMatchObject({ replayed: true });
      expect(loadTasks().find(task => task.id === taskId)?.text).toBe(text);
      expect(verify()).toBe(++expected);
    }
  } finally {
    process.env.XDG_CACHE_HOME = old;
    setSystemTime();
    await p.close();
    fs.rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test.each(["alias", "recovery", "database"])("%s invalidates an open task picture", async change => {
  const { taskPictureLinks } = await import("@/lib/reportMedia/taskLink");
  const { GET } = await import("@/app/api/image/route");
  const { worktreeRecoveryCollection } = await import("@/lib/projects/worktreeRecoveryStore");
  const at = "2098-12-14T12:00:00Z";
  const { setSystemTime } = await import("bun:test");
  const project = "stream-" + change;
  const target = project + "-moved";
  const file = path.join(process.env.LLV_STATE_DIR!, "scratch", project + ".png");
  const database = path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
  const data = Buffer.alloc(1024 * 1024);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(data);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  try {
    setSystemTime(new Date(at));
    const { task } = await placedTask({ project, text: file, clientRequestId: project });
    const url = taskPictureLinks(task)[0]!.src;
    const response = await GET(new NextRequest("http://localhost" + url, { headers: { host: "localhost" } }));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      if (change === "alias") expect(persistProjectAliases([{ source: project, target, displayName: "Moved" }])).toBe(true);
      if (change === "recovery") worktreeRecoveryCollection().replaceSync([{
        source: project, target, displayName: "Moved", repo: sandbox, cwd: path.dirname(file), worktree: "test",
        event: { type: "project_moved", id: "move", seq: 1, state: "completed", project: target, summary: "Moved",
          at, pipelineId: null, stageId: null, attempt: null, conversationId: null, role: null },
      }]);
      if (change === "database") {
        fs.renameSync(database, database + ".original");
        fs.copyFileSync(database + ".original", database);
      }
      await expect((async () => { while (!(await reader.read()).done) { /* drain */ } })()).rejects.toThrow("task picture unavailable");
    } finally {
      if (fs.existsSync(database + ".original")) fs.renameSync(database + ".original", database);
      await reader.cancel().catch(() => {});
    }
  } finally { setSystemTime(); fs.rmSync(file, { force: true }); }
});
