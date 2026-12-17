import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import { statePath } from "@/lib/configDir";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import { recentOutboundAcrossChats } from "@/lib/telegram/bot/relayAnswers";
import {
  citedWorkIds,
  markUncitedSendClaims,
  readOwnerFreshState,
  recordRelayAnswerInBotStore,
  UNKNOWN_SEND_NOTE,
  uncitedSendClaims,
  type OwnerFreshState,
  type RelayAnswerStoreContext,
} from "./answerBotStore";
import { contextRequest, relayReply } from "./request.fixture";
import { runClaimedRequest } from "./runner";
import { updateRelayStore, type PairedRelay } from "./store";
import { setRelaySwitch } from "./switches";
import { startTestRelay } from "./testRelay";
import type { PublishedRelayReference } from "./publishedReferences";

// Synthetic times: the owner's chat and a group, deliveries an hour before the question.
const epoch = Date.parse("2026-12-17T05:11:00Z");
const seconds = (iso: string) => Date.parse(iso) / 1000;
const OWNER_CHAT = 41;
const GROUP_CHAT = -1001234;
let filename: string;
let store: TelegramBotStore;

beforeAll(() => {
  setSystemTime(epoch);
  // Each turn starts its own conversation; continuation has its own suite.
  setRelaySwitch("chain_conversations", false);
  filename = statePath("telegram/bot.sqlite");
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  store = new TelegramBotStore(filename);
  store.recordLookedUpChat({ id: OWNER_CHAT, type: "private", first_name: "Owner" }, null, new Date(epoch - 7200_000));
  store.recordLookedUpChat({ id: GROUP_CHAT, type: "supergroup", title: "Clips" }, "member", new Date(epoch - 7200_000));
  // Four videos delivered into the group by a seat, none in the owner's chat.
  store.completeSend({ callerKey: "document:conversation_seat", clientRequestId: "clips", chatId: String(GROUP_CHAT), conversationId: "conversation_seat",
    sent: [1, 2, 3, 4].map(index => ({ messageId: 4510 + index, date: seconds("2026-12-17T01:01:00Z") + index, text: `Clip ${index}`,
      replyToMessageId: null, topicId: null, kind: "document" as const, filename: `clip-${index}.mp4` })), now: new Date("2026-12-17T01:01:05Z") });
});
afterAll(() => { store.close(); setSystemTime(); });

const sender = (requestId: string) => ({ kind: "relay_answerer", relayId: "relay_fresh", targetId: contextRequest.target_id, requestId });

async function ownerTurn(requestId: string, finalText: string) {
  const completions: Array<{ outcome: string; answer?: { text: string; action: string } }> = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body as (typeof completions)[number]);
    return { body: { status: "accepted", duplicate: false } };
  });
  const relay: PairedRelay = {
    id: "relay_fresh", origin: service.origin, api_base: `${service.origin}/v1`, name: "Fixture", description: "", credential: "fixture",
    owner: { namespace: "telegram", id: String(OWNER_CHAT), display_name: "Owner", handle: null }, pairedAt: new Date(epoch).toISOString(), paused: false,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: contextRequest.target_id, name: "Delegatus", answered_by: "install", fallback: "service",
      enabled: true, ownerTier: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 }],
  };
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture", kind: "managed", home: process.env.HOME!, transcriptRoot: process.env.HOME!, env: { ...process.env } } });
  const prompts: string[] = [];
  const conversationId = `conversation_${requestId}`;
  try {
    updateRelayStore(state => ({ ...state, relays: [relay] }));
    await runClaimedRequest(relay, {
      ...contextRequest, request_id: requestId, claimed_at: new Date(epoch).toISOString(), chat: { key: "owner_private_chat_key", type: "private" },
      owner_delivery: { chat_id: OWNER_CHAT, reply_to_message_id: 70, message_thread_id: null },
      answer: { max_chars: 4000, progress: "none" },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, tools: [], short_term_memory: null,
        conversation: [{ id: "m1", author: { key: "u1", name: "Owner", self: false }, sent_at: new Date(epoch - 30_000).toISOString(),
          text: "Did the four videos go out?", reply_to: null }] },
    }, undefined, { leaseWorker: false, ownerPorts: {
      launch: async body => { prompts.push(String(body.prompt)); return { status: 202, body: { conversationId } }; },
      observe: async () => ({ state: "ended", finalText: relayReply(finalText) }),
      stop: async () => { throw new Error("a settled reply needs no cancellation"); },
    } });
  } finally {
    selection.mockRestore();
    await service.close();
  }
  const fresh = /<delegatus_fresh_state>\n([\s\S]*?)\n<\/delegatus_fresh_state>/.exec(prompts.join("\n"));
  return { completions, conversationId, fresh: fresh ? JSON.parse(fresh[1]!) as OwnerFreshState : null };
}

test("the owner's answerer sees a delivery made in another chat and its answer is stored with sentBy", async () => {
  const text = "The four videos were sent to Clips as messages 4511, 4512, 4513 and 4514 at 01:01Z.";
  const turn = await ownerTurn("fresh_cited", text);
  // B: the input carried the group's deliveries, with ids, kinds and filenames.
  expect(turn.fresh?.recent_sends.filter(send => send.chat === String(GROUP_CHAT)).map(send => [send.message_id, send.kind, send.filename, send.sent_by]))
    .toEqual([4514, 4513, 4512, 4511].map(id => [id, "document", `clip-${id - 4510}.mp4`, "conversation"]));
  // A cited claim is posted as written.
  expect(turn.completions).toEqual([expect.objectContaining({ outcome: "answered", answer: expect.objectContaining({ action: "reply", text }) })]);
  // A: the accepted answer is in the bot store for the owner's chat, attributed.
  const rows = store.messagesPage(String(OWNER_CHAT), { limit: 10, maxChars: 4000 }).messages.filter(row => row.sentBy && "conversationId" in row.sentBy
    && row.sentBy.relayAnswer?.requestId === "fresh_cited");
  expect(rows).toEqual([expect.objectContaining({ messageId: null, direction: "out", kind: "text", text, replyToMessageId: 70,
    sentBy: { conversationId: turn.conversationId, relayAnswer: sender("fresh_cited") } })]);
});

test("a past-send claim with no stored outcome is posted as unknown, and the next answerer sees the earlier answer", async () => {
  const claim = "The four videos were not sent because the bot could not send mp4.";
  const turn = await ownerTurn("fresh_uncited", claim);
  expect(turn.completions).toHaveLength(1);
  const posted = turn.completions[0]!.answer!.text;
  expect(posted).toBe(`${claim}\n\n${UNKNOWN_SEND_NOTE.en}`);
  // The earlier relay answer is one of the rows this turn's answerer was shown.
  expect(turn.fresh?.recent_sends.find(send => send.relay_request_id === "fresh_cited")).toMatchObject({ chat: String(OWNER_CHAT), message_id: null, sent_by: "relay_answer" });
  const stored = store.messagesPage(String(OWNER_CHAT), { limit: 10, maxChars: 4000 }).messages
    .find(row => row.sentBy && "conversationId" in row.sentBy && row.sentBy.relayAnswer?.requestId === "fresh_uncited");
  expect(stored?.text).toBe(posted);
});

test("an uncited claim is found only where it states a past send's outcome without citing or saying unknown", () => {
  const stored = [{ messageId: 4512 }, { messageId: null }];
  expect(uncitedSendClaims("The video was sent.", stored)).toEqual(["The video was sent."]);
  expect(uncitedSendClaims("Відео не надіслані, бо бот не міг відправити mp4.", stored)).toHaveLength(1);
  expect(uncitedSendClaims("I could not send the file.", stored)).toHaveLength(1);
  // Citing a stored row's message id, saying unknown, planning, or a handoff are not claims to mark.
  expect(uncitedSendClaims("The video was sent as message 4512.", stored)).toEqual([]);
  expect(uncitedSendClaims("Whether the video was sent is unknown.", stored)).toEqual([]);
  expect(uncitedSendClaims("Не знаю, чи відео доставлено.", stored)).toEqual([]);
  expect(uncitedSendClaims("I will send the video now.", stored)).toEqual([]);
  expect(uncitedSendClaims("Your request was sent to the project seat.", stored)).toEqual([]);
  // A number that is no stored row does not count as a citation.
  expect(uncitedSendClaims("The video was sent as message 9999.", stored)).toHaveLength(1);
});

test("marking keeps an answer whole when it fits, truncates to the limit, and leaves mention offsets alone", () => {
  const claim = "Фото надіслано.";
  expect(markUncitedSendClaims(claim, [], "uk", 4000)).toEqual({ text: `${claim}\n\n${UNKNOWN_SEND_NOTE.uk}`, uncited: 1 });
  const long = `${"x".repeat(200)} The file was sent.`;
  const limit = Array.from(UNKNOWN_SEND_NOTE.en).length + 52;
  const cut = markUncitedSendClaims(long, [], "en", limit);
  expect(Array.from(cut.text).length).toBe(limit);
  expect(cut.text.endsWith(UNKNOWN_SEND_NOTE.en)).toBe(true);
  expect(markUncitedSendClaims(long, [], "en", limit, false)).toEqual({ text: long, uncited: 1 });
  expect(markUncitedSendClaims("All good.", [], "en", 4000)).toEqual({ text: "All good.", uncited: 0 });
});

test("fresh state names the tasks and lanes a turn cites, reports an unreadable store, and leaves unknown ids out", async () => {
  const taskId = ["0a1b2c3d", "4e5f", "4a6b", "8c7d", "9e0f1a2b3c4d"].join("-");
  expect(citedWorkIds([`See task ${taskId} and lane 14f0eed7, not commit 605f9b0e57.`])).toEqual({ tasks: [taskId], lanes: ["14f0eed7"] });
  const asked: string[] = [];
  const state = await readOwnerFreshState([`Is ${taskId} done?`, null, "Lane 14f0eed7 and 0badc0de?"], {
    now: () => epoch,
    recentSends: async since => { expect(since).toBe(Math.floor(epoch / 1000) - 48 * 3600); throw new Error("store busy"); },
    task: async id => { asked.push(id); return { kind: "task", id, status: "assigned", title: "Relay answer state", updated_at: null, lanes: ["14f0eed7"] }; },
    lane: async id => { asked.push(id); return id === "14f0eed7" ? { kind: "lane", id, state: "running", stage: "build", detail: null, closed_at: null, tasks: [taskId] } : null; },
  });
  expect(state).toEqual({ read_at: new Date(epoch).toISOString(), window_hours: 48, recent_sends: [], store_unavailable: true, linked: [
    { kind: "task", id: taskId, status: "assigned", title: "Relay answer state", updated_at: null, lanes: ["14f0eed7"] },
    { kind: "lane", id: "14f0eed7", state: "running", stage: "build", detail: null, closed_at: null, tasks: [taskId] }] });
  expect(asked).toEqual([taskId, "14f0eed7", "0badc0de"]);
});

test("an answer outside the owner's destination resolves its chat only through a confirmed publication reference", async () => {
  const base: RelayAnswerStoreContext = { relayId: "relay_fresh", apiBase: "https://relay.invalid/v1", targetId: "target_1", requestId: "group_answer",
    conversationId: null, answer: { action: "reply", text: "Noted.", reply_to: "g2" }, at: epoch,
    request: { input: { ...contextRequest.input, respond_to: "g2", conversation: [
      { id: "g1", author: { key: "bot", name: "Assistant", self: true }, sent_at: new Date(epoch - 60_000).toISOString(), text: "Earlier", reply_to: null },
      { id: "g2", author: { key: "u2", name: "Member", self: false }, sent_at: new Date(epoch - 30_000).toISOString(), text: "Thanks", reply_to: "g1" },
    ] } } as RelayAnswerStoreContext["request"] };
  const reference = (chatId: string, key: string, messageId: number, apiBase = base.apiBase): PublishedRelayReference =>
    ({ key, apiBase, targetId: "target_1", messageKey: key, chatId, messageId, topicId: null });
  const none = { file: () => filename, reference: () => null };
  expect(await recordRelayAnswerInBotStore(base, none)).toBe("chat_unresolved");
  // A reference from another relay base proves nothing.
  expect(await recordRelayAnswerInBotStore(base, { file: () => filename, reference: (_a, _t, key) => key === "g1" ? reference(String(GROUP_CHAT), key, 900, "https://other.invalid/v1") : null }))
    .toBe("chat_unresolved");
  expect(await recordRelayAnswerInBotStore(base, { file: () => filename, reference: (_a, _t, key) => key === "g1" ? reference(String(GROUP_CHAT), key, 900) : null }))
    .toBe("recorded");
  const rows = await recentOutboundAcrossChats(filename, { since: Math.floor(epoch / 1000) - 60, limit: 64, maxChars: 40 });
  expect(rows.find(row => row.sentBy.relayAnswer?.requestId === "group_answer")).toMatchObject({ chatId: String(GROUP_CHAT), messageId: null,
    replyToMessageId: null, sentBy: { conversationId: null } });
  expect(await recordRelayAnswerInBotStore({ ...base, requestId: "elsewhere", delivery: { chat_id: 777, reply_to_message_id: 1, message_thread_id: null } }, none))
    .toBe("chat_not_covered");
  expect(await recordRelayAnswerInBotStore({ ...base, requestId: "silent", answer: { action: "ignore", text: "", reply_to: null } }, none)).toBe("not_a_reply");
  // A store failure never escapes into the delivery path.
  expect(await recordRelayAnswerInBotStore({ ...base, delivery: { chat_id: OWNER_CHAT, reply_to_message_id: 1, message_thread_id: null } },
    { file: () => { throw new Error("unavailable"); }, reference: () => null })).toBe("failed");
});

test("a late answer sent as the clone records Telegram's ids in place of a placeholder", async () => {
  const context: RelayAnswerStoreContext = { relayId: "relay_fresh", apiBase: "https://relay.invalid/v1", targetId: "target_1", requestId: "late_answer",
    conversationId: "conversation_late", answer: { action: "reply", text: "Late reply.", reply_to: "m1" }, at: epoch,
    delivery: { chat_id: OWNER_CHAT, reply_to_message_id: 70, message_thread_id: null } };
  const ports = { file: () => filename, reference: () => null };
  expect(await recordRelayAnswerInBotStore(context, ports)).toBe("recorded");
  expect(await recordRelayAnswerInBotStore({ ...context, receipts: [{ chatId: String(OWNER_CHAT), messageId: 812, text: "Late reply.", topicId: null, replyToMessageId: 70 }] }, ports))
    .toBe("recorded");
  const rows = store.messagesPage(String(OWNER_CHAT), { limit: 20, maxChars: 4000 }).messages
    .filter(row => row.sentBy && "conversationId" in row.sentBy && row.sentBy.relayAnswer?.requestId === "late_answer");
  expect(rows.map(row => [row.messageId, row.text, row.replyToMessageId])).toEqual([[812, "Late reply.", 70]]);
});
