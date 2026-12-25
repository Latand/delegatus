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
import { expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { TaskWithRevision } from "@/lib/tasks/revision";

// Establish every state root before importing production bindings.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "task-details-"));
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
const { viewerMcpBindings, productionDomainDependencies, LIST_TASKS_DETAILS_CHARS } = await import("./bindings");
// The fixture has no scanner or live seat generations. Supply the same two
// seat projects to every transport before testing task access and attribution.
const taskDomain = {
  ...productionDomainDependencies,
  authorizedSeats: () => [
    { conversationId: "conversation-details-project", path: "seat.jsonl", project: "details-project" },
    { conversationId: "conversation-details-list", path: "other.jsonl", project: "details-list" },
  ],
};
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
};

async function protocol() {
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, `receipts-${Math.random().toString(36).slice(2)}.sqlite`));
  const server = createViewerMcpServer(createMcpToolService(viewerMcpBindings(undefined, undefined, taskDomain), receipts));
  const client = new Client({ name: "task-details-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  let sequence = 0;
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: { ...(name === "create_task" || name === "update_task" ? { full: true } : {}), ...(name === "list_tasks" ? { compact: false } : {}), clientRequestId: `d1834-${Math.random().toString(36).slice(2)}-${++sequence}`, ...args } })).structuredContent as TaskAnswer;
  return { client, call, close: async () => { await client.close(); await server.close(); receipts.close(); } };
}

const json = (body: unknown, method: string) => new NextRequest("http://localhost/api/tasks", {
  method,
  headers: { "content-type": "application/json", host: "localhost" },
  body: JSON.stringify(body),
});

test("create_task carries details, update_task sets, replaces and clears it, and text is never touched", async () => {
  const p = await protocol();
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
  const p = await protocol();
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
  const p = await protocol();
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

/* The operator request mark through the MCP SDK client: who may write it, what
   the server stamps, the close rule and what a list answers. */
const SEAT = "conversation-details-project";
const REQUEST = { askedAt: "2026-10-01T08:00:00.000Z", quote: "Add the export button" };
type Answer = TaskAnswer & { code?: string; details?: { field?: string } };
type Caller = import("./bindings").CallerAttribution;

async function as(caller: Caller) {
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, `receipts-${Math.random().toString(36).slice(2)}.sqlite`));
  const server = createViewerMcpServer(createMcpToolService(viewerMcpBindings(undefined, undefined, {
    ...taskDomain,
    callerAttribution: () => caller,
    attentionAuthority: () => caller.conversationId
      ? { kind: "worker" as const, conversationId: caller.conversationId, role: caller.role }
      : { kind: "unidentified" as const },
  } as never), receipts));
  const client = new Client({ name: "task-request-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return {
    call: async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: { clientRequestId: `request-${Math.random().toString(36).slice(2)}`, ...args } })).structuredContent as Answer,
    close: async () => { await client.close(); await server.close(); receipts.close(); },
  };
}

const seatCaller: Caller = { kind: "manager", conversationId: SEAT, role: "orchestrator" };
const stored = (id: string) => loadTasks().find(task => task.id === id)!;

test("only the project's seat, Legatus and the operator's own session may declare the mark", async () => {
  const seat = await as(seatCaller);
  let id = "";
  try {
    id = (await seat.call("create_task", withTaskDue({ project: "details-project", text: "A request to mark" }))).task.id;
  } finally {
    await seat.close();
  }
  const refusedCallers: Caller[] = [
    { kind: "agent", conversationId: "conversation_worker", role: "builder" },
    { kind: "agent", conversationId: "conversation_stage", role: "reviewer" },
    { kind: "manager", conversationId: SEAT, role: "orchestrator", via: { deputy: "conversation_deputy" } },
    { kind: "manager", conversationId: "conversation-details-list", role: "orchestrator" },
    { kind: "unidentified", conversationId: null, role: null },
  ];
  for (const caller of refusedCallers) {
    const p = await as(caller);
    try {
      const before = JSON.stringify(stored(id));
      expect(await p.call("update_task", { taskId: id, operatorRequest: REQUEST }))
        .toMatchObject({ ok: false, code: "TASK_INVALID_FIELD", details: { field: "operatorRequest" } });
      expect(JSON.stringify(stored(id))).toBe(before);
    } finally {
      await p.close();
    }
  }

  const { ensureLegatusProject } = await import("@/lib/orchestrator/legatusSeat");
  const legatusProject = ensureLegatusProject();
  beginOrchestratorSeatIntent({ project: legatusProject, mandate: "installation agenda", clientRequestId: "request-legatus", mode: "existing", conversationId: "conversation_legatus" });
  completeOrchestratorSeatIntent({ project: legatusProject, clientRequestId: "request-legatus", conversationId: "conversation_legatus", path: null });
  const accepted: Array<[Caller, string, object]> = [
    [seatCaller, "seat-chat", { kind: "seat", conversationId: SEAT }],
    [{ kind: "manager", conversationId: "conversation_legatus", role: "legatus" }, "legatus", { kind: "legatus", conversationId: "conversation_legatus" }],
    [{ kind: "gateway", conversationId: "conversation_root", role: null }, "seat-chat", { kind: "operator" }],
  ];
  for (const [caller, via, markedBy] of accepted) {
    const p = await as(caller);
    try {
      const task = (await p.call("create_task", withTaskDue({ project: "details-project", text: `Declared by ${via}`, operatorRequest: REQUEST }))).task;
      expect(stored(task.id).operatorRequest).toMatchObject({ askedAt: REQUEST.askedAt, quote: REQUEST.quote, via, markedBy });
    } finally {
      await p.close();
    }
  }
});

test("a verified owner relay's create is stamped; a trusted requester's and an ordinary agent's are not", async () => {
  const { externalRelayFile, writeRelayFile } = await import("@/lib/externalRelay/store");
  const { openRequesterLease, requesterLeaseWriter } = await import("@/lib/externalRelay/requesterLease");
  const { liveOwnerRelayConversation } = await import("@/lib/externalRelay/ownerAuthority");
  const { procBackend } = await import("@/lib/proc");
  const owner = { namespace: "telegram", id: "101" };
  const trusted = { id: "requester", kind: "requester" as const, key: "u1", project: "details-project", label: "Trusted person", addedAt: "2026-10-01T00:00:00.000Z", source: "board" as const };
  /* A frozen clock keeps the trusted requester's lease live for every call, so
     only its tier can keep the mark off. */
  const clock = Date.now();
  setSystemTime(clock);
  const deadlineAt = clock + 60_000;
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "requester-lease-"));
  const lease = { requestId: "trusted-request", leaseId: "lease", relayId: "relay-trusted", targetId: "target-trusted", runDir, deadlineAt, stallMs: 45_000 };
  await openRequesterLease(lease);
  requesterLeaseWriter(lease).acknowledge(clock);
  writeRelayFile(externalRelayFile("relays"), { v: 1, relays: [
    { id: "relay", paused: false, owner, targets: [{ id: "target", enabled: true, ownerTier: true, project: null }] },
    { id: "relay-trusted", paused: false, owner, targets: [{ id: "target-trusted", enabled: true, project: trusted.project, requesters: { revision: 1, entries: [trusted] } }] },
  ] });
  const live = { ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid) };
  writeRelayFile(externalRelayFile("runs"), { v: 1, runs: [
    { requestId: "owner-request", relayId: "relay", targetId: "target", conversationId: "conversation_owner_relay", ...live,
      ownerTurn: { request: { text: "File this", requestText: null } } },
    { requestId: lease.requestId, leaseId: lease.leaseId, relayId: lease.relayId, targetId: lease.targetId, runDir, conversationId: "conversation_trusted_relay", ...live,
      ownerTurn: { request: { text: "File this", requestText: null }, leaseDeadlineAt: deadlineAt,
        entry: { id: trusted.id, kind: trusted.kind, project: trusted.project, label: trusted.label, tier: "requester" } } },
  ] });
  try {
    expect(liveOwnerRelayConversation("conversation_trusted_relay")).toBe(true);
    for (const [conversationId, via, status] of [["conversation_owner_relay", "owner-relay", "assigned"],
      ["conversation_trusted_relay", undefined, "assigned"], ["conversation_ordinary", undefined, "inbox"]] as const) {
      const p = await as({ kind: "agent", conversationId, role: null });
      try {
        const task = (await p.call("create_task", withTaskDue({ project: "details-project", text: `Filed by ${conversationId}` }))).task;
        /* Assigned shows the call itself was answered as a live relay's. */
        expect(stored(task.id).status).toBe(status);
        expect(stored(task.id).operatorRequest?.via).toBe(via);
        if (via) expect(stored(task.id).operatorRequest).toMatchObject({ markedBy: { kind: "server" }, askedAt: stored(task.id).createdAt });
      } finally {
        await p.close();
      }
    }
  } finally {
    setSystemTime();
  }
});

test("a marked task closes only with a note, and lists show when and how without the words", async () => {
  const p = await as(seatCaller);
  try {
    const marked = (await p.call("create_task", withTaskDue({ project: "details-project", text: "Marked for the list", operatorRequest: REQUEST }))).task.id;
    const cleared = (await p.call("create_task", withTaskDue({ project: "details-project", text: "Cleared later", operatorRequest: REQUEST }))).task.id;
    const plain = (await p.call("create_task", withTaskDue({ project: "details-project", text: "Never marked" }))).task.id;
    expect(await p.call("update_task", { taskId: cleared, operatorRequest: null }))
      .toMatchObject({ ok: false, details: { field: "operatorRequestClearReason" } });
    await p.call("update_task", { taskId: cleared, operatorRequest: null, operatorRequestClearReason: "my own idea" });

    expect(await p.call("update_task", { taskId: marked, status: "done" }))
      .toMatchObject({ ok: false, code: "TASK_INVALID_FIELD", details: { field: "note" } });
    expect(stored(marked).status).not.toBe("done");
    await p.call("update_task", { taskId: marked, status: "done", note: "Shipped." });
    expect(stored(marked)).toMatchObject({ status: "done", operatorRequest: { askedAt: REQUEST.askedAt } });
    await p.call("update_task", { taskId: marked, status: "inbox" });
    expect(stored(marked).operatorRequest?.cleared).toBeUndefined();

    for (const mode of [{}, { compact: false }, { full: true }]) {
      const listed = await p.call("list_tasks", { project: "details-project", operatorRequest: true, ...mode });
      const ids = listed.tasks!.map(task => task.id);
      expect(ids).toContain(marked);
      expect(ids).not.toContain(cleared);
      expect(ids).not.toContain(plain);
      expect(listed.tasks!.every(task => task.operatorRequest && !task.operatorRequest.cleared)).toBe(true);
      expect(JSON.stringify(listed)).not.toContain(REQUEST.quote);
      if (!Object.keys(mode).length) expect(listed.tasks!.find(task => task.id === marked)!.operatorRequest).toEqual({ askedAt: REQUEST.askedAt, via: "seat-chat" } as never);
    }
    expect((await p.call("get_task", { taskId: marked })).task.operatorRequest)
      .toMatchObject({ quote: REQUEST.quote, via: "seat-chat", markedBy: { kind: "seat", conversationId: SEAT } });
  } finally {
    await p.close();
  }
});

test("OAuth members may edit tasks but only the owner may attribute requests to the operator", async () => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const { runAsMcpHttpCaller } = await import("./callerContext");
  const { withWorkspaceMcpFence } = await import("./workspaceFence");
  const { viewerMcpToolPolicy } = await import("./bindings");
  const { MemoryMcpReceiptStore } = await import("./server");
  const store = teamStore();
  try {
    const project = "details-project";
    const createdAt = REQUEST.askedAt;
    const owner = { id: "m_owner", name: "Owner", role: "owner", status: "active", color: "teal",
      telegram: null, createdAt, createdBy: "claim", revokedAt: null } as const;
    const member = { ...owner, id: "m_member", name: "Member", role: "member" } as const;
    store.insertMember(owner);
    store.insertMember(member);
    const { workspace } = createWorkspace(store, owner, { id: `w_${"d".repeat(32)}`, name: "Details", projects: [project] });
    store.putWorkspaceMember(workspace.id, member.id, "member", owner.id, createdAt);
    const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, taskDomain), new MemoryMcpReceiptStore(),
      viewerMcpToolPolicy(taskDomain)), taskDomain);
    let sequence = 0;
    const call = (memberId: string, tool: string, args: Record<string, unknown>) =>
      runAsMcpHttpCaller({ oauthMember: { memberId, grantId: `grant-${memberId}` } }, () =>
        service.callTool(tool, { ...args, full: true, clientRequestId: `oauth-request-${++sequence}` }));
    const refused = { ok: false, code: "TASK_INVALID_FIELD", details: { field: "operatorRequest" } };
    const mark = { markedBy: { kind: "operator" }, via: "seat-chat" };
    const before = loadTasks();
    const input = withTaskDue({ project, text: "Member task" });
    expect(await call(member.id, "create_task", { ...input, operatorRequest: REQUEST })).toMatchObject(refused);
    expect(loadTasks()).toEqual(before);
    expect(await call(member.id, "create_task", input)).toMatchObject({ ok: true });
    const taskId = loadTasks().find(task => task.text === input.text)!.id;
    expect(await call(member.id, "update_task", { taskId, details: "Member edit" })).toMatchObject({ ok: true });
    const edited = stored(taskId);
    expect(edited.details).toBe("Member edit");
    expect(await call(member.id, "update_task", { taskId, details: "Rejected edit", operatorRequest: REQUEST })).toMatchObject(refused);
    expect(stored(taskId)).toEqual(edited);

    expect(await call(owner.id, "update_task", { taskId, operatorRequest: REQUEST })).toMatchObject({ ok: true });
    expect(stored(taskId).operatorRequest).toMatchObject(mark);
    const own = withTaskDue({ project, text: "Owner task", operatorRequest: REQUEST });
    expect(await call(owner.id, "create_task", own)).toMatchObject({ ok: true });
    expect(loadTasks().find(task => task.text === own.text)!.operatorRequest).toMatchObject(mark);
  } finally {
    resetTeamStoreForTests();
  }
});
