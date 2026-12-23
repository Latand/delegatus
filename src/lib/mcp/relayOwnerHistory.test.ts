import { expect, test, spyOn } from "bun:test";
import fs from "node:fs";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/external-relay/owner-history/route";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { ownerHistoryProduction } from "@/lib/externalRelay/ownerHistory";
import { historyDouble, syntheticMessages } from "@/lib/externalRelay/ownerHistory.fixture";
import { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES, type McpToolBindings, McpToolRefusal } from "./server";
import { productionDomainDependencies, viewerMcpBindings } from "./bindings";
import { VIEWER_SPAWN_CAPABILITY_ENV, VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { historyOwnerRun } from "@/lib/externalRelay/ownerHistory.caller.fixture";
import { McpPageCursorStore } from "./pageCursors";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { ownerChatDouble } from "@/lib/externalRelay/ownerChats.fixture";
import { ownerChatKey, ownerChatProduction } from "@/lib/externalRelay/ownerChats";
import { rootConversation } from "@/lib/externalRelay/ownerRoot.fixture";
import { teamMode } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStoreFile } from "@/lib/team/store";
import { runAsMcpHttpCaller, type McpHttpCaller } from "./callerContext";
import { withWorkspaceMcpFence } from "./workspaceFence";

test("history always observes fresh data, never reads or writes receipts even with an explicit key", async () => {
  let calls = 0;
  const store = new MemoryMcpReceiptStore();
  const claim = spyOn(store, "claim"), lookup = spyOn(store, "lookup"), complete = spyOn(store, "complete");
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => ({})])) as unknown as McpToolBindings;
  bindings.relay_owner_history = async () => ({ groups: [], count: ++calls });
  const service = createMcpToolService(bindings, store);
  for (const args of [{ action: "groups" }, { action: "groups", clientRequestId: "same" }, { action: "groups", clientRequestId: "same" }]) {
    expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: true, replayed: false, count: calls });
  }
  expect(calls).toBe(3); expect(claim).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled(); expect(complete).not.toHaveBeenCalled();
});

test("filtered messages continue through the MCP handle and the Viewer route", async () => {
  const double = await historyDouble();
  const spies = [spyOn(ownerHistoryProduction, "switches").mockReturnValue({ owner_tools: true }),
    spyOn(ownerHistoryProduction, "relays").mockReturnValue([double.relay]),
    spyOn(ownerHistoryProduction, "timeZone").mockReturnValue("UTC"),
    spyOn(ownerHistoryProduction, "now").mockImplementation(() => double.state.now)];
  setCallerConversationResolverForTests(() => "conversation_worker");
  const control = {
    post: async (route: string, body: unknown) => {
      expect(route).toBe("/api/external-relay/owner-history");
      const request = new NextRequest(`http://127.0.0.1${route}`, { method: "POST",
        headers: { host: "127.0.0.1", [VIEWER_SPAWN_CAPABILITY_HEADER]: "c".repeat(43) }, body: JSON.stringify(body) });
      const response = await POST(request);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response.json();
    },
  };
  const cursorStoreKey = Symbol.for("delegatus.mcp.pageCursors");
  const cursorStores = globalThis as typeof globalThis & { [cursorStoreKey]?: McpPageCursorStore };
  const previousCursorStore = cursorStores[cursorStoreKey];
  let cursorTime = double.state.now;
  let issued = 0;
  const upstreamCursor = `h1.${"Yz0_-A".repeat(9)}Yz0_A`;
  const page = { chat_id: -101, title: "Example group", timezone: "UTC", start: "2026-10-10T00:00:00+00:00",
    end: "2026-10-13T00:00:00+00:00", oldest_stored_at: "2026-10-09T09:00:00Z" };
  try {
    cursorStores[cursorStoreKey] = new McpPageCursorStore({
      now: () => cursorTime,
      token: () => String(++issued).padStart(22, "0"),
    });
    const service = createMcpToolService(viewerMcpBindings(undefined, control), new MemoryMcpReceiptStore());
    const call = (args: Record<string, unknown>) => service.callTool("relay_owner_history", { action: "messages", ...args });
    const firstEdit = "2026-10-10T09:15:00Z";
    double.state.forced = {
      body: { ...page, messages: [{ ...syntheticMessages[5], thread_id: 5, edited_at: firstEdit }], next_cursor: upstreamCursor },
    };
    const first = await call({ chat: "-101", from: "2026-10-10", to: "2026-10-12", sinceMessageId: 2, order: "newest-first", topicId: 5 });
    expect(first).toMatchObject({
      ok: true, available: true, editsReported: true, messages: [{ messageId: 6, topicId: 5, editedAt: firstEdit }],
    });
    if (!first.ok || typeof first.nextCursor !== "string") throw new Error("missing MCP cursor");
    expect(first.nextCursor).toHaveLength(22);
    const dates = [["tz", "UTC"], ["from", "2026-10-10"], ["to", "2026-10-12"]];
    const filters = [["since_message_id", "2"], ["order", "newest-first"], ["message_thread_id", "5"]];
    expect(double.state.historyVersion).toBe("2");
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([...dates, ...filters]);

    cursorTime += 1_000;
    const secondEdit = "2026-10-10T09:10:00Z";
    double.state.forced = {
      body: { ...page, messages: [{ ...syntheticMessages[4], thread_id: 5, edited_at: secondEdit }], next_cursor: null },
    };
    expect(await call({ cursor: first.nextCursor })).toMatchObject({
      ok: true, available: true, editsReported: true, messages: [{ messageId: 5, topicId: 5, editedAt: secondEdit }], nextCursor: null,
    });
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([...dates, ["cursor", upstreamCursor], ...filters]);
  } finally {
    cursorStores[cursorStoreKey] = previousCursorStore;
    setCallerConversationResolverForTests(null);
    for (const spy of spies) spy.mockRestore();
    await double.close();
  }
});

test("MCP refuses conflicting bounds and filters on other actions before contacting the Viewer", async () => {
  const post = async () => { throw new Error("unexpected Viewer request"); };
  const service = createMcpToolService(viewerMcpBindings(undefined, { post }), new MemoryMcpReceiptStore());
  for (const args of [
    { action: "messages", chat: "-101", since: "2026-10-12T06:00:00Z", sinceMessageId: 2 },
    { action: "groups", topicId: 5 },
    { action: "media", chat: "-101", messageId: 6, topicId: 5 },
  ]) expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: false, code: "invalid_arguments", retryable: false });
});

test("A1/A6: media arguments survive the real MCP schema and binding without receipts", async () => {
  const seen: unknown[] = [];
  const control = { post: async (_route: string, body: unknown) => { seen.push(body); return { available: true, status: "done", sha256: "a".repeat(64) }; } };
  const store = new MemoryMcpReceiptStore();
  const claim = spyOn(store, "claim"), complete = spyOn(store, "complete");
  const service = createMcpToolService(viewerMcpBindings(undefined, control), store);
  const directory = process.env.LLV_STATE_DIR + "/evidence";
  const args = { action: "media", chat: "-101", messageId: 7, directory, clientRequestId: "media-read" };
  expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: true, status: "done", sha256: "a".repeat(64) });
  expect(seen).toEqual([{ op: "media", chat: "-101", messageId: 7, directory }]);
  expect(claim).not.toHaveBeenCalled(); expect(complete).not.toHaveBeenCalled();
});

test("owner history MCP returns the clone membership reason and note for messages and media", async () => {
  const refusal = { available: false, reason: "not_in_owner_chat", note: "The selected Celestia clone is not in this Telegram group." };
  const control = { post: async (_route: string, body: unknown) =>
    (body as { op: string }).op === "media" ? { ...refusal, status: "refused" } : refusal };
  const service = createMcpToolService(viewerMcpBindings(undefined, control), new MemoryMcpReceiptStore());
  expect(await service.callTool("relay_owner_history", { action: "messages", chat: "-101" })).toMatchObject({ ok: true, ...refusal });
  expect(await service.callTool("relay_owner_history", { action: "media", chat: "-101", messageId: 7 })).toMatchObject({ ok: true, ...refusal, status: "refused" });
});

test("media binding joins progress to completion within its caller deadline", async () => {
  const seen: unknown[] = [];
  const control = { post: async (_route: string, body: unknown) => {
    seen.push(body);
    return seen.length === 1 ? { available: true, status: "in_progress", retryAfterSeconds: 1 }
      : { available: true, status: "done" };
  } };
  const bindings = viewerMcpBindings(undefined, control);
  const args = { action: "media", chat: "-101", messageId: 1 };
  expect(await bindings.relay_owner_history(args, { deadlineAt: Date.now() + 10_000 })).toMatchObject({ status: "done" });
  expect(seen).toEqual([{ op: "media", chat: "-101", messageId: 1 }, { op: "media", chat: "-101", messageId: 1 }]);
  seen.length = 0;
  expect(await bindings.relay_owner_history(args, { deadlineAt: Date.now() + 500 })).toMatchObject({ status: "in_progress" });
  expect(seen).toHaveLength(1);
});
test("binding posts only fixed arguments and caller capability; live Telegram reply is refused before control", async () => {
  const original = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  process.env[VIEWER_SPAWN_CAPABILITY_ENV] = "b".repeat(43);
  try {
    const seen: unknown[] = [];
    const control = { get: async () => ({}), post: async (route: string, body: unknown, headers?: Record<string,string>) => { seen.push({ route, body, capability: headers?.[VIEWER_SPAWN_CAPABILITY_HEADER] }); return { available: false, reason: "switch_off" }; } };
    const bindings = viewerMcpBindings(undefined, control);
    expect(await bindings.relay_owner_history({ action: "messages", chat: "-101", limit: 20, caller: "ignored" }))
      .toMatchObject({ available: false, reason: "switch_off" });
    expect(seen).toEqual([{ route: "/api/external-relay/owner-history", body: { op: "messages", chat: "-101", limit: 20 }, capability: "b".repeat(43) }]);
    const end = historyOwnerRun("conversation_reply");
    const live = viewerMcpBindings(undefined, control, { ...productionDomainDependencies, callerAttribution: () => ({ kind: "agent", conversationId: "conversation_reply", role: null }) });
    try { await expect(live.relay_owner_history({ action: "groups" })).rejects.toBeInstanceOf(McpToolRefusal); expect(seen).toHaveLength(1); }
    finally { end(); }
    await live.relay_owner_history({ action: "groups" }); expect(seen).toHaveLength(2);
  } finally { if (original === undefined) delete process.env[VIEWER_SPAWN_CAPABILITY_ENV]; else process.env[VIEWER_SPAWN_CAPABILITY_ENV] = original; }
});

test("D1a: chats and its handles pass the real MCP schema, binding and Viewer route", async () => {
  const double = await historyDouble();
  double.state.targetGroups = { second: [{ chat_id: -201, title: "Second clone group" }] };
  const relay = { ...double.relay, id: "directory-route", targets: [...double.relay.targets,
    { ...double.relay.targets[0]!, id: "second", name: "Second clone", answered_by: "service" as const }] };
  const spies = [spyOn(ownerHistoryProduction, "switches").mockReturnValue({ owner_tools: true }),
    spyOn(ownerHistoryProduction, "relays").mockReturnValue([relay]),
    spyOn(ownerHistoryProduction, "timeZone").mockReturnValue("UTC"),
    spyOn(ownerHistoryProduction, "now").mockImplementation(() => double.state.now),
    spyOn(ownerHistoryProduction, "discoverChats").mockResolvedValue([{ chatId: "-201", title: "Second clone group" }])];
  setCallerConversationResolverForTests(() => "conversation_worker");
  const bodies: unknown[] = [];
  const control = {
    post: async (route: string, body: unknown) => {
      bodies.push(body);
      const response = await POST(new NextRequest(`http://127.0.0.1${route}`, { method: "POST",
        headers: { host: "127.0.0.1", [VIEWER_SPAWN_CAPABILITY_HEADER]: "c".repeat(43) }, body: JSON.stringify(body) }));
      expect(response.status).toBe(200);
      return response.json();
    },
  };
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, control), new MemoryMcpReceiptStore());
    const directory = await service.callTool("relay_owner_history", { action: "chats", query: "clone", kind: "group" });
    expect(directory).toMatchObject({ ok: true, available: true, nextCursor: null,
      chats: [{ chat: "group:second:-201", kind: "group", title: "Second clone group", via: "Second clone", channels: ["clone_post"] }] });
    expect(bodies).toEqual([{ op: "chats", query: "clone", kind: "group" }]);
    const page = await service.callTool("relay_owner_history", { action: "messages", chat: "group:second:-201" });
    expect(page).toMatchObject({ ok: true, available: true, chat: "group:second:-201", title: "Second clone group" });
    expect(double.state.exchanges.at(-1)?.request.path).toBe("/v1/targets/second/owner/groups/-201/messages");
    for (const args of [{ action: "messages", chat: "-101", query: "x" }, { action: "groups", kind: "group" }])
      expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(bodies).toHaveLength(2);
  } finally {
    setCallerConversationResolverForTests(null);
    for (const spy of spies) spy.mockRestore();
    await double.close();
  }
});

test("C5–C7 through the MCP tool and the Viewer route: a fence that is off is named, an open one reaches Celestia once per key", async () => {
  const double = await ownerChatDouble();
  let listed: string[] = [];
  const spies = [spyOn(ownerHistoryProduction, "switches").mockReturnValue({ owner_tools: true }),
    spyOn(ownerHistoryProduction, "relays").mockReturnValue([double.relay]),
    spyOn(ownerHistoryProduction, "timeZone").mockReturnValue("UTC"),
    spyOn(ownerChatProduction, "descriptorFeatures").mockImplementation(async () => listed)];
  // The operator's own root: these actions refuse an ordinary worker.
  const root = rootConversation();
  const headers = { host: "127.0.0.1", [VIEWER_SPAWN_CAPABILITY_HEADER]: root.token, ...internalServiceHeaders("mcp") };
  const control = { post: async (route: string, body: unknown) => {
    const response = await POST(new NextRequest(`http://127.0.0.1${route}`, { method: "POST",
      headers, body: JSON.stringify(body) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  } };
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, control), new MemoryMcpReceiptStore());
    const save = { action: "memory_save", chat: "-101", clientRequestId: "mcp-save", kind: "searchable", title: "Synthetic title", content: "Synthetic note", topicId: 3 };
    for (const [args, fence] of [[{ action: "private_chats" }, "relay_owner_clone_private"], [{ action: "business_chats" }, "relay_owner_business"],
      [{ action: "chats", kind: "business" }, "relay_owner_business"], [{ action: "chats", kind: "clone_private" }, "relay_owner_clone_private"],
      [save, "relay_owner_memory"]] as const) {
      expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: true, available: false, reason: "fence_off", fence });
    }
    expect(double.state.requests).toBe(0);
    listed = ["relay_owner_clone_private", "relay_owner_business", "relay_owner_memory"];
    expect(await service.callTool("relay_owner_history", save)).toMatchObject({ ok: true, available: true, status: "saved", topicId: 3 });
    expect(await service.callTool("relay_owner_history", save)).toMatchObject({ ok: true, available: true, status: "saved" });
    expect(double.state.effects).toBe(1);
    expect(double.state.exchanges.at(-1)!.body).toMatchObject({ write_key: ownerChatKey("memory_save", root.conversation, "-101", "mcp-save"), topic_id: 3 });
    const chats = await service.callTool("relay_owner_history", { action: "private_chats", limit: 2 });
    expect(chats).toMatchObject({ ok: true, available: true, chats: [{ chat: "701" }, { chat: "702" }] });
    if (!chats.ok || typeof chats.nextCursor !== "string") throw new Error("missing MCP cursor");
    expect(await service.callTool("relay_owner_history", { action: "private_chats", limit: 2, cursor: chats.nextCursor }))
      .toMatchObject({ ok: true, available: true, chats: [{ chat: "703" }], nextCursor: null });
    // chats with a kind is the same list as the C5 or C6 action, continued by the same cursor.
    for (const [kind, action] of [["business", "business_chats"], ["clone_private", "private_chats"]]) {
      const direct = await service.callTool("relay_owner_history", { action, q: "synthetic", limit: 1 });
      const listed = await service.callTool("relay_owner_history", { action: "chats", kind, query: "synthetic", limit: 1 });
      if (!direct.ok || !listed.ok || typeof listed.nextCursor !== "string") throw new Error("missing directory page");
      expect([listed.action, listed.chats]).toEqual([direct.action, direct.chats]);
      expect(await service.callTool("relay_owner_history", { action: "chats", kind, query: "synthetic", limit: 1, cursor: listed.nextCursor }))
        .toMatchObject({ ok: true, available: true, action, chats: [{ chat: kind === "business" ? "902" : "702" }] });
    }
    expect(await service.callTool("relay_owner_history", { action: "chats", kind: "business", chat: "-101" })).toMatchObject({ ok: true, available: false, reason: "invalid_arguments" });
    // An argument of one family never slips silently into another.
    for (const wrong of [{ action: "chats", q: "synthetic" }, { action: "chats", kind: "pinned" }, { ...save, kind: "group" }, { action: "private_chats", query: "synthetic" },
      { action: "messages", chat: "-101", content: "Synthetic" }, { action: "business_chats", kind: "business" }])
      expect(await service.callTool("relay_owner_history", wrong)).toMatchObject({ ok: false, code: "invalid_arguments", retryable: false });
    // The route takes the action from op alone; a body action cannot select another operation.
    const smuggled = await POST(new NextRequest("http://127.0.0.1/api/external-relay/owner-history", { method: "POST",
      headers,
      body: JSON.stringify({ op: "memory_list", action: "memory_delete", chat: "-101", documentId: 5001 }) }));
    expect(await smuggled.json()).toMatchObject({ available: false, action: "memory_list", reason: "invalid_arguments" });
    expect(await service.callTool("relay_owner_history", { action: "memory_list", chat: "-101", since: "2026-12-18T00:00:00Z" }))
      .toMatchObject({ ok: false, code: "invalid_arguments" });
  } finally {
    resetTeamStoreForTests();
    for (const spy of spies) spy.mockRestore();
    await double.close();
  }
});

test("C5–C7: an MCP session without a conversation capability is refused before any call, over stdio and HTTP, solo and team", async () => {
  const double = await ownerChatDouble();
  const spies = [spyOn(ownerHistoryProduction, "switches").mockReturnValue({ owner_tools: true }),
    spyOn(ownerHistoryProduction, "relays").mockReturnValue([double.relay]),
    spyOn(ownerHistoryProduction, "timeZone").mockReturnValue("UTC"),
    spyOn(ownerChatProduction, "descriptorFeatures").mockImplementation(async () => ["relay_owner_clone_private", "relay_owner_business", "relay_owner_memory"])];
  const capability = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  delete process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  // The binding's own headers reach the route, as they do in production.
  const control = { post: async (route: string, body: unknown, headers?: Record<string, string>) =>
    (await POST(new NextRequest(`http://127.0.0.1${route}`, { method: "POST", headers: { host: "127.0.0.1", ...headers }, body: JSON.stringify(body) }))).json() };
  const serve = (dependencies = productionDomainDependencies) =>
    withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, control, dependencies), new MemoryMcpReceiptStore()), dependencies);
  const calls = [{ action: "private_chats" }, { action: "private_messages", chat: "701" }, { action: "business_chats" },
    { action: "business_reply", chat: "901", clientRequestId: "bare-reply", content: "Synthetic" },
    { action: "business_reply_status", chat: "901", clientRequestId: "bare-reply" }, { action: "memory_list", chat: "-101" },
    { action: "memory_save", chat: "-101", clientRequestId: "bare-save", kind: "searchable", title: "Synthetic", content: "Synthetic" },
    { action: "memory_delete", chat: "-101", documentId: 5001 }, { action: "chats", kind: "business" }, { action: "chats", kind: "clone_private" }];
  const refused = async (name: string, service: ReturnType<typeof serve>, caller?: McpHttpCaller) => {
    for (const args of calls) {
      const call = () => service.callTool("relay_owner_history", args);
      expect([name, args.action, await (caller ? runAsMcpHttpCaller(caller, call) : call())])
        .toMatchObject([name, args.action, { ok: true, available: false, reason: "caller_refused" }]);
    }
    expect([name, double.state.requests]).toEqual([name, 0]);
  };
  try {
    resetTeamStoreForTests();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(teamStoreFile() + suffix, { force: true });
    expect(teamMode()).toBe("solo");
    await refused("solo stdio", serve());
    await refused("solo HTTP", serve(), {});
    // Known to the server by its process ancestry alone: the capability never reaches the route.
    const root = rootConversation();
    expect(teamMode()).toBe("team");
    await refused("team stdio", serve());
    await refused("team HTTP", serve(), {});
    await refused("team ancestry", serve({ ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker", conversationId: root.conversation, role: "builder" }) }));
    await refused("owner's OAuth client", serve(), { oauthMember: { memberId: "owner", grantId: "synthetic-grant" } });
    // The same service admits the operator's root once its capability names it.
    expect(await runAsMcpHttpCaller({ capability: root.token }, () => serve().callTool("relay_owner_history", { action: "private_chats" })))
      .toMatchObject({ ok: true, available: true });
  } finally {
    if (capability !== undefined) process.env[VIEWER_SPAWN_CAPABILITY_ENV] = capability;
    resetTeamStoreForTests();
    for (const spy of spies) spy.mockRestore();
    await double.close();
  }
});
