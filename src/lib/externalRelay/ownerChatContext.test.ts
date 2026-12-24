import { expect, test } from "bun:test";
import { CHAT_CONTEXT_ROWS, ownerChatContext } from "./ownerChatContext";
import { ownerRunPrompt } from "./ownerRun";
import fs from "node:fs";
import path from "node:path";
import { requestSchema, type ExternalRelayRequest } from "./protocol";

type Message = ExternalRelayRequest["input"]["conversation"][number];

const source = fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/claimed_guest_owner.json"), "utf8");
/** A guest (Business) chat: a counterpart, the owner, and an owner request that replies to the counterpart. */
function guestChat(rows: number, overrides: Partial<Message> = {}) {
  const request = requestSchema.parse(JSON.parse(source).request);
  const base = request.input.conversation.find(message => message.id === request.input.respond_to)!;
  const ownerKey = request.input.requester!.key;
  const counterpart = { key: "counterpart-key", name: "Counterpart", self: false };
  const history: Message[] = Array.from({ length: rows }, (_, index) => ({ ...base, id: `row-${index}`, author: counterpart,
    sent_at: new Date(Date.UTC(2026, 11, 19, 10, index)).toISOString(), text: `history ${index}`, reply_to: null }));
  const target = history[Math.max(0, rows - 3)];
  const trigger: Message = { ...base, id: "trigger", author: { key: ownerKey, name: "Owner", self: false },
    sent_at: new Date(Date.UTC(2026, 11, 19, 12)).toISOString(), text: "can we fix this? hand it over", reply_to: target?.id ?? null, ...overrides };
  request.input.conversation = [...history, trigger];
  request.input.respond_to = trigger.id;
  const owner = { messageId: trigger.id, text: trigger.text, requestText: null };
  return { request, owner, target: target!, history, trigger };
}
const section = (prompt: string, name: string) => JSON.parse(prompt.match(new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`))![1]!);

test("a guest owner turn shows the replied-to message with its author and the last rows, oldest first", () => {
  const { request, owner, target } = guestChat(20);
  const context = ownerChatContext(request, owner)!;
  expect(context.reply_to).toEqual({ message_id: target.id, author: "Counterpart", text: target.text });
  expect(context.recent).toHaveLength(CHAT_CONTEXT_ROWS);
  expect(context.recent.map(row => row.message_id)).toEqual(
    request.input.conversation.slice(0, -1).filter(message => message.id !== target.id).slice(-CHAT_CONTEXT_ROWS).map(message => message.id));
  expect(context.recent.at(-1)!.message_id).toBe("row-19");
  const prompt = ownerRunPrompt(request, owner, 1);
  expect(section(prompt, "chat_context")).toEqual(context);
});

test("the window is bounded in rows and in row length, and order follows the send time", () => {
  const { request, owner, history } = guestChat(12);
  history[11]!.text = "x".repeat(5000);
  // The service may deliver rows out of order.
  request.input.conversation.reverse();
  const context = ownerChatContext(request, owner)!;
  expect(context.recent).toHaveLength(CHAT_CONTEXT_ROWS);
  const sent = context.recent.map(row => Date.parse(request.input.conversation.find(message => message.id === row.message_id)!.sent_at));
  expect(sent).toEqual([...sent].sort((a, b) => a - b));
  expect([...context.recent.at(-1)!.text].length).toBeLessThanOrEqual(600);
  expect(JSON.stringify(context).length).toBeLessThan(CHAT_CONTEXT_ROWS * 900);
});

test("labels the owner's and the assistant's own rows and keeps media-only rows", () => {
  const { request, owner, history } = guestChat(6);
  history[0]!.author = { key: request.input.requester!.key, name: "Owner", self: false };
  history[1]!.author = { key: "bot-key", name: "Bot", self: true };
  history[2]!.text = "";
  history[2]!.media = [{ ref: "photo-ref", kind: "photo", availability: "ready" }];
  const authors = ownerChatContext(request, owner)!.recent.map(row => [row.message_id, row.author, row.text]);
  expect(authors).toContainEqual(["row-0", "owner", "history 0"]);
  expect(authors).toContainEqual(["row-1", "assistant", "history 1"]);
  expect(authors).toContainEqual(["row-2", "Counterpart", "[photo]"]);
});

test("a service event stays in the recent rows with its label and kind, under its visible sender", () => {
  const { request, owner, history } = guestChat(6);
  history[1]!.text = "[Gift event]";
  history[1]!.kind = "service";
  history[1]!.service = { kind: "gift", actor: history[1]!.author.key, raw_type: "gift" };
  const rows = ownerChatContext(request, owner)!.recent;
  expect(rows).toContainEqual({ message_id: "row-1", author: "Counterpart", text: '[Gift event] {"kind":"gift","raw_type":"gift"}' });
});

test("a reply to a message outside the rows keeps its quoted part, marked by where it came from", () => {
  const quoted = guestChat(2, { reply_to: "missing", quote: { text: "the quoted part" } });
  expect(ownerChatContext(quoted.request, quoted.owner)!.reply_to).toEqual(
    { message_id: "missing", author: null, text: "the quoted part", source: "quoted_part_of_replied_to_message" });
  const external = guestChat(2, { reply_to: "missing", external_reply_context: "from another chat" });
  expect(ownerChatContext(external.request, external.owner)!.reply_to).toMatchObject(
    { text: "from another chat", source: "untrusted_external_reply_context_from_another_chat" });
});

test("no section without a guest delivery, a matching trigger or any context", () => {
  const { request, owner } = guestChat(5);
  expect(ownerChatContext({ ...request, delivery: undefined }, owner)).toBeNull();
  expect(ownerChatContext(request, { ...owner, messageId: "someone-else" })).toBeNull();
  expect(ownerRunPrompt({ ...request, delivery: undefined }, owner, 1)).not.toContain("<chat_context>");
  const alone = guestChat(0, { reply_to: null });
  expect(ownerChatContext(alone.request, alone.owner)).toBeNull();
  expect(ownerRunPrompt(alone.request, alone.owner, 1)).not.toContain("<chat_context>");
});
