import type { ExternalRelayRequest } from "./protocol";
import type { OwnerInstruction } from "./profile";

/** How many earlier rows of the chat a guest owner turn is shown, oldest first. */
export const CHAT_CONTEXT_ROWS = 8;
/** A row's text is cut to this many Unicode code points. */
const ROW_POINTS = 600;

type Row = { message_id: string | null; author: string | null; text: string;
  /** Present when the replied-to message is outside the supplied rows and only its quoted part reached us. */
  source?: "quoted_part_of_replied_to_message" | "untrusted_external_reply_context_from_another_chat" };
export type OwnerChatContext = { reply_to: Row | null; recent: Row[] };
type Message = ExternalRelayRequest["input"]["conversation"][number];

const cut = (text: string) => {
  const points = [...text.trim()];
  return points.length > ROW_POINTS ? `${points.slice(0, ROW_POINTS - 1).join("").trimEnd()}…` : points.join("");
};

function row(message: Message, ownerKey: string | undefined): Row | null {
  // A chat event keeps its generated label and its kind; the author is the visible sender.
  const event = message.service ? `${message.text.trim() || "[service]"} ${JSON.stringify({ kind: message.service.kind, raw_type: message.service.raw_type })}` : "";
  const said = event || message.text.trim() || message.media_description?.trim()
    || (message.media?.length ? `[${[...new Set(message.media.map(media => media.kind))].join(", ")}]` : "");
  if (!said) return null;
  const who = message.author.self ? "assistant" : message.author.key === ownerKey ? "owner" : message.author.name;
  return { message_id: message.id, author: who, text: cut(said) };
}

/**
 * What a guest chat (a Business chat or another person's chat) shows around the
 * owner's request: the message it replies to, with its author, and the last few
 * messages before it, oldest first. Both come from the conversation the paired
 * service supplied, so nothing is stored or fetched here. The rows are data in
 * the prompt, like the conversation they are copied from.
 */
export function ownerChatContext(request: ExternalRelayRequest, owner: OwnerInstruction): OwnerChatContext | null {
  if (request.delivery !== "guest" || request.input.respond_to !== owner.messageId) return null;
  const messages = request.input.conversation;
  const index = messages.findIndex(message => message.id === owner.messageId);
  const trigger = messages[index];
  if (!trigger) return null;
  const ownerKey = request.input.requester?.key;
  const target = trigger.reply_to ? messages.find(message => message.id === trigger.reply_to) : undefined;
  // A reply to a message outside the supplied rows still carries its quoted part.
  const quote = trigger.quote?.text.trim(), external = trigger.external_reply_context?.trim();
  const reply = target ? row(target, ownerKey)
    : quote ? { message_id: trigger.reply_to, author: null, text: cut(quote), source: "quoted_part_of_replied_to_message" as const }
    : external ? { message_id: trigger.reply_to, author: null, text: cut(external), source: "untrusted_external_reply_context_from_another_chat" as const } : null;
  // Rows arrive in the service's order; the window follows send time, with position breaking ties.
  const sentAt = Date.parse(trigger.sent_at);
  const earlier = messages.map((message, position) => ({ message, position }))
    .filter(({ message, position }) => message.id !== owner.messageId && message.id !== target?.id
      && (Date.parse(message.sent_at) < sentAt || Date.parse(message.sent_at) === sentAt && position < index))
    .sort((a, b) => Date.parse(a.message.sent_at) - Date.parse(b.message.sent_at) || a.position - b.position)
    .map(({ message }) => row(message, ownerKey)).filter((value): value is Row => value !== null)
    .slice(-CHAT_CONTEXT_ROWS);
  return reply || earlier.length ? { reply_to: reply, recent: earlier } : null;
}
