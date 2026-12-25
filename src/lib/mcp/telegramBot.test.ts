import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { VIEWER_SPAWN_CAPABILITY_ENV, VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";

import { TelegramBotError } from "@/lib/telegram/bot/service";
import { telegramBotFailure } from "@/lib/telegram/bot/http";

import { productionViewerControlDependencies, viewerMcpBindings, type ViewerControlDependencies } from "./bindings";
import { createMcpToolService, createViewerMcpServer, McpDispatchVerdictError, McpToolRefusal, MemoryMcpReceiptStore, SqliteMcpReceiptStore } from "./server";

/* The Telegram bot tools reach the Viewer's agent route and nothing
   else (docs/design/telegram-bot-account.md, Decision 6). */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-telegram-bot-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
const OLD_CAPABILITY = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
const OLD_CONTROL_URL = process.env.LLV_VIEWER_CONTROL_URL;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
const CAPABILITY = "B".repeat(43);

afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  if (OLD_CAPABILITY === undefined) delete process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  else process.env[VIEWER_SPAWN_CAPABILITY_ENV] = OLD_CAPABILITY;
  if (OLD_CONTROL_URL === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
  else process.env.LLV_VIEWER_CONTROL_URL = OLD_CONTROL_URL;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

let reads: string[];
let dispatched: Array<{ pathname: string; body: Record<string, unknown>; headers: Record<string, string> }>;
let dispatchAnswer: () => Promise<Record<string, unknown>>;

beforeEach(() => {
  process.env[VIEWER_SPAWN_CAPABILITY_ENV] = CAPABILITY;
  reads = [];
  dispatched = [];
  dispatchAnswer = async () => ({ chat: "team-reports", messageIds: [6], attributedTo: { conversationId: "conversation_writer" } });
});

function bindings() {
  const control: ViewerControlDependencies = {
    get: async (pathname) => {
      reads.push(pathname);
      return { chats: [], limits: [] };
    },
    post: async () => { throw new Error("the bot tools never use the plain post"); },
    dispatch: async (pathname, body, headers) => {
      dispatched.push({ pathname, body, headers: headers ?? {} });
      return dispatchAnswer();
    },
  };
  return viewerMcpBindings(undefined, control);
}

test("telegram_bot_send dispatches once with the caller's capability, never a caller-named conversation", async () => {
  const answer = await bindings().telegram_bot_send({
    clientRequestId: "req-1", chat: "team-reports", text: "Weekly report", format: "html", topicId: 3, replyToMessageId: 9, silent: true,
    conversationId: "conversation_someone_else",
  });
  expect(answer).toMatchObject({ messageIds: [6], attributedTo: { conversationId: "conversation_writer" } });
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]!.pathname).toBe("/api/telegram/bot/agent");
  expect(dispatched[0]!.body).toEqual({ op: "send", clientRequestId: "req-1", chat: "team-reports", text: "Weekly report", format: "html", replyToMessageId: 9, topicId: 3, silent: true });
  expect(dispatched[0]!.headers[VIEWER_SPAWN_CAPABILITY_HEADER]).toBe(CAPABILITY);
});

test("telegram_bot_send forwards links for the agent route to decide whether a topic applies", async () => {
  await bindings().telegram_bot_send({ clientRequestId: "link-1", chat: "https://t.me/c/2470529049/51865", text: "Report" });
  expect(dispatched[0]!.body.chat).toBe("https://t.me/c/2470529049/51865");
  expect(dispatched[0]!.body).not.toHaveProperty("topicId");
  await bindings().telegram_bot_send({ clientRequestId: "link-2", chat: "t.me/public_reports/51865", topicId: 7, text: "Report" });
  expect(dispatched[1]!.body).toMatchObject({ chat: "t.me/public_reports/51865", topicId: 7 });
  await bindings().telegram_bot_send({ clientRequestId: "link-3", chat: "t.me/plain_group/42", text: "Report" });
  expect(dispatched[2]!.body.chat).toBe("t.me/plain_group/42");
  expect(dispatched[2]!.body).not.toHaveProperty("topicId");
});

test("reaction tools forward the chat and targeted message, preserving the custom emoji ID", async () => {
  const reaction = { type: "custom_emoji", custom_emoji_id: "9007199254740993" };
  const chat = "team-reports";
  const answer = { chat, chatId: "-1000000000101", messageId: 517, reaction, setBy: { name: "Report Bot", username: null } };
  dispatchAnswer = async () => answer;
  expect(await bindings().telegram_bot_set_reaction({ clientRequestId: "reaction-set", chat, messageId: 517, reaction })).toEqual(answer);
  expect(dispatched).toEqual([{
    pathname: "/api/telegram/bot/agent",
    body: { op: "set_reaction", clientRequestId: "reaction-set", chat, messageId: 517, reaction },
    headers: expect.objectContaining({ [VIEWER_SPAWN_CAPABILITY_HEADER]: CAPABILITY }),
  }]);
  await bindings().telegram_bot_reactions({ clientRequestId: "reaction-read", chat });
  expect(reads).toEqual(["/api/telegram/bot/agent?op=reactions&chat=team-reports"]);
});

test("reaction tool envelopes preserve named refusals and replay an uncertain write without redispatch", async () => {
  let writes = 0;
  const viewer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
    if (req.method === "GET") return telegramBotFailure(new TelegramBotError("rate_limited", "Telegram rate limit", { retryAfterSeconds: 4 }));
    writes++;
    return telegramBotFailure(writes === 1
      ? new TelegramBotError("reaction_paid_unsupported", "Telegram bots cannot set paid reactions")
      : new TelegramBotError("reaction_uncertain", "Telegram did not confirm whether the reaction was set"));
  } });
  const previousControl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore());
    const chat = "team-reports";
    const read = await service.callTool("telegram_bot_reactions", { clientRequestId: "reaction-rate-limit", chat });
    expect(read).toMatchObject({ ok: false, code: "rate_limited", retryable: true, details: { retryAfterSeconds: 4 } });
    const paid = await service.callTool("telegram_bot_set_reaction", { clientRequestId: "reaction-paid", chat, messageId: 5, reaction: { type: "paid" } });
    expect(paid).toMatchObject({ ok: false, code: "reaction_paid_unsupported", retryable: false });
    const args = { clientRequestId: "reaction-uncertain", chat, messageId: 5, reaction: { type: "emoji", emoji: "👍" } };
    expect(await service.callTool("telegram_bot_set_reaction", args)).toMatchObject({ ok: false, code: "reaction_uncertain", retryable: false, replayed: false });
    expect(await service.callTool("telegram_bot_set_reaction", args)).toMatchObject({ ok: false, code: "reaction_uncertain", retryable: false, replayed: true });
    expect(writes).toBe(2);
  } finally {
    if (previousControl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousControl;
    viewer.stop(true);
  }
});

test("the MCP protocol accepts one reaction and rejects arrays and out-of-range message IDs before dispatch", async () => {
  const tool = "telegram_bot_set_reaction";
  const service = createMcpToolService(bindings(), new MemoryMcpReceiptStore());
  const server = createViewerMcpServer(service, [tool]);
  const client = new Client({ name: "reaction-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const reaction = { type: "custom_emoji", custom_emoji_id: "9007199254740993" };
    const args = { chat: "team-reports", messageId: 5, reaction };
    for (const [clientRequestId, overrides] of [
      ["array", { reaction: [reaction, reaction] }],
      ["zero", { messageId: 0 }],
      ["overflow", { messageId: 2147483648 }],
    ] as const) {
      expect((await client.callTool({ name: tool, arguments: { ...args, ...overrides, clientRequestId } })).isError).toBe(true);
    }
    expect(dispatched).toEqual([]);
    const result = await client.callTool({ name: tool, arguments: { ...args, clientRequestId: "single" } });
    expect(result.isError).not.toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.body).toEqual({ ...args, op: "set_reaction", clientRequestId: "single" });
  } finally {
    await client.close();
    await server.close();
  }
});

test("telegram_bot_send_media forwards album paths and captions with the caller capability", async () => {
  const images = [{ path: "/sandbox/one.jpg", caption: "One" }, { path: "/sandbox/two.png", caption: "Two" }];
  await bindings().telegram_bot_send_media({ clientRequestId: "media-1", chat: "team-reports", images, format: "html", topicId: 5, silent: true, conversationId: "forged" });
  expect(dispatched[0]).toMatchObject({ pathname: "/api/telegram/bot/agent", body: { op: "send_media", clientRequestId: "media-1", chat: "team-reports", images, format: "html", topicId: 5, silent: true }, headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: CAPABILITY } });
  expect(dispatched[0]!.body).not.toHaveProperty("conversationId");
});

test("telegram_bot_send with format rich_markdown forwards markdown and media as one send_rich_markdown call", async () => {
  const media = [{ id: "one", path: "/sandbox/handoff/one.jpg" }];
  await bindings().telegram_bot_send({ clientRequestId: "rich-1", chat: "team-reports", format: "rich_markdown", markdown: "![](tg://photo?id=one)", text: "ignored", media, topicId: 5, replyToMessageId: 2, silent: true, conversationId: "forged" });
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]).toMatchObject({ pathname: "/api/telegram/bot/agent", headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: CAPABILITY } });
  expect(dispatched[0]!.body).toEqual({ op: "send_rich_markdown", clientRequestId: "rich-1", chat: "team-reports", markdown: "![](tg://photo?id=one)", media, topicId: 5, replyToMessageId: 2, silent: true });
  await bindings().telegram_bot_send({ clientRequestId: "plain-1", chat: "team-reports", text: "hello" });
  expect(dispatched[1]!.body).toMatchObject({ op: "send", text: "hello" });
});

test("markdown or media without format rich_markdown is refused before dispatch, naming the format", async () => {
  const service = createMcpToolService(bindings(), new MemoryMcpReceiptStore());
  const media = [{ id: "one", path: "/sandbox/handoff/one.jpg" }];
  for (const [clientRequestId, payload] of [
    ["text-media", { text: "hello", media }],
    ["text-both", { text: "hello", markdown: "![](tg://photo?id=one)", media }],
    ["markdown-alone", { markdown: "# Post" }],
    ["html-markdown", { text: "hello", format: "html", markdown: "# Post" }],
  ] as const) {
    const answer = await service.callTool("telegram_bot_send", { clientRequestId, chat: "team-reports", ...payload });
    expect(answer).toMatchObject({ ok: false, code: "bad_request", retryable: false, error: expect.stringContaining('format "rich_markdown"') });
  }
  expect(dispatched).toEqual([]);
  await service.callTool("telegram_bot_send", { clientRequestId: "plain", chat: "team-reports", text: "hello" });
  await service.callTool("telegram_bot_send", { clientRequestId: "html", chat: "team-reports", text: "<b>hello</b>", format: "html" });
  expect(dispatched.map(call => call.body)).toEqual([
    { op: "send", clientRequestId: "plain", chat: "team-reports", text: "hello" },
    { op: "send", clientRequestId: "html", chat: "team-reports", text: "<b>hello</b>", format: "html" },
  ]);
});

test("rich markdown refusals keep their code, retryability and secret location through MCP", async () => {
  dispatchAnswer = async () => { throw new McpDispatchVerdictError("secret", { status: 403, code: "document_secret", secretClass: "api_token", line: 3, location: "markdown" }); };
  const service = createMcpToolService(bindings(), new MemoryMcpReceiptStore());
  const answer = await service.callTool("telegram_bot_send", { clientRequestId: "rich-secret", chat: "team-reports", format: "rich_markdown", markdown: "# Post" });
  expect(answer).toMatchObject({ ok: false, code: "document_secret", retryable: false, details: { secretClass: "api_token", line: 3, location: "markdown" } });
});

test("the telegram_bot_send schema accepts rich markdown with up to 13 photos and refuses a bad id or a fourteenth", async () => {
  const server = createViewerMcpServer({ async callTool() { return { ok: true } as never; } }, ["telegram_bot_send"]);
  const client = new Client({ name: "rich-schema-test", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const media = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `p${index}`, path: `/sandbox/handoff/${index}.jpg` }));
  const call = (args: Record<string, unknown>) => client.callTool({ name: "telegram_bot_send", arguments: { chat: "team-reports", clientRequestId: "rich-schema", format: "rich_markdown", markdown: "# Post", ...args } });
  try {
    expect((await call({ media: media(13) })).isError).not.toBe(true);
    expect((await call({ media: media(14) })).isError).toBe(true);
    expect((await call({ media: [{ id: "a-b", path: "/sandbox/handoff/x.jpg" }] })).isError).toBe(true);
    expect((await call({ format: "other" })).isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("media send preserves send_uncertain through MCP, and a repeat asks the Viewer again (#3786)", async () => {
  let requests = 0;
  const viewer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { requests += 1; return telegramBotFailure(new TelegramBotError("send_uncertain", "Telegram did not confirm the album")); } });
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore());
    const args = { clientRequestId: "media-uncertain", chat: "team-reports", images: [{ path: "/sandbox/one.jpg", caption: "One" }] };
    expect(await service.callTool("telegram_bot_send_media", args)).toMatchObject({ ok: false, code: "send_uncertain", retryable: false });
    /* The Viewer holds the send claim under this key, so the repeat is its to answer. */
    expect(await service.callTool("telegram_bot_send_media", args)).toMatchObject({ ok: false, code: "send_uncertain", retryable: false });
    expect(requests).toBe(2);
  } finally {
    viewer.stop(true);
  }
});

test.each([
  ["telegram_bot_send_media", { images: [{ path: "/sandbox/one.jpg", caption: "One" }] }],
  ["telegram_bot_send_document", { document: { path: "/sandbox/handoff/weekly.md" } }],
  ["telegram_bot_send", { format: "rich_markdown", markdown: "# Post" }],
] as const)("reopened MCP %s receipt rechecks the downstream send claim without repeating HTTP", async (tool, payload) => {
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-media-reopen-"));
  const filename = path.join(receiptDir, "receipts.sqlite");
  let dispatches = 0;
  let httpSends = 0;
  const barrier = () => {
    let enter!: () => void;
    let release!: () => void;
    return {
      entered: new Promise<void>((resolve) => { enter = resolve; }),
      arrive: () => enter(),
      wait: new Promise<void>((resolve) => { release = resolve; }),
      release: () => release(),
    };
  };
  let currentBarrier = barrier();
  /* The Viewer's own send claim, one per clientRequestId: the first request
     posts once, and every later request under that key is answered from it. */
  const viewerClaims = new Map<string, { state: "pending" | "sent"; messageIds: number[] }>();
  let settleBeforeReply = false;
  const sent = (messageIds: number[]) => ({ chat: "team-reports", messageIds, attributedTo: { conversationId: "conversation_writer" } });
  const stores: SqliteMcpReceiptStore[] = [];
  const controlForRestart = (): ViewerControlDependencies => ({
    get: async () => ({ chats: [], limits: [] }),
    post: async () => ({}),
    dispatch: async (_pathname, body) => {
      dispatches += 1;
      const key = String((body as { clientRequestId?: unknown }).clientRequestId);
      const held = viewerClaims.get(key);
      if (held?.state === "sent") return sent(held.messageIds);
      if (held) throw new McpDispatchVerdictError("the downstream Telegram send is still pending", { status: 502, code: "send_uncertain" });
      httpSends += 1;
      const claim = { state: settleBeforeReply ? "sent" as const : "pending" as const, messageIds: [70 + httpSends] };
      viewerClaims.set(key, claim);
      currentBarrier.arrive();
      await currentBarrier.wait;
      claim.state = "sent";
      return sent(claim.messageIds);
    },
  });
  const args = { clientRequestId: "media-reopen-uncertain", chat: "team-reports", ...payload };
  const firstStore = new SqliteMcpReceiptStore(filename);
  stores.push(firstStore);
  const first = createMcpToolService(viewerMcpBindings(undefined, controlForRestart()), firstStore);
  const pending = first.callTool(tool, args);
  try {
    await currentBarrier.entered;
    const reopenedStore = new SqliteMcpReceiptStore(filename);
    stores.push(reopenedStore);
    const reopened = createMcpToolService(viewerMcpBindings(undefined, controlForRestart()), reopenedStore);
    expect(await reopened.callTool(tool, args)).toMatchObject({ ok: false, code: "send_uncertain", retryable: false });
    /* The unknown answer is asked again at the Viewer, which still posts nothing (#3786). */
    expect(await reopened.callTool(tool, args)).toMatchObject({ ok: false, code: "send_uncertain", retryable: false });
    expect({ dispatches, httpSends }).toEqual({ dispatches: 3, httpSends: 1 });
    currentBarrier.release();
    await pending;
    /* Once the post finished, the same key learns it. */
    expect(await reopened.callTool(tool, args)).toMatchObject({ ok: true, messageIds: [71] });
    expect(httpSends).toBe(1);

    /* A second restart boundary replays a completed downstream receipt. */
    currentBarrier = barrier();
    settleBeforeReply = true;
    const before = dispatches;
    const completedStore = new SqliteMcpReceiptStore(filename);
    stores.push(completedStore);
    const completed = createMcpToolService(viewerMcpBindings(undefined, controlForRestart()), completedStore);
    const completedArgs = { ...args, clientRequestId: "media-reopen-completed" };
    const pendingCompleted = completed.callTool(tool, completedArgs);
    await currentBarrier.entered;
    const completedReopenedStore = new SqliteMcpReceiptStore(filename);
    stores.push(completedReopenedStore);
    const completedReopened = createMcpToolService(viewerMcpBindings(undefined, controlForRestart()), completedReopenedStore);
    expect(await completedReopened.callTool(tool, completedArgs)).toMatchObject({ ok: true, messageIds: [72] });
    expect(await completedReopened.callTool(tool, completedArgs)).toMatchObject({ ok: true, messageIds: [72], replayed: true });
    expect({ dispatches: dispatches - before, httpSends }).toEqual({ dispatches: 2, httpSends: 2 });
    currentBarrier.release();
    await pendingCompleted;
  } finally {
    currentBarrier.release();
    for (const store of stores) store.close();
    fs.rmSync(receiptDir, { recursive: true, force: true });
  }
});

test("telegram_bot_send_document forwards the document with the caller capability, never a caller-named conversation", async () => {
  const document = { path: "/sandbox/handoff/weekly.md", filename: "Weekly.md", caption: "<b>Week</b>" };
  await bindings().telegram_bot_send_document({ clientRequestId: "doc-1", chat: "team-reports", document, format: "html", topicId: 5, replyToMessageId: 2, silent: true, conversationId: "forged" });
  expect(dispatched[0]).toMatchObject({ pathname: "/api/telegram/bot/agent", body: { op: "send_document", clientRequestId: "doc-1", chat: "team-reports", document, format: "html", topicId: 5, replyToMessageId: 2, silent: true }, headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: CAPABILITY } });
  expect(dispatched[0]!.body).not.toHaveProperty("conversationId");
  expect(dispatched[0]!.body).not.toHaveProperty("operatorOrder");
});

test("telegram_bot_send_document forwards an operator order as given, leaving the sender to the route", async () => {
  const document = { path: "/sandbox/handoff/key.txt" };
  const operatorOrder = { quote: "send me the key as a file", via: "owner_relay" };
  await bindings().telegram_bot_send_document({ clientRequestId: "doc-ordered", chat: "owner", document, operatorOrder });
  expect(dispatched[0]).toMatchObject({ pathname: "/api/telegram/bot/agent", body: { op: "send_document", chat: "owner", document, operatorOrder },
    headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: CAPABILITY } });
});

test.each([
  ["telegram_bot_send_document", { document: { path: "/sandbox/handoff/report.md" } }],
  ["telegram_bot_send_media", { images: [{ path: "/sandbox/handoff/photo.png", caption: "" }] }],
] as const)("%s returns the credential class and line on the original refusal and replay", async (tool, file) => {
  let calls = 0;
  const viewer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => {
    calls += 1;
    return telegramBotFailure(new TelegramBotError("document_secret", "the file contains what looks like a secret (private_key, line 3)", { secretClass: "private_key", line: 3 }));
  } });
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore());
    const args = { clientRequestId: "file-secret", chat: "team-reports", ...file };
    const first = await service.callTool(tool, args);
    expect(first).toMatchObject({ ok: false, code: "document_secret", retryable: false, details: { secretClass: "private_key", line: 3 } });
    expect(await service.callTool(tool, args)).toMatchObject({
      ok: false, code: "document_secret", replayed: true, details: { secretClass: "private_key", line: 3 },
    });
    expect(calls).toBe(1);
  } finally {
    viewer.stop(true);
  }
});

test("a route refusal keeps its code, whether a new key may retry, and Telegram's wait", async () => {
  dispatchAnswer = async () => { throw new McpDispatchVerdictError("the operator has not allowed posting to Team Reports", { status: 403, code: "chat_not_allowed" }); };
  const notAllowed = await bindings().telegram_bot_send({ clientRequestId: "req-2", chat: "team-reports", text: "x" }).catch((error: unknown) => error);
  expect(notAllowed).toBeInstanceOf(McpToolRefusal);
  expect((notAllowed as InstanceType<typeof McpToolRefusal>).details).toEqual({ code: "chat_not_allowed", retryable: false });

  dispatchAnswer = async () => { throw new McpDispatchVerdictError("Telegram is rate-limiting this bot; retry after 9 s", { status: 429, code: "rate_limited", retryAfterSeconds: 9 }); };
  const limited = await bindings().telegram_bot_send({ clientRequestId: "req-3", chat: "team-reports", text: "x" }).catch((error: unknown) => error);
  expect((limited as InstanceType<typeof McpToolRefusal>).details).toEqual({ code: "rate_limited", retryable: true, retryAfterSeconds: 9 });
});

test("the reads carry their arguments into the agent route query", async () => {
  await bindings().telegram_bot_chats({ clientRequestId: "c1", includeInactive: true });
  await bindings().telegram_bot_messages({ clientRequestId: "m1", chat: "team-reports", limit: 5, maxChars: 200, cursor: "abc", since: "2026-09-24T00:00:00Z" });
  expect(reads).toEqual([
    "/api/telegram/bot/agent?op=chats&includeInactive=1",
    "/api/telegram/bot/agent?op=messages&chat=team-reports&limit=5&maxChars=200&cursor=abc&since=2026-09-24T00%3A00%3A00Z",
  ]);
});

test("through the MCP service, a send refusal answers with the bot's code and its retryable at the top, and a partial send keeps its ids", async () => {
  /* The real dispatch against a stand-in Viewer that answers exactly as the
     agent route does, through the route's own failure writer. */
  let next: unknown = new TelegramBotError("chat_unknown", "unset");
  const viewer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => telegramBotFailure(next) });
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore());
    const send = (key: string, error: TelegramBotError) => {
      // A service shared through globalThis can come from another route bundle.
      next = Object.assign(new Error(error.message), {
        name: error.name, code: error.code, retryable: error.retryable, extra: error.extra,
      });
      expect(next).not.toBeInstanceOf(TelegramBotError);
      return service.callTool("telegram_bot_send", { clientRequestId: key, chat: "team-reports", text: "Weekly report" });
    };

    const uncertain = await send("req-uncertain", new TelegramBotError("send_uncertain", "Telegram did not answer in time, so the message may already be posted"));
    expect(uncertain).toMatchObject({ ok: false, code: "send_uncertain", retryable: false, details: { code: "send_uncertain", retryable: false } });

    for (const code of ["chat_not_allowed", "bot_not_in_chat"] as const) {
      expect(await send(`req-${code}`, new TelegramBotError(code, `refused: ${code}`))).toMatchObject({ ok: false, code, retryable: false });
    }

    const limited = await send("req-limited", new TelegramBotError("rate_limited", "Telegram is rate-limiting this bot; retry after 9 s", { retryAfterSeconds: 9 }));
    expect(limited).toMatchObject({ ok: false, code: "rate_limited", retryable: true, details: { retryAfterSeconds: 9 } });

    const partial = await send("req-partial", new TelegramBotError("send_partial", "parts 1–2 of 3 were posted", { sentMessageIds: [80, 81] }));
    expect(partial).toMatchObject({ ok: false, code: "send_partial", retryable: false, details: { code: "send_partial", sentMessageIds: [80, 81] } });

    /* A settled refusal is the key's answer: a replay never reaches the Viewer. */
    expect(await send("req-chat_not_allowed", new TelegramBotError("chat_unknown", "a second dispatch"))).toMatchObject({ code: "chat_not_allowed", replayed: true });
    /* An uncertain one is the Viewer's to answer, from the claim it holds under that key (#3786). */
    expect(await send("req-uncertain", new TelegramBotError("send_uncertain", "the first send is still unconfirmed"))).toMatchObject({ ok: false, code: "send_uncertain", error: "the first send is still unconfirmed" });
  } finally {
    viewer.stop(true);
  }
});

test.each([
  ["telegram_bot_send_media", { images: [{ path: "/sandbox/outside.jpg", caption: "" }] }],
  ["telegram_bot_send_document", { document: { path: "/sandbox/outside.md" } }],
] as const)("%s keeps an outside-roots refusal from another service bundle", async (tool, input) => {
  const message = `$HOME/outside.${tool === "telegram_bot_send_media" ? "jpg" : "md"} is outside the allowed document roots ($HOME/handoff); write the file under one of them`;
  const refusal = { name: "TelegramBotError", code: "document_outside_roots", message, retryable: false, extra: {} };
  const viewer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => telegramBotFailure(refusal) });
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  try {
    const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore());
    const args = { clientRequestId: "outside-roots", chat: "team-reports", ...input };
    expect(await service.callTool(tool, args)).toMatchObject({ ok: false, code: "document_outside_roots", error: expect.stringContaining(message), retryable: false });
    expect(await service.callTool(tool, args)).toMatchObject({ code: "document_outside_roots", replayed: true });
  } finally {
    await viewer.stop(true);
  }
});

test("the bot failure mapper withholds unrelated and malformed errors", async () => {
  for (const error of [
    new Error("internal detail"),
    { name: "OtherError", code: "chat_unknown", message: "internal detail", retryable: false, extra: {} },
    { name: "TelegramBotError", code: "toString", message: "internal detail", retryable: false, extra: {} },
    { name: "TelegramBotError", code: "chat_unknown", message: "internal detail", retryable: false, extra: null },
  ]) {
    const response = telegramBotFailure(error);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Telegram bot request failed", code: "action_failed", retryable: false });
  }
});

for (const [tool, payload] of [
  ["telegram_bot_send",{text:"Report"}],
  ["telegram_bot_send_media",{images:[{path:"/sandbox/frame.png",caption:"Frame"}]}],
  ["telegram_bot_send_document",{document:{path:"/sandbox/report.md"}}],
] as const) {
  test(`${tool} preserves per-bot refusal reasons and delivering identity`,async()=>{
    const refusals = [{bot:{name:"First bot",username:"first_fixture_bot"},code:"not_enough_rights",reason:"Posting denied",source:"send",at:"2026-10-20T12:00:00Z"}];
    dispatchAnswer=async()=>{throw new McpDispatchVerdictError("No connected bot can post",{status:403,code:"not_enough_rights",refusals});};
    const service=createMcpToolService(bindings(),new MemoryMcpReceiptStore());
    expect(await service.callTool(tool,{clientRequestId:"refused",chat:"reports",...payload})).toMatchObject({ok:false,code:"not_enough_rights",details:{refusals}});
    dispatchAnswer=async()=>({messageIds:[9],sentBy:{name:"Second bot",username:"second_fixture_bot"},refusals});
    expect(await service.callTool(tool,{clientRequestId:"sent",chat:"reports",...payload})).toMatchObject({ok:true,sentBy:{name:"Second bot"},refusals});
  });
}

test.each((["telegram_bot_send","telegram_bot_send_media","telegram_bot_send_document"] as const).flatMap(tool => [undefined, "operation_fixture"].map(operationId => [tool, operationId] as const)))("%s carries bounded per-bot refusals across real HTTP (%s)",async(tool,operationId)=>{
  const unsafe=fakeRefusal();
  const viewer=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>Response.json({error:"No connected bot can post",code:"forbidden",retryable:false,...(operationId ? {operationId} : {}),refusals:[unsafe,{bot:{name:42}}]},{status:403})});
  process.env.LLV_VIEWER_CONTROL_URL=`http://127.0.0.1:${viewer.port}`;
  try {
    const service=createMcpToolService(viewerMcpBindings(undefined,productionViewerControlDependencies(true)),new MemoryMcpReceiptStore());
    const answer=await service.callTool(tool,{clientRequestId:"http-bots",chat:"reports",text:"Report",images:[{path:"/sandbox/frame.png",caption:"Frame"}],document:{path:"/sandbox/report.md"}});
    expect(answer).toMatchObject({ok:false,code:"forbidden",details:{refusals:[{bot:{name:"First bot",username:"first_fixture_bot"},code:"forbidden"}]}});
    const details=(answer as {details?:{refusals?:unknown[]}}).details;
    expect(details?.refusals).toHaveLength(1);
    expect(JSON.stringify(details)).not.toContain("private-extra");
  } finally {await viewer.stop(true);}
});
function fakeRefusal() {
  const extra = ["private", "extra"].join("-");
  return {bot:{name:"First bot",username:"first_fixture_bot",botId:extra},code:"forbidden",reason:"Removed from chat",source:"send",at:"2026-10-20T12:00:00Z",token:extra};
}
