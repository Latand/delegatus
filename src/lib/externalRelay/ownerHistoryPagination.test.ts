import { expect, test } from "bun:test";
import { readOwnerHistory } from "./ownerHistory";
import { historyDouble, syntheticMessages } from "./ownerHistory.fixture";
import { McpPageCursorStore, MCP_CURSOR_TTL_MS, withMcpPageCursors } from "@/lib/mcp/pageCursors";
import { viewerMcpBindings } from "@/lib/mcp/bindings";
import type { McpToolName } from "@/lib/mcp/server";

test("owner history walks three service pages with opaque cursors and retained dates and zone", async () => {
  const double = await historyDouble();
  let now = 0;
  let zone = "Europe/Kyiv";
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => zone, now: () => double.state.now };
  const bindings = viewerMcpBindings(undefined, {
    get: async () => ({}),
    post: async (_route, body) => {
      const { op, ...args } = body as Record<string, unknown>;
      return readOwnerHistory({ action: op, ...args }, ports);
    },
  });
  const service = withMcpPageCursors({ async callTool(toolName, args) {
    return { ok: true, toolName: toolName as McpToolName, clientRequestId: null, replayed: false, ...await bindings.relay_owner_history(args) };
  } }, new McpPageCursorStore({ now: () => now }));
  const call = async (args: Record<string, unknown>) => {
    const result = await service.callTool("relay_owner_history", args);
    if (!result.ok) throw new Error("history tool failed");
    return result;
  };
  const query = { action: "messages", chat: "-101", from: "2026-10-09", to: "2026-10-11", limit: 3 };
  try {
    for (const repeat of [false, true]) {
      zone = "Europe/Kyiv";
      let page = await call(query);
      const ids: number[] = [];
      for (let index = 0; index < 3; index++) {
        expect(page).toMatchObject({ available: true, timeZone: "Europe/Kyiv" });
        const wireQuery = Object.fromEntries(double.state.exchanges.at(-1)!.request.query);
        expect(wireQuery).toMatchObject({ tz: "Europe/Kyiv", from: query.from, to: query.to, limit: "3" });
        expect(wireQuery.cursor).toBe(index === 0 ? undefined : String(index * 3));
        ids.push(...(page.messages as Array<{ messageId: number }>).map(m => m.messageId));
        if (index === 2) { expect(page.nextCursor).toBeNull(); break; }
        expect(String(page.nextCursor)).toHaveLength(22);
        zone = "America/New_York";
        page = await call({ ...(repeat ? query : { action: "messages" }), cursor: page.nextCursor });
      }
      expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const first = await call(query);
      now += MCP_CURSOR_TTL_MS;
      expect(await call({ ...query, cursor: first.nextCursor })).toMatchObject({ available: true, cursorReset: true });
    }
  } finally { await double.close(); }
});

// Match the relay's shape 2 filtered page, including its edit field and forum topic.
const filteredPage = {
  chat_id: -101, title: "Example group", timezone: "UTC", start: "2026-10-12T00:00:00+00:00",
  end: "2026-10-13T00:00:00+00:00", oldest_stored_at: "2026-10-12T06:00:00Z",
  messages: [{ message_id: 6, sent_at: "2026-10-12T06:00:00.123456Z", edited_at: "2026-10-12T06:15:00Z",
    author: { user_id: 77, name: "Member", username: null }, from_assistant: false, thread_id: 5,
    reply_to_message_id: 0, text: "Hello", media: null, truncated: false }],
};
const relayCursor = `h1.${"Aa0_-Z".repeat(9)}Aa0_A`;

test.each([
  {
    name: "timestamp with explicit dates",
    dates: { from: "2026-10-10", to: "2026-10-12" },
    filters: { since: "2026-10-12T09:00:00.123456+03:00", order: "newest-first", topicId: 5 },
    wire: [["since", "2026-10-12T09:00:00.123456+03:00"], ["order", "newest-first"], ["message_thread_id", "5"]],
    start: "2026-10-10T00:00:00+00:00", end: "2026-10-13T00:00:00+00:00",
  },
  {
    name: "timestamp with no dates",
    dates: {}, filters: { since: "2026-10-12T06:00:00.123456Z" },
    wire: [["since", "2026-10-12T06:00:00.123456Z"]],
    start: "2026-10-12T06:00:00.123456+00:00", end: "2026-10-12T09:00:00+00:00",
  },
  {
    name: "message ID with no dates",
    dates: {}, filters: { sinceMessageId: 2, topicId: 5 },
    wire: [["since_message_id", "2"], ["message_thread_id", "5"]],
    start: "0001-01-01T00:00:00+00:00", end: "2026-10-12T09:00:00+00:00",
  },
  {
    name: "explicit default order with only a start date",
    dates: { from: "2026-10-10" }, filters: { order: "oldest-first" },
    wire: [["order", "oldest-first"]],
    start: "2026-10-10T00:00:00+00:00", end: "2026-10-13T00:00:00+00:00",
  },
])("scoped pagination keeps the original query for $name", async ({ dates, filters, wire, start, end }) => {
  const double = await historyDouble();
  let timeZone = "UTC";
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => timeZone, now: () => double.state.now };
  const request = { action: "messages", chat: "-101", ...dates, ...filters };
  const baseQuery = [["tz", "UTC"], ...Object.entries(dates)];
  const filterQuery = wire.map(([key, value]) => [key, value]);
  const page = { ...filteredPage, start, end };
  try {
    double.state.forced = { body: { ...page, next_cursor: relayCursor } };
    const first = await readOwnerHistory(request, ports);
    expect(first).toMatchObject({
      available: true, start, end, editsReported: true,
      messages: [{ messageId: 6, topicId: 5, editedAt: page.messages[0].edited_at }],
    });
    expect(double.state.historyVersion).toBe("2");
    expect(double.state.exchanges.at(-1)?.request).toEqual({ method: "GET", path: "/v1/targets/first/owner/groups/-101/messages",
      query: [...baseQuery, ...filterQuery] });
    if (!first.available || !("nextCursor" in first) || first.nextCursor === null) throw new Error("missing continuation");
    const continuation = first.nextCursor;
    expect(continuation.length).toBeLessThanOrEqual(400);

    const before = double.state.requests;
    for (const mismatch of [{ from: "2026-10-09" }, { to: "2026-10-11" }, { since: "2026-10-11T00:00:00Z" },
      { sinceMessageId: 4 }, { order: filters.order === "oldest-first" ? "newest-first" : "oldest-first" }, { topicId: 7 }]) {
      expect(await readOwnerHistory({ action: "messages", cursor: continuation, ...mismatch }, ports)).toMatchObject({ reason: "invalid_arguments" });
    }
    expect(double.state.requests).toBe(before);
    timeZone = "America/New_York";
    double.state.now += 86400000;
    const nextId = filters.order === "newest-first" ? 5 : 7;
    double.state.forced = { body: { ...page, messages: [{ ...page.messages[0], message_id: nextId, edited_at: null }], next_cursor: null } };
    const second = await readOwnerHistory({ action: "messages", cursor: continuation }, ports);
    expect(second).toMatchObject({
      available: true, timeZone: "UTC", start, end, editsReported: true,
      messages: [{ messageId: nextId, topicId: 5, editedAt: null }], nextCursor: null,
    });
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([...baseQuery, ["cursor", relayCursor], ...filterQuery]);
  } finally { await double.close(); }
});

test("malformed or mismatched relay cursors cannot produce continuations", async () => {
  const double = await historyDouble();
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => "UTC", now: () => double.state.now };
  const request = { action: "messages", chat: "-101", topicId: 5 };
  try {
    for (const next_cursor of ["6", "h1.", "h1.A+B", "h1.A/B", "h1.A=", `h1.${"a".repeat(60)}`]) {
      double.state.forced = { body: { ...filteredPage, next_cursor } };
      expect(await readOwnerHistory(request, ports)).toMatchObject({ reason: "malformed_response" });
    }
    double.state.forced = { body: { ...filteredPage, next_cursor: relayCursor } };
    expect(await readOwnerHistory({ action: "messages", chat: "-101" }, ports)).toMatchObject({ reason: "malformed_response" });
  } finally { await double.close(); }
});

test("the history client refuses two lower bounds before making a relay request", async () => {
  const double = await historyDouble();
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => "UTC", now: () => double.state.now };
  try {
    expect(await readOwnerHistory({ action: "messages", chat: "-101", since: "2026-10-12T06:00:00Z", sinceMessageId: 2 }, ports))
      .toMatchObject({ available: false, reason: "invalid_arguments" });
    expect(double.state.requests).toBe(0);
  } finally { await double.close(); }
});

test("the history client surfaces the relay's malformed continuation refusal", async () => {
  const double = await historyDouble();
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => "UTC", now: () => double.state.now };
  try {
    double.state.forced = { body: { ...filteredPage, next_cursor: relayCursor } };
    const first = await readOwnerHistory({ action: "messages", chat: "-101", topicId: 5 }, ports);
    if (!first.available || !("nextCursor" in first) || first.nextCursor === null) throw new Error("missing continuation");
    double.state.forced = { status: 400, body: { error: { code: "malformed", message: "malformed" } } };
    const second = await readOwnerHistory({ action: "messages", cursor: first.nextCursor }, ports);
    expect(second).toMatchObject({ available: false, reason: "invalid_arguments" });
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([["tz", "UTC"], ["cursor", relayCursor], ["message_thread_id", "5"]]);
  } finally { await double.close(); }
});

test("the original messages query and v1 continuation remain byte-identical", async () => {
  const double = await historyDouble();
  const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => "UTC", now: () => double.state.now };
  const legacyToken = Buffer.from('{"v":1,"chat":"-101","tz":"UTC","from":"2026-10-12","to":"2026-10-12","after":"10"}').toString("base64url");
  try {
    expect(await readOwnerHistory({ action: "messages", chat: "-101", limit: 1 }, ports)).toMatchObject({
      available: true, messages: [{ messageId: 10 }], nextCursor: legacyToken,
    });
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([["tz", "UTC"], ["limit", "1"]]);
    expect(await readOwnerHistory({ action: "messages", cursor: legacyToken }, ports)).toMatchObject({
      available: true, messages: [{ messageId: 11 }, { messageId: 12 }], nextCursor: null,
    });
    expect(double.state.exchanges.at(-1)?.request.query).toEqual([["tz", "UTC"], ["from", "2026-10-12"], ["to", "2026-10-12"], ["cursor", "10"]]);
  } finally { await double.close(); }
});

test("history forwards limits through the service cap of 100 messages", async () => {
  const double = await historyDouble();
  const original = syntheticMessages.slice();
  try {
    syntheticMessages.splice(0, syntheticMessages.length, ...Array.from({ length: 100 }, (_, i) => ({ ...original[0]!, message_id: i + 1, text: "", sent_at: "2026-10-12T09:00:00Z" })));
    // The wire byte cap may shorten a page; the requested count must still reach the service.
    const ports = { switches: () => ({ owner_tools: true }), relays: () => [double.relay], timeZone: () => "UTC", now: () => double.state.now };
    for (const limit of [1, 50, 100]) {
      const page = await readOwnerHistory({ action: "messages", chat: "-101", limit }, ports);
      expect(page.available).toBe(true);
      expect(double.state.exchanges.at(-1)!.request.query).toContainEqual(["limit", String(limit)]);
      if (!page.available || !("messages" in page)) throw new Error("missing page");
      const wire = double.state.exchanges.at(-1)!.response.body as { messages: unknown[] };
      expect(page.messages).toHaveLength(wire.messages.length);
      expect(page.messages.length).toBeLessThanOrEqual(limit);
    }
  } finally { syntheticMessages.splice(0, syntheticMessages.length, ...original); await double.close(); }
});
