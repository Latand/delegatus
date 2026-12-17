import { statePath } from "@/lib/configDir";
import {
  recentOutboundAcrossChats,
  recordRelayAnswerPost,
  type RecentOutboundRow,
  type RelayAnswerPart,
  type RelayAnswerRecordResult,
} from "@/lib/telegram/bot/relayAnswers";
import { publishedRelayReference, type PublishedRelayReference } from "./publishedReferences";
import type { ExternalRelayAnswer, ExternalRelayRequest, OwnerDelivery } from "./protocol";

/**
 * The relay answerer and the Telegram bot store.
 *
 * A: an accepted relay answer is written into the bot store when the chat it
 *    went to is one the store covers, attributed to the relay request and the
 *    answering conversation.
 * B: before an owner turn, the answerer is shown the store's newest outbound
 *    rows across the owner's chats and the current status of the tasks and
 *    lanes the turn names; after it, a statement about a past send that cites
 *    no stored row is marked as unknown.
 */

const botStoreFile = () => statePath("telegram/bot.sqlite");

export type RelayAnswerStoreContext = {
  relayId: string;
  apiBase: string;
  targetId: string;
  requestId: string;
  conversationId: string | null;
  answer: ExternalRelayAnswer;
  /** The owner destination the service gave this request, when it gave one. */
  delivery?: OwnerDelivery | null;
  /** The claim, when still held: its message keys can resolve the chat through confirmed publication references. */
  request?: Pick<ExternalRelayRequest, "input"> | null;
  /** Telegram ids returned by a delivery that sent the answer as the clone. */
  receipts?: ReadonlyArray<{ chatId: string; messageId: number; text: string | null; topicId: number | null; replyToMessageId: number | null }>;
  at: number;
};
export type RelayAnswerStorePorts = {
  file(): string;
  reference(apiBase: string, targetId: string, messageKey: string): PublishedRelayReference | null;
};
const productionStorePorts: RelayAnswerStorePorts = { file: botStoreFile, reference: publishedRelayReference };

function referenceFor(context: RelayAnswerStoreContext, ports: RelayAnswerStorePorts, key: string | null | undefined) {
  if (!key) return null;
  const reference = ports.reference(context.apiBase, context.targetId, key);
  return reference && reference.apiBase === context.apiBase && reference.targetId === context.targetId ? reference : null;
}

/** Records one accepted relay answer. Never throws: the answer has already
 * been delivered, and a store problem must not change its outcome. */
export async function recordRelayAnswerInBotStore(context: RelayAnswerStoreContext,
  ports: RelayAnswerStorePorts = productionStorePorts): Promise<RelayAnswerRecordResult | "not_a_reply" | "chat_unresolved" | "failed"> {
  try {
    const answer = context.answer;
    if (answer.action !== "reply") return "not_a_reply";
    const sender = { relayId: context.relayId, targetId: context.targetId, requestId: context.requestId };
    const date = Math.floor(context.at / 1000);
    const receipts = context.receipts?.filter(receipt => Number.isSafeInteger(receipt.messageId) && receipt.messageId > 0) ?? [];
    if (receipts.length) {
      const first = receipts[0]!;
      return await recordRelayAnswerPost(ports.file(), { chatId: first.chatId, sender, conversationId: context.conversationId, date,
        topicId: first.topicId, replyToMessageId: first.replyToMessageId,
        parts: receipts.filter(receipt => receipt.chatId === first.chatId).map(receipt => ({ messageId: receipt.messageId, kind: "text", text: receipt.text })) });
    }
    let chatId: string | null = null;
    let topicId: number | null = null;
    let replyToMessageId: number | null = null;
    if (context.delivery) {
      chatId = String(context.delivery.chat_id);
      topicId = context.delivery.message_thread_id;
      replyToMessageId = answer.reply_to ? context.delivery.reply_to_message_id : null;
    } else if (context.request) {
      // Every message of one claim belongs to one chat; any confirmed
      // publication reference among them names it.
      const keys = [answer.reply_to, context.request.input.respond_to,
        ...context.request.input.conversation.slice(-32).reverse().map(message => message.id)];
      const reference = keys.map(key => referenceFor(context, ports, key)).find(Boolean) ?? null;
      if (reference) {
        chatId = reference.chatId;
        topicId = reference.topicId ?? null;
        replyToMessageId = referenceFor(context, ports, answer.reply_to)?.messageId ?? null;
      }
    }
    if (!chatId) return "chat_unresolved";
    const parts: RelayAnswerPart[] = [];
    if (answer.text.trim()) parts.push({ messageId: null, kind: "text", text: answer.text });
    for (const attachment of answer.attachments ?? [])
      parts.push({ messageId: null, kind: attachment.kind, text: attachment.caption ?? null });
    if (!parts.length) return "not_a_reply";
    return await recordRelayAnswerPost(ports.file(), { chatId, sender, conversationId: context.conversationId, date, topicId, replyToMessageId, parts });
  } catch (error) {
    console.error("External relay answer bot-store record failed", JSON.stringify({ requestId: context.requestId,
      error: error instanceof Error ? error.name : "unknown" }));
    return "failed";
  }
}

/* ---- B: fresh state before an owner turn --------------------------------- */

export const FRESH_SENDS_WINDOW_HOURS = 48;
export const FRESH_SENDS_LIMIT = 16;
const FRESH_TEXT_CHARS = 160;
const LINKED_LIMIT = 8;

export type FreshSend = {
  chat: string;
  chat_title: string;
  message_id: number | null;
  at: string;
  kind: string;
  filename?: string;
  text: string | null;
  sent_by: "relay_answer" | "conversation" | "unattributed";
  conversation_id?: string;
  relay_request_id?: string;
};
export type LinkedStatus =
  | { kind: "task"; id: string; status: string; title: string; updated_at: string | null; lanes: string[] }
  | { kind: "lane"; id: string; state: string; stage: string | null; detail: string | null; closed_at: string | null; tasks: string[] };
export type OwnerFreshState = {
  read_at: string;
  window_hours: number;
  recent_sends: FreshSend[];
  /** Ids that named a task or lane; unknown ids are left out. */
  linked: LinkedStatus[];
  /** True when the bot store could not be read: past sends are then unknown. */
  store_unavailable?: true;
};
export type OwnerFreshStatePorts = {
  recentSends(since: number): Promise<RecentOutboundRow[]>;
  task(id: string): Promise<Extract<LinkedStatus, { kind: "task" }> | null>;
  lane(id: string): Promise<Extract<LinkedStatus, { kind: "lane" }> | null>;
  now(): number;
};

const firstLine = (text: string, chars: number) => {
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(Boolean) ?? "";
  return line.length > chars ? `${line.slice(0, chars - 1)}…` : line;
};

const productionFreshPorts: OwnerFreshStatePorts = {
  recentSends: since => recentOutboundAcrossChats(botStoreFile(), { since, limit: FRESH_SENDS_LIMIT, maxChars: FRESH_TEXT_CHARS }),
  task: async id => {
    const { loadTasksByIds } = await import("@/lib/tasks/store");
    const task = loadTasksByIds(new Set([id]))[0];
    return task ? { kind: "task", id: task.id, status: task.status, title: firstLine(task.text, 120),
      updated_at: task.updatedAt ?? null, lanes: (task.pipelineIds ?? []).slice(0, 4) } : null;
  },
  lane: async id => {
    const { getPipeline } = await import("@/lib/pipelines/engine");
    const lane = getPipeline(id);
    return lane ? { kind: "lane", id: lane.id, state: lane.state, stage: lane.cursor?.stageId ?? null,
      detail: lane.stateDetail ? firstLine(lane.stateDetail, 200) : null, closed_at: lane.closedAt, tasks: lane.taskIds.slice(0, 4) } : null;
  },
  now: Date.now,
};

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const SHORT_ID = /(?<![\p{L}\p{N}_-])[0-9a-f]{8}(?![\p{L}\p{N}_-])/giu;

/** Task ids (UUIDs) and lane ids (eight hex digits) named in the texts, in order. */
export function citedWorkIds(texts: readonly (string | null | undefined)[]): { tasks: string[]; lanes: string[] } {
  const tasks: string[] = [];
  const lanes: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(UUID)) {
      const id = match[0].toLowerCase();
      if (!tasks.includes(id)) tasks.push(id);
    }
    for (const match of text.replace(UUID, " ").matchAll(SHORT_ID)) {
      const id = match[0].toLowerCase();
      if (!lanes.includes(id)) lanes.push(id);
    }
  }
  return { tasks: tasks.slice(0, LINKED_LIMIT), lanes: lanes.slice(0, LINKED_LIMIT) };
}

function freshSend(row: RecentOutboundRow): FreshSend {
  return {
    chat: row.chat, chat_title: row.chatTitle, message_id: row.messageId, at: row.date, kind: row.kind,
    ...(row.filename ? { filename: row.filename } : {}),
    text: row.text === null ? null : row.truncated ? `${row.text}…` : row.text,
    sent_by: row.sentBy.relayAnswer ? "relay_answer" : row.sentBy.conversationId ? "conversation" : "unattributed",
    ...(row.sentBy.conversationId ? { conversation_id: row.sentBy.conversationId } : {}),
    ...(row.sentBy.relayAnswer ? { relay_request_id: row.sentBy.relayAnswer.requestId } : {}),
  };
}

/** Read just before the owner turn. Bounded: one indexed read per chat and at
 * most eight task and eight lane lookups. A failed read is reported, never guessed. */
export async function readOwnerFreshState(texts: readonly (string | null | undefined)[],
  ports: OwnerFreshStatePorts = productionFreshPorts): Promise<OwnerFreshState> {
  const now = ports.now();
  const state: OwnerFreshState = { read_at: new Date(now).toISOString(), window_hours: FRESH_SENDS_WINDOW_HOURS, recent_sends: [], linked: [] };
  try {
    state.recent_sends = (await ports.recentSends(Math.floor(now / 1000) - FRESH_SENDS_WINDOW_HOURS * 3600)).map(freshSend);
  } catch {
    state.store_unavailable = true;
  }
  const ids = citedWorkIds([...texts, ...state.recent_sends.map(send => send.text)]);
  for (const id of ids.tasks) {
    try { const task = await ports.task(id); if (task) state.linked.push(task); } catch { /* unknown stays out */ }
  }
  for (const id of ids.lanes) {
    try { const lane = await ports.lane(id); if (lane) state.linked.push(lane); } catch { /* unknown stays out */ }
  }
  return state;
}

/* ---- B: a past-send claim cites a stored row or says it is unknown ------- */

/** The rows an answer may cite, read again after the turn so a send the
 * answerer made during it counts. */
export async function storedSendsForCitation(): Promise<RecentOutboundRow[]> {
  return recentOutboundAcrossChats(botStoreFile(), { since: Math.floor(Date.now() / 1000) - 7 * 86400, limit: 64, maxChars: 0 });
}

// A hint, never a refusal: a sentence that states what happened to a sent
// file or media item. Plans ("I will send") and handoffs ("sent to the seat")
// name no deliverable in the past and are left alone.
const PAST_SEND = /\b(?:sent|delivered|posted|uploaded|forwarded|(?:did ?n[o']t|could ?n[o']t|cannot|can't|failed to|unable to) (?:send|deliver|post|upload))\b|надісл[аи]?(?:в|ла|ли|ано|ані|ний|на|не|ні)|відправ(?:ив|ила|или|лено|лені|лений|лена)|доставл(?:ено|ені|ений|ена)|достав(?:ив|ила|или)|не (?:вдалося|змі[гн]|змогли|змогла|можу|може|міг) (?:надіслати|відправити|доставити)|отправ(?:ил|или|ила|лено|лены)|не (?:удалось|смог|смогли) (?:отправить|доставить)/iu;
const DELIVERABLE = /\b(?:videos?|mp4|photos?|images?|pictures?|files?|documents?|pdfs?|attachments?|media)\b|відео|видео|фото|зображен|картин|файл|документ|вкладен|медіа|медиа/iu;
const SAYS_UNKNOWN = /\bunknown\b|not sure|(?:can ?not|can't|cannot|unable to) (?:confirm|verify|tell)|no (?:stored )?record|do(?:n't| not) know|невідом|не знаю|не можу (?:підтвердити|перевірити)|немає запису|неизвест|не могу (?:подтвердить|проверить)/iu;

export const UNKNOWN_SEND_NOTE = {
  en: "Delegatus has no stored send record this statement cites, so the outcome of that send is unknown.",
  uk: "Це твердження не посилається на жоден збережений запис відправки в Delegatus, тож результат цієї відправки невідомий.",
} as const;

/** Sentences that claim a past send's outcome without citing a stored row's
 * message id and without saying the outcome is unknown. */
export function uncitedSendClaims(text: string, stored: readonly { messageId: number | null }[]): string[] {
  const ids = new Set(stored.flatMap(row => row.messageId !== null && row.messageId > 0 ? [String(row.messageId)] : []));
  return text.split(/(?<=[.!?…])\s+|\n+/u).map(sentence => sentence.trim()).filter(sentence => sentence
    && PAST_SEND.test(sentence) && DELIVERABLE.test(sentence) && !SAYS_UNKNOWN.test(sentence)
    && ![...sentence.matchAll(/\d+/gu)].some(number => ids.has(number[0])));
}

/** Words the answer's uncited past-send claim as unknown: the answer keeps its
 * text and gains one line, truncating the text when the line would not fit. */
export function markUncitedSendClaims(text: string, stored: readonly { messageId: number | null }[], language: "uk" | "en", maxChars: number,
  truncate = true): { text: string; uncited: number } {
  const uncited = uncitedSendClaims(text, stored).length;
  if (!uncited) return { text, uncited };
  const note = UNKNOWN_SEND_NOTE[language];
  const room = maxChars - Array.from(note).length - 2;
  const points = Array.from(text.trimEnd());
  // Mention offsets cannot survive a cut; such an answer keeps its text.
  if (room < 1 || points.length > room && !truncate) return { text, uncited };
  const body = points.length > room ? `${points.slice(0, room - 1).join("")}…` : points.join("");
  return { text: `${body}\n\n${note}`, uncited };
}
