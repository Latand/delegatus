import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startTestRelay } from "./testRelay";
import { directoryCursorAfter, ownerChatDouble, scopedHistoryCursor, syntheticBusinessChats, syntheticPrivateChats, validateWire, type WireAnswer } from "./ownerChats.fixture";
import { BUSINESS_REPLY_FILE_MAX_BYTES, liveDescriptorFeatures, OWNER_CHAT_ACTIONS, OWNER_RELAY_FENCES, ownerChatKey, ownerChatRequest, runOwnerChatAction,
  type OwnerChatAction, type OwnerChatPorts } from "./ownerChats";

const double = await ownerChatDouble();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "owner-chats-"));
const files = path.join(scratch, "handoff"), home = path.join(scratch, "home"), stateDir = path.join(scratch, "state");
for (const directory of [files, home, stateDir]) fs.mkdirSync(directory, { recursive: true });
afterAll(async () => { await double.close(); fs.rmSync(scratch, { recursive: true, force: true }); });

const ALL_FENCES = Object.values(OWNER_RELAY_FENCES);
let enabled = true, zone: string | null = "Europe/Kyiv", now = Date.parse("2026-12-18T09:00:00Z");
let features: string[] | null = [...ALL_FENCES], freshFeatures: string[] | null | undefined;
const descriptorReads: boolean[] = [];
const ports: OwnerChatPorts = {
  switches: () => ({ owner_tools: enabled }), relays: () => [double.relay], timeZone: () => zone, now: () => now,
  descriptorFeatures: async (_relay, fresh) => { descriptorReads.push(fresh); return fresh && freshFeatures !== undefined ? freshFeatures : features; },
  fileRoots: () => ({ roots: [files], environment: { home, stateDir } }),
};
const context = { caller: "conversation_fixture" };
const run = (input: Record<string, unknown>, extra: Partial<typeof context & { authorized: () => boolean }> = {}) =>
  runOwnerChatAction(input, { ...context, ...extra }, ports);
let resets = 0;
function reset() {
  double.relay.id = `paired-chats-${++resets}`;
  enabled = true; zone = "Europe/Kyiv"; features = [...ALL_FENCES]; freshFeatures = undefined; descriptorReads.length = 0;
  Object.assign(double.state, { fenceOff: false, forced: null, forcedOnce: null, afterResponse: null, dropAfterEffect: false, replaceAfterEffect: null, pinnedUsed: 0 });
  now += 3_600_000;
}
const sample: Record<OwnerChatAction, Record<string, unknown>> = {
  private_chats: { action: "private_chats" },
  private_messages: { action: "private_messages", chat: "701" },
  business_chats: { action: "business_chats" },
  business_reply: { action: "business_reply", chat: "901", clientRequestId: "reply-1", file: path.join(files, "absent.pdf") },
  business_reply_status: { action: "business_reply_status", chat: "901", clientRequestId: "reply-1" },
  memory_list: { action: "memory_list", chat: "-101" },
  memory_save: { action: "memory_save", chat: "-101", clientRequestId: "save-1", kind: "pinned", title: "Synthetic title", content: "Synthetic note" },
  memory_delete: { action: "memory_delete", chat: "-101", documentId: 5001 },
};
const fenceOf = (action: OwnerChatAction) => action.startsWith("private_") ? "relay_owner_clone_private"
  : action.startsWith("business_") ? "relay_owner_business" : "relay_owner_memory";

test("each action refuses by naming its own fence while the descriptor omits it, and sends and reads nothing", async () => {
  for (const action of OWNER_CHAT_ACTIONS) for (const missing of ALL_FENCES) {
    reset();
    features = ALL_FENCES.filter(fence => fence !== missing);
    const before = double.state.requests;
    const answer = await run(sample[action]);
    if (missing === fenceOf(action)) {
      expect(answer).toMatchObject({ available: false, action, reason: "fence_off", fence: missing });
      if (!answer.available) expect(answer.note).toContain(missing);
    } else expect(answer).not.toMatchObject({ reason: "fence_off" });
    if (missing === fenceOf(action)) expect(double.state.requests).toBe(before);
  }
  // The business file was never opened: an absent file would otherwise refuse as unreadable.
  reset(); features = [];
  expect(await run(sample.business_reply)).toMatchObject({ reason: "fence_off", fence: "relay_owner_business" });
});

test("a fence turned off after the descriptor was read is named from a fresh descriptor; a live fence keeps the service's refusal", async () => {
  for (const action of OWNER_CHAT_ACTIONS.filter(name => name !== "business_reply")) {
    reset(); double.state.fenceOff = true; freshFeatures = [];
    expect(await run(sample[action])).toMatchObject({ available: false, action, reason: "fence_off", fence: fenceOf(action) });
    expect(descriptorReads).toEqual([false, true]);
    reset(); double.state.fenceOff = true;
    const answer = await run(sample[action]);
    expect(answer).toMatchObject({ available: false, reason: action.startsWith("private_") ? "not_found" : "temporarily_unavailable" });
  }
  // A descriptor that turns unreadable after the call proves nothing about the fence, so the service's own refusal stands.
  reset(); double.state.fenceOff = true; freshFeatures = null;
  expect(await run(sample.memory_list)).toMatchObject({ reason: "temporarily_unavailable" });
});

test("an unreadable descriptor refuses every action before any request, and no file is opened", async () => {
  const file = path.join(files, "unconfirmed.pdf");
  fs.writeFileSync(file, "%PDF-1.7\n");
  let roots = 0;
  const watched: OwnerChatPorts = { ...ports, fileRoots: () => { roots++; return ports.fileRoots(); } };
  const input = { ...sample, business_reply: { ...sample.business_reply, clientRequestId: "unconfirmed", file } };
  for (const action of OWNER_CHAT_ACTIONS) {
    // The service's fence is off as well: a call that went out would answer with its refusal.
    reset(); features = null; double.state.fenceOff = true;
    const before = double.state.requests;
    const answer = await runOwnerChatAction(input[action], context, watched);
    expect(answer).toMatchObject({ available: false, action, reason: "fence_unconfirmed", fence: fenceOf(action) });
    expect([action, double.state.requests, descriptorReads]).toEqual([action, before, [false]]);
  }
  expect(roots).toBe(0);
  // The same calls go out once the descriptor is readable and lists the feature.
  for (const action of OWNER_CHAT_ACTIONS) {
    reset();
    const before = double.state.requests;
    expect(await runOwnerChatAction(input[action], context, watched)).not.toMatchObject({ reason: "fence_unconfirmed" });
    expect([action, double.state.requests]).toEqual([action, before + 1]);
  }
  expect(roots).toBe(1);
});

test("C5 private chats: directory wire, q-bound continuation and schema-valid page reads", async () => {
  reset();
  const first = await run({ action: "private_chats", limit: 2, q: "synthetic" });
  expect(double.state.exchanges.at(-1)).toMatchObject({ method: "GET", path: "/v1/targets/first/owner/private", query: [["q", "synthetic"], ["limit", "2"]] });
  expect(first).toMatchObject({ available: true, chats: syntheticPrivateChats.slice(0, 2).map(chat => ({ chat: String(chat.chat_id), title: chat.title,
    username: chat.username, lastMessageAt: chat.last_message_at })) });
  if (!first.available || typeof first.nextCursor !== "string") throw new Error("missing directory cursor");
  const before = double.state.requests;
  for (const q of [undefined, "other"]) expect(await run({ action: "private_chats", cursor: first.nextCursor, ...(q ? { q } : {}) })).toMatchObject({ reason: "invalid_arguments" });
  expect(await run({ action: "business_chats", cursor: first.nextCursor, q: "synthetic" })).toMatchObject({ reason: "invalid_arguments" });
  expect(double.state.requests).toBe(before);
  expect(await run({ action: "private_chats", cursor: first.nextCursor, q: "synthetic" })).toMatchObject({ available: true, chats: [{ chat: "703" }], nextCursor: null });
  expect(double.state.exchanges.at(-1)!.query[1]![0]).toBe("cursor");

  const page = await run({ action: "private_messages", chat: "701", from: "2026-12-18", to: "2026-12-18", order: "newest-first", sinceMessageId: 1 });
  expect(double.state.exchanges.at(-1)).toMatchObject({ path: "/v1/targets/first/owner/private/701/messages",
    query: [["tz", "Europe/Kyiv"], ["from", "2026-12-18"], ["to", "2026-12-18"], ["limit", "50"], ["since_message_id", "1"], ["order", "newest-first"]] });
  expect(page).toMatchObject({ available: true, chat: "701", timeZone: "Europe/Kyiv", messages: [{ messageId: 1, text: "Synthetic private message 1" }, { fromAssistant: true }] });
  expect(JSON.stringify(page)).not.toContain("user_id");
  if (!page.available || typeof page.nextCursor !== "string") throw new Error("missing page cursor");
  zone = "UTC";
  expect(await run({ action: "private_messages", cursor: page.nextCursor })).toMatchObject({ available: true, messages: [{ messageId: 3 }], nextCursor: null });
  expect(double.state.exchanges.at(-1)!.query).toEqual([["tz", "Europe/Kyiv"], ["from", "2026-12-18"], ["to", "2026-12-18"],
    ["cursor", scopedHistoryCursor("Pq")], ["limit", "50"], ["since_message_id", "1"], ["order", "newest-first"]]);
  const held = double.state.requests;
  for (const input of [{ cursor: page.nextCursor, chat: "702" }, { cursor: page.nextCursor, order: "oldest-first" }, { cursor: "broken" },
    { chat: "-101" }, { chat: "701", since: "2026-12-18T00:00:00Z", sinceMessageId: 1 }])
    expect(await run({ action: "private_messages", ...input })).toMatchObject({ reason: "invalid_arguments" });
  zone = null;
  expect(await run({ action: "private_messages", chat: "701" })).toMatchObject({ reason: "time_zone_unknown" });
  expect(double.state.requests).toBe(held);
});

test("C5 discards a page that turns private-chat content into another chat, zone or cursor family", async () => {
  reset();
  const page = { chat_id: 701, title: "Synthetic person 1", timezone: "Europe/Kyiv", start: "2026-12-18T00:00:00+00:00", end: "2026-12-19T00:00:00+00:00",
    oldest_stored_at: null, messages: [], next_cursor: null };
  validateWire("OwnerHistoryPage", page);
  for (const body of [{ ...page, chat_id: 702 }, { ...page, timezone: "UTC" }, { ...page, next_cursor: "12" }, { ...page, extra: "Synthetic sentinel" }]) {
    double.state.forcedOnce = { body };
    const answer = await run({ action: "private_messages", chat: "701" });
    expect(answer).toMatchObject({ available: false, reason: "malformed_response" });
    expect(JSON.stringify(answer)).not.toContain("Synthetic");
  }
  enabled = true; double.state.afterResponse = () => { enabled = false; };
  const answer = await run({ action: "private_chats" });
  expect(answer).toMatchObject({ reason: "switch_off" });
  expect(JSON.stringify(answer)).not.toContain("Synthetic person");
});

test("C6 business: directory, text reply under a derived key, replay and status by key or replyId", async () => {
  reset();
  expect(await run({ action: "business_chats" })).toMatchObject({ available: true, chats: [
    { chat: "901", canReply: true, windowEndsAt: syntheticBusinessChats[0]!.window_ends_at }, { chat: "902", canReply: false }] });
  expect(double.state.exchanges.at(-1)).toMatchObject({ path: "/v1/owner/business/chats", query: [["limit", "50"]] });
  const effects = double.state.effects;
  const input = { action: "business_reply", chat: "901", clientRequestId: "text-reply", content: "Synthetic answer" };
  const first = await run(input);
  const replyId = ownerChatKey("business_reply", context.caller, "901", "text-reply");
  expect(first).toMatchObject({ available: true, replyId, status: "ready", messageId: null });
  expect(double.state.exchanges.at(-1)).toMatchObject({ method: "POST", path: "/v1/owner/business/chats/901/replies", contentType: "application/json",
    body: { reply_id: replyId, content: "Synthetic answer" } });
  expect(await run(input)).toMatchObject({ replyId, status: "ready" });
  expect(double.state.effects).toBe(effects + 1);
  // Another conversation's identical key is a different reply.
  expect(ownerChatKey("business_reply", "conversation_other", "901", "text-reply")).not.toBe(replyId);
  expect(await run({ ...input, content: "Different synthetic answer" })).toMatchObject({ available: false, reason: "conflict", status: 409, replyId });
  double.state.replies.get(replyId)!.status = "sent"; double.state.replies.get(replyId)!.message_id = 77;
  expect(await run({ action: "business_reply_status", chat: "901", clientRequestId: "text-reply" })).toMatchObject({ status: "sent", messageId: 77 });
  expect(await run({ action: "business_reply_status", chat: "901", replyId })).toMatchObject({ status: "sent", messageId: 77 });
  expect(double.state.exchanges.at(-1)).toMatchObject({ method: "GET", path: `/v1/owner/business/chats/901/replies/${replyId}` });
  const held = double.state.requests;
  for (const bad of [{ action: "business_reply_status", chat: "901" }, { action: "business_reply_status", chat: "901", replyId, clientRequestId: "text-reply" },
    { action: "business_reply", chat: "901", clientRequestId: "blank", content: "   " }, { action: "business_reply", chat: "901", content: "Synthetic" },
    { action: "business_reply", chat: "-901", clientRequestId: "group", content: "Synthetic" },
    { action: "business_reply", chat: "901", clientRequestId: "type-only", content: "Synthetic", sendAs: "photo" }])
    expect(await run(bad)).toMatchObject({ reason: "invalid_arguments" });
  expect(double.state.requests).toBe(held);
});

test("C6 file reply sends exactly one proposal field and one file part, and surfaces 413 and 415 as Celestia's refusals", async () => {
  reset();
  const file = path.join(files, "synthetic report.pdf");
  fs.writeFileSync(file, Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(200_000, 7)]));
  const input = { action: "business_reply", chat: "901", clientRequestId: "file-reply", file, content: "Synthetic caption" };
  const replyId = ownerChatKey("business_reply", context.caller, "901", "file-reply");
  expect(await run(input)).toMatchObject({ available: true, replyId, status: "ready" });
  const exchange = double.state.exchanges.at(-1)!;
  expect(exchange.contentType).toStartWith("multipart/form-data; boundary=");
  const parts = double.state.uploads.at(-1)!;
  expect(parts.map(part => [part.name, part.filename, part.contentType])).toEqual([["proposal", null, null], ["file", "synthetic report.pdf", "application/pdf"]]);
  expect(JSON.parse(parts[0]!.bytes.toString())).toEqual({ reply_id: replyId, content: "Synthetic caption" });
  expect(parts[1]!.bytes.equals(fs.readFileSync(file))).toBe(true);
  expect(await run(input)).toMatchObject({ replyId, status: "ready" });
  expect(double.state.replies.size).toBeGreaterThan(0);

  const audio = path.join(files, "synthetic.bin");
  fs.writeFileSync(audio, Buffer.alloc(64, 1));
  expect(await run({ action: "business_reply", chat: "901", clientRequestId: "as-photo", file: audio, sendAs: "photo" }))
    .toMatchObject({ available: false, reason: "file_type_refused", status: 415 });
  expect(double.state.uploads.at(-1)!.map(part => part.contentType)).toEqual([null, "application/octet-stream"]);
  expect(JSON.parse(double.state.uploads.at(-1)![0]!.bytes.toString())).toMatchObject({ as: "photo", content: "" });
  expect(await run({ action: "business_reply", chat: "901", clientRequestId: "as-photo-2", file: audio, sendAs: "photo", mimeType: "image/jpeg" }))
    .toMatchObject({ available: true, status: "ready" });

  // The front end or the route can refuse an oversize upload before reading it.
  double.state.forcedOnce = { status: 413, body: { error: { code: "file_too_large", message: "file too large" } } };
  expect(await run({ action: "business_reply", chat: "901", clientRequestId: "too-big", file })).toMatchObject({ reason: "file_too_large", status: 413 });
  double.state.forcedOnce = { status: 413, body: { error: { code: "too_large", message: "too large" } } };
  expect(await run({ action: "business_reply", chat: "901", clientRequestId: "too-big-2", file })).toMatchObject({ reason: "file_too_large", status: 413 });
  // A refusal recorded during the preview reads back through status.
  const recorded = ownerChatKey("business_reply", context.caller, "901", "file-reply");
  Object.assign(double.state.replies.get(recorded)!, { status: "rejected", refusal_code: "file_too_large" });
  expect(await run({ action: "business_reply_status", chat: "901", clientRequestId: "file-reply" }))
    .toMatchObject({ available: true, status: "rejected", refusalCode: "file_too_large" });
});

test("C6 refuses unreadable, misplaced, secret, oversize and badly named files before any request", async () => {
  reset();
  const flagged = path.join(files, "notes.txt");
  fs.writeFileSync(flagged, ["pass", "word"].join("") + ": " + ["fixture", "private", "value"].join("-") + "\n");
  const outside = path.join(home, "outside.pdf");
  fs.writeFileSync(outside, "%PDF-1.7\n");
  const large = path.join(files, "large.bin");
  fs.writeFileSync(large, ""); fs.truncateSync(large, BUSINESS_REPLY_FILE_MAX_BYTES + 1);
  const plain = path.join(files, "plain.bin");
  fs.writeFileSync(plain, "synthetic");
  const before = double.state.requests;
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ file: path.join(files, "absent.pdf") }, "file_unreadable"], [{ file: outside }, "file_outside_roots"], [{ file: flagged }, "document_secret"],
    [{ file: large }, "file_too_large"], [{ file: "relative.pdf" }, "invalid_arguments"], [{ file: plain, filename: "a/b.bin" }, "invalid_arguments"],
    [{ file: plain, filename: "quote\".bin" }, "invalid_arguments"], [{ file: plain, filename: "percent%41.bin" }, "invalid_arguments"],
    [{ file: plain, content: "x".repeat(1025) }, "invalid_arguments"],
  ];
  for (const [extra, reason] of cases)
    expect(await run({ action: "business_reply", chat: "901", clientRequestId: `local-${reason}`, ...extra })).toMatchObject({ available: false, reason });
  expect(double.state.requests).toBe(before);
});

test("C7 memory: save with a derived write_key replays once, conflicts, budget_full, list and delete", async () => {
  reset();
  const effects = double.state.effects;
  const save = { action: "memory_save", chat: "-101", clientRequestId: "save-a", kind: "pinned", title: "Synthetic title", content: "Synthetic pinned note", topicId: 4 };
  const first = await run(save);
  const writeKey = ownerChatKey("memory_save", context.caller, "-101", "save-a");
  expect(double.state.exchanges.at(-1)).toMatchObject({ method: "POST", path: "/v1/targets/first/owner/chats/-101/memory",
    body: { write_key: writeKey, kind: "pinned", title: "Synthetic title", content: "Synthetic pinned note", topic_id: 4 } });
  validateWire("OwnerChatMemoryWrite", double.state.exchanges.at(-1)!.body);
  expect(first).toMatchObject({ available: true, status: "saved", kind: "pinned", topicId: 4 });
  expect(await run(save)).toEqual(first);
  expect(double.state.effects).toBe(effects + 1);
  expect(await run({ ...save, content: "Different synthetic note" })).toMatchObject({ reason: "idempotency_conflict", status: 409 });
  double.state.pinnedUsed = 1990;
  expect(await run({ ...save, clientRequestId: "save-b", content: "Synthetic note over budget" }))
    .toMatchObject({ available: false, reason: "budget_full", status: 409, used: 1990, limit: 2000 });

  expect(await run({ action: "memory_list", chat: "-101", topicId: 4, q: "Synthetic", page: 1 })).toMatchObject({ available: true, chat: "-101", topicId: 4,
    pinned: [{ title: "Synthetic title", content: "Synthetic pinned note", inherited: false }], searchable: [], page: 1, hasMore: false });
  expect(double.state.exchanges.at(-1)!.query).toEqual([["q", "Synthetic"], ["page", "1"], ["topic_id", "4"]]);
  if (!first.available || typeof first.documentId !== "number") throw new Error("missing saved entry");
  expect(await run({ action: "memory_delete", chat: "-101", documentId: first.documentId, topicId: 4 })).toMatchObject({ status: "deleted", documentId: first.documentId });
  expect(double.state.exchanges.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/targets/first/owner/chats/-101/memory/${first.documentId}`, query: [["topic_id", "4"]] });
  expect(await run({ action: "memory_delete", chat: "-101", documentId: first.documentId })).toMatchObject({ reason: "not_found" });
  const held = double.state.requests;
  for (const bad of [{ ...save, chat: "101" }, { ...save, clientRequestId: undefined }, { ...save, kind: "short" }, { ...save, title: "" },
    { action: "memory_delete", chat: "-101", documentId: 0 }, { action: "memory_list", chat: "-101", q: " " }])
    expect(await run(bad)).toMatchObject({ reason: "invalid_arguments" });
  expect(double.state.requests).toBe(held);
});

test("C7 refusals keep their codes; a lost write answer is uncertain and its identical retry acts once", async () => {
  for (const [status, code] of [[404, "not_in_owner_chat"], [403, "not_chat_admin"], [409, "managed_by_grid"], [409, "write_in_progress"],
    [409, "write_outcome_unknown"], [422, "too_long"]] as const) {
    reset(); double.state.forcedOnce = { status, body: { error: { code, message: "Synthetic private sentinel" } } };
    const answer = await run(sample.memory_save);
    expect(answer).toMatchObject({ available: false, reason: code, status });
    expect(JSON.stringify(answer)).not.toContain("sentinel");
  }
  reset();
  const effects = double.state.effects;
  double.state.dropAfterEffect = true;
  expect(await run({ ...sample.memory_save, clientRequestId: "dropped" })).toMatchObject({ available: false, reason: "outcome_unknown" });
  expect(double.state.effects).toBe(effects + 1);
  const replayed = await run({ ...sample.memory_save, clientRequestId: "dropped" });
  expect(replayed).toMatchObject({ available: true, status: "saved" });
  expect(await run({ ...sample.memory_save, clientRequestId: "dropped" })).toEqual(replayed);
  expect(double.state.effects).toBe(effects + 1);
  // A lost Business proposal is uncertain too; the same key finds the first proposal.
  double.state.dropAfterEffect = true;
  const proposal = { action: "business_reply", chat: "901", clientRequestId: "dropped-reply", content: "Synthetic" };
  expect(await run(proposal)).toMatchObject({ available: false, reason: "outcome_unknown", replyId: ownerChatKey("business_reply", context.caller, "901", "dropped-reply") });
  expect(await run(proposal)).toMatchObject({ available: true, status: "ready" });
  expect(double.state.effects).toBe(effects + 2);
  reset(); double.state.forcedOnce = { status: 500, body: { error: { code: "server_error", message: "server error" } } };
  expect(await run({ ...sample.business_reply, file: undefined, content: "Synthetic" })).toMatchObject({ reason: "outcome_unknown", status: 500 });
  reset(); double.state.forcedOnce = { status: 500, body: { error: { code: "server_error", message: "server error" } } };
  expect(await run(sample.memory_list)).toMatchObject({ reason: "service_error", status: 500 });
});

test("a write answered by anything short of a refusal is uncertain, and the same key acts once", async () => {
  const page = Buffer.from("<html>Synthetic front end</html>");
  const uncertain: Array<[string, WireAnswer]> = [
    ["408", { status: 408, body: { error: { code: "request_timeout", message: "timeout" } } }], ["520", { status: 520, body: {} }],
    ["524", { status: 524, body: {} }], ["302", { status: 302, body: {} }], ["malformed 200", { raw: page }], ["malformed 524", { status: 524, raw: page }],
    ["off-contract 200", { body: { status: "unheard" } }], ["off-contract 202", { status: 202, body: {} }],
    ["oversize 200", { body: { padding: "x".repeat(double.relay.limits.max_response_bytes) } }],
  ];
  for (const [name, answer] of uncertain) {
    const requestId = `uncertain-${name}`;
    for (const input of [{ action: "business_reply", chat: "901", clientRequestId: requestId, content: "Synthetic" },
      { ...sample.memory_save, kind: "searchable", clientRequestId: requestId }]) {
      reset();
      const effects = double.state.effects;
      // The service acts, and the answer the caller gets is the front end's.
      double.state.replaceAfterEffect = answer;
      expect([name, await run(input)]).toMatchObject([name, { available: false, action: input.action, reason: "outcome_unknown" }]);
      expect([name, double.state.effects]).toEqual([name, effects + 1]);
      expect([name, await run(input)]).toMatchObject([name, { available: true }]);
      expect([name, double.state.effects]).toEqual([name, effects + 1]);
    }
    reset();
    const saved = await run({ ...sample.memory_save, kind: "searchable", clientRequestId: `${requestId}-deleted` });
    if (!saved.available) throw new Error("missing saved entry");
    const deletion = { action: "memory_delete", chat: "-101", documentId: saved.documentId };
    double.state.replaceAfterEffect = answer;
    const deleted = await run(deletion);
    expect([name, deleted]).toMatchObject([name, { available: false, reason: "outcome_unknown" }]);
    // The deletion takes no key, so its note must not ask for one.
    if (!deleted.available) expect(deleted.note).not.toContain("clientRequestId");
    expect([name, await run(deletion)]).toMatchObject([name, { available: false, reason: "not_found" }]);
    // A read has nothing to repeat safely, so it keeps naming what went wrong.
    reset(); double.state.replaceAfterEffect = answer;
    expect([name, await run(sample.memory_list)]).not.toMatchObject([name, { reason: "outcome_unknown" }]);
  }
});

test("a proven refusal of a write stays a refusal", async () => {
  for (const [status, code, reason] of [[400, "malformed", "invalid_arguments"], [401, "unauthorized", "unauthorized"], [403, "unlisted", "forbidden"],
    [404, "not_found", "not_found"], [409, "conflict", "conflict"], [429, "rate_limited", "rate_limited"],
    [503, "temporarily_unavailable", "temporarily_unavailable"]] as const)
    for (const action of ["business_reply", "memory_save", "memory_delete"] as const) {
      reset(); double.state.forcedOnce = { status, body: { error: { code, message: "refused" } } };
      const input = action === "business_reply" ? { ...sample[action], file: undefined, content: "Synthetic" } : sample[action];
      expect([status, action, await run(input)]).toMatchObject([status, action, { available: false, reason, status }]);
    }
});

test("the Business list repeats q with the signed cursor and restarts from page one when Celestia no longer accepts it", async () => {
  reset();
  const first = await run({ action: "business_chats", q: "synthetic", limit: 1 });
  expect(first).toMatchObject({ available: true, chats: [{ chat: "901" }] });
  // The wire carries paused; no per-chat pause exists, so none is shown.
  expect(JSON.stringify(first)).not.toContain("paused");
  expect(first).not.toHaveProperty("cursorReset");
  if (!first.available || typeof first.nextCursor !== "string") throw new Error("missing directory cursor");
  const signed = directoryCursorAfter(901);
  const second = await run({ action: "business_chats", q: "synthetic", limit: 1, cursor: first.nextCursor });
  expect(second).toMatchObject({ available: true, chats: [{ chat: "902" }], nextCursor: null });
  expect(double.state.exchanges.at(-1)!.query).toEqual([["q", "synthetic"], ["cursor", signed], ["limit", "1"]]);

  double.state.forcedOnce = { status: 400, body: { error: { code: "malformed", message: "malformed" } } };
  const held = double.state.requests;
  const restarted = await run({ action: "business_chats", q: "synthetic", limit: 1, cursor: first.nextCursor });
  expect(restarted).toMatchObject({ available: true, cursorReset: true, chats: [{ chat: "901" }] });
  expect(double.state.requests).toBe(held + 2);
  expect(double.state.exchanges.slice(-2).map(exchange => exchange.query)).toEqual([
    [["q", "synthetic"], ["cursor", signed], ["limit", "1"]], [["q", "synthetic"], ["limit", "1"]]]);

  // Without a cursor, or when page one is refused as well, the refusal stands after one restart at most.
  double.state.forced = { status: 400, body: { error: { code: "malformed", message: "malformed" } } };
  for (const [cursor, calls] of [[undefined, 1], [first.nextCursor, 2]] as const) {
    const before = double.state.requests;
    expect(await run({ action: "business_chats", q: "synthetic", ...(cursor ? { cursor } : {}) })).toMatchObject({ available: false, reason: "invalid_arguments", status: 400 });
    expect(double.state.requests).toBe(before + calls);
  }
  // Another refusal of a cursor page is not a stale cursor.
  reset(); double.state.forcedOnce = { status: 503, body: { error: { code: "unavailable", message: "unavailable" } } };
  expect(await run({ action: "business_chats", q: "synthetic", cursor: first.nextCursor })).toMatchObject({ available: false, reason: "service_error" });
});

test("chats with kind business or clone_private names the one list action, and other bodies stay group reads", () => {
  expect(ownerChatRequest({ op: "chats", kind: "business", query: "synthetic", limit: 5 })).toEqual({ action: "business_chats", q: "synthetic", limit: 5 });
  expect(ownerChatRequest({ op: "chats", kind: "clone_private", cursor: "held" })).toEqual({ action: "private_chats", cursor: "held" });
  expect(ownerChatRequest({ op: "memory_list", action: "memory_delete", chat: "-101" })).toEqual({ action: "memory_list", chat: "-101" });
  for (const body of [{ op: "chats" }, { op: "chats", kind: "group" }, { op: "groups", kind: "business" }, { op: "messages" }, {}, null, "chats"])
    expect(ownerChatRequest(body)).toBeNull();
});

test("a switched-off Business connection is named so, and an enrolment code never leaves a private chat", async () => {
  reset(); double.state.forcedOnce = { status: 403, body: { error: { code: "paused", message: "paused" } } };
  expect(await run({ ...sample.business_reply, file: undefined, content: "Synthetic" }))
    .toMatchObject({ available: false, reason: "paused", status: 403, note: "The owner's Telegram Business connection is switched off." });
  const code = ["DLG", "0123456789AB"].join("-");
  const page = { chat_id: 701, title: "Synthetic person 1", timezone: "Europe/Kyiv", start: "2026-12-18T00:00:00+00:00", end: "2026-12-19T00:00:00+00:00",
    oldest_stored_at: null, next_cursor: null, messages: [{ message_id: 1, sent_at: "2026-12-18T01:00:00Z", edited_at: null,
      author: { user_id: 11, name: "Synthetic person 1", username: null }, from_assistant: false, thread_id: null, reply_to_message_id: null,
      text: `my code is ${code}`, media: null, truncated: false }] };
  validateWire("OwnerHistoryPage", page);
  double.state.forcedOnce = { body: page };
  expect(await run({ action: "private_messages", chat: "701" })).toMatchObject({ available: true, messages: [{ text: "my code is [enrolment code]" }] });
});

test("a paused pairing is named as the pairing, not as the Business connection", async () => {
  reset(); double.relay.paused = true;
  try {
    const answer = await run(sample.business_chats);
    expect(answer).toMatchObject({ available: false, reason: "paused", note: "The Celestia pairing is paused." });
  } finally { double.relay.paused = false; }
});

test("switch OFF, lost caller authority and a 429 cooldown send nothing", async () => {
  reset(); enabled = false;
  const before = double.state.requests;
  for (const action of OWNER_CHAT_ACTIONS) expect(await run(sample[action])).toMatchObject({ available: false, reason: "switch_off" });
  expect(descriptorReads).toEqual([]);
  reset();
  for (const action of OWNER_CHAT_ACTIONS) expect(await run(sample[action], { authorized: () => false })).toMatchObject({ action, reason: "caller_refused" });
  expect(descriptorReads).toEqual([]);
  // Authority lost after admission is caught again right before the send.
  for (const action of OWNER_CHAT_ACTIONS.filter(name => name !== "business_reply")) {
    let checks = 0;
    expect(await run(sample[action], { authorized: () => ++checks === 1 })).toMatchObject({ action, reason: "caller_refused" });
    expect(checks).toBe(2);
  }
  expect(double.state.requests).toBe(before);
  double.state.forcedOnce = { status: 429, headers: { "Retry-After": "3" }, body: { error: { code: "rate_limited", message: "rate limited", retry_after_s: 3 } } };
  expect(await run(sample.memory_list)).toMatchObject({ reason: "rate_limited", retryAfterSeconds: 3 });
  const limited = double.state.requests;
  expect(await run(sample.business_chats)).toMatchObject({ reason: "rate_limited" });
  expect(double.state.requests).toBe(limited);
  now += 3000;
  expect(await run(sample.business_chats)).toMatchObject({ available: true });
});

test("the production descriptor port reads features live, caches them briefly and ignores a descriptor for another API base", async () => {
  let reads = 0, listed = ["relay_owner_memory"], apiBase = "";
  const service = await startTestRelay(req => {
    if (req.url !== "/.well-known/delegatus-relay.json") return { status: 404, body: {} };
    reads++;
    return { body: { protocol: "delegatus-relay", versions: [1], name: "Fixture", description: "", api_base: apiBase, kinds: ["answer"], features: listed,
      liveness: { poll_freshness_s: 30, claim_window_s: 30, ack_window_s: 30, heartbeat_interval_s: 10, stall_window_s: 60 },
      limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 } } };
  });
  try {
    apiBase = `${service.origin}/api/relay/v1`;
    const relay = { ...double.relay, id: "descriptor-port", origin: service.origin, api_base: apiBase };
    const at = Date.parse("2026-12-18T09:00:00Z");
    expect(await liveDescriptorFeatures(relay, false, at)).toEqual(["relay_owner_memory"]);
    listed = [...ALL_FENCES];
    expect(await liveDescriptorFeatures(relay, false, at + 1000)).toEqual(["relay_owner_memory"]);
    expect(reads).toBe(1);
    expect(await liveDescriptorFeatures(relay, true, at + 2000)).toEqual(ALL_FENCES);
    expect(await liveDescriptorFeatures(relay, false, at + 40_000)).toEqual(ALL_FENCES);
    expect(reads).toBe(3);
    apiBase = `${service.origin}/other/v1`;
    expect(await liveDescriptorFeatures(relay, true, at + 41_000)).toBeNull();
  } finally { await service.close(); }
});
