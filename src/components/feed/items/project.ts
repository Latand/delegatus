import type { RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";

import { splitRound } from "../contextTokens";
import { timestampMilliseconds } from "../duration";
import { messageInstant } from "../transcriptOrder";
import type { FeedEntry, ImageSource, Item, ToolEvent } from "../parse";
import { editFacts, humanCommand, label, type CallFacts } from "./call";
import { claudeCall } from "./claude";
import { agentLinks, NONE, shownFigure } from "./facts";
import { liveItem } from "./live";
import { ownPicture } from "./pictures";
import type { CallItem, CallState, ConversationItem, MessageItem, NoticeEvent, PicturesItem } from "./types";

/* From the reader's rows to conversation items. Pure and linear: an unchanged
   row gives the same item object, so a long feed re-reads only its tail. */

export type ProjectOptions = {
  running: boolean;
  /** Delivery evidence: who really sent a message. Returns `item` unchanged
      when it knows nothing about it. */
  resolve?: (item: Item) => Item;
};

const CAUSE_MAX = 240;
const CAUSE_LINE = /\b(?:error|failed|failure|fatal|exception|denied|not found|cannot|refused|timed? ?out)\b|^\s*(?:✗|×|FAIL)|^E\s/i;
const NOT_A_CAUSE = /^(?:exit code \d+|process exited with code \d+)$/i;

/** What `{"success":false,"message":"…"}` says: Claude's answer to a message nobody got. */
function refusal(output: string): string {
  if (!output.startsWith("{")) return "";
  try {
    const { success, message } = JSON.parse(output) as { success?: unknown; message?: unknown };
    return success === false && typeof message === "string" ? message : "";
  } catch { return ""; }
}

/** The line of a failed result that says why. */
export function failureCause(output: string): string {
  const refused = refusal(output);
  if (refused) return label(refused, CAUSE_MAX);
  const lines = output.slice(-12_000).replace(/<\/?tool_use_error>/g, "").split("\n").map((line) => line.trim())
    .filter((line) => line && !NOT_A_CAUSE.test(line));
  return label(lines.find((line) => CAUSE_LINE.test(line)) ?? lines.at(-1) ?? "", CAUSE_MAX);
}

const events = new WeakMap<CallItem, ToolEvent>();
/** The reader's record of a call: its command, diff and output. */
export const callEvent = (item: CallItem): ToolEvent | undefined => events.get(item);
const withEvent = (item: CallItem, event: ToolEvent | undefined): CallItem => {
  if (event) events.set(item, event);
  return item;
};

/** What a script says it will do, when none of it was recorded. */
function scriptFacts(event: ToolEvent, facts: CallFacts): CallFacts {
  const steps = (event.orchestration?.calls ?? []).filter((call) => !["text", "image", "store", "notify"].includes(call.tool));
  const [first] = steps;
  if (facts.kind !== "script") return facts;
  if (!first) return event.body?.type === "diff" ? { ...facts, edits: editFacts(event.body) } : facts;
  return { kind: "script", does: humanCommand(first.summary), more: steps.length - 1, ...(steps.length === 1 && first.family === "shell" ? { shell: true as const } : {}) };
}

function callItem(entry: FeedEntry, event: ToolEvent, key: string): CallItem {
  const facts = scriptFacts(event, event.facts ?? claudeCall(event.tool, {}));
  const viewer = event.mcp ? { tool: event.mcp.toolName, args: event.mcp.args, result: event.mcp.result } : null;
  const state: CallState = event.status === "run" ? "running" : event.status === "ok" ? "done" : event.cancelled ? "cancelled" : "failed";
  return withEvent({
    kind: "call", key, anchorKey: entry.anchorKey, at: timestampMilliseconds(event.ts), id: event.id, facts, state,
    durationMs: state === "running" ? null : event.durationMs ?? null,
    context: event.contextTokens ? { tokens: event.contextTokens.n, estimated: event.contextTokens.basis !== "measured" } : null,
    cause: state === "failed" ? failureCause([event.outputPreview, event.stderr].filter(Boolean).join("\n")) : "",
    ...agentLinks(facts, viewer, event.agentId ?? null),
    pictures: !event.outputBlocks ? NONE : event.outputBlocks.filter((block) => block.type === "image").map((block, at): ImageSource => {
      const { type: _type, ...source } = block;
      return ownPicture(source as ImageSource, event, at);
    }),
    viewer, line: event.srcCall,
  }, event);
}

function identity(entry: FeedEntry, item: Item): string {
  if (item.kind === "tool" && !item.id.startsWith("plain-")) return `c:${item.id}`;
  if ((item.kind === "prose" || item.kind === "think") && item.sourceId) return `${item.kind === "prose" ? "a" : "t"}:${item.sourceId}`;
  return entry.key;
}

function read(entry: FeedEntry, item: Item, key: string): ConversationItem | null {
  const base = { key, anchorKey: entry.anchorKey, at: timestampMilliseconds("ts" in item ? item.ts : null) };
  const message = (rest: Partial<MessageItem>): MessageItem =>
    ({ ...base, kind: "message", from: "person", name: "", conversationId: null, text: "", pictures: NONE, files: NONE, entry, ...rest });
  const notice = (event: NoticeEvent, text: string, heading = ""): ConversationItem =>
    ({ ...base, kind: "notice", event, text, label: heading, failure: null, count: 1, entry });
  switch (item.kind) {
    case "prose": return { ...base, kind: "answer", text: item.text, turnMs: entry.responseDurationMs ?? null, streaming: false };
    case "user": return message({ text: item.text });
    case "tmsg": return message({
      from: "agent", name: item.peer, text: item.text, conversationId: item.senderConversationId ?? null,
      ...(item.voiceRelay ? { from: "person" as const, name: "" } : {}),
    });
    case "image": {
      const { kind: _kind, own, ...source } = item;
      const pictures = [ownPicture(source as ImageSource, item)];
      return own ? message({ sentAt: messageInstant(entry), pictures }) : { ...base, kind: "pictures", pictures };
    }
    case "inbox-image": return message({ sentAt: messageInstant(entry), files: [ownPicture({ name: item.name, path: item.path }, item)] });
    /* An engine that gave no readable text gives no thought. */
    case "think": return item.text.trim() ? { ...base, kind: "thought", text: item.text } : null;
    case "tool": return shownFigure(callItem(entry, item, key));
    case "note":
      if (item.event === "plan") return { ...base, kind: "answer", text: item.text, turnMs: null, streaming: false };
      return notice(item.event ?? "note", item.event === "interrupted" ? "" : item.text);
    case "tnote": return notice("note", item.text);
    case "compact": return notice("compacted", item.summary ?? "");
    case "sysmsg": return notice("system", item.text, item.label);
    case "turn-error": return {
      ...base, kind: "notice", event: "turn-failed", text: item.text ?? "", label: "", count: 1, entry,
      failure: { reason: item.reason, code: item.code, withheld: item.withheld },
    };
    case "review": case "voice": case "mandate": case "mem-citation": case "blob": return { ...base, kind: "card", card: item, turnMs: entry.responseDurationMs ?? null };
    case "record": return { ...base, kind: "unknown", recordType: item.recordType, summary: item.summary, body: item.body, count: 1 };
    case "raw": return { ...base, kind: "unknown", recordType: item.processingError?.recordType ?? "", summary: item.processingError?.message ?? label(item.text), body: item.text, count: 1 };
    case "svc": return { ...base, kind: "unknown", recordType: item.text, summary: "", body: "", count: 1 };
  }
}

const records = new WeakMap<ConversationItem, Item>();
/** The feed's own record of an item, which owns the pictures in its text. */
export const recordOf = (item: ConversationItem): Item | null =>
  records.get(item) ?? ("entry" in item ? item.entry?.item : null) ?? null;

type Known = { item: Item; key: string; turnMs: number | undefined; result: ConversationItem | null };
const known = new WeakMap<Item, Known>();

function readOnce(entry: FeedEntry, resolve: ProjectOptions["resolve"], key: string): ConversationItem | null {
  const before = known.get(entry.item);
  const item = resolve?.(entry.item) ?? entry.item;
  if (before && before.key === key && before.turnMs === entry.responseDurationMs
    && (before.item === item || (item !== entry.item && same(before.item, item)))) return before.result;
  const result = read(entry, item, key);
  if (result) records.set(result, entry.item);
  known.set(entry.item, { item, key, turnMs: entry.responseDurationMs, result });
  return result;
}

/** Evidence may build an equal row anew on every read. */
function same(a: Item, b: Item): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

type Change = { state?: CallState; context?: CallItem["context"] };
const changed = new WeakMap<CallItem, { mark: string; item: CallItem }>();

function change(item: CallItem, by: Change): CallItem {
  const mark = `${by.state ?? ""}|${by.context?.tokens ?? ""}|${by.context?.estimated ?? ""}`;
  const before = changed.get(item);
  if (before?.mark === mark) return before.item;
  const next = withEvent({ ...item, ...by }, events.get(item));
  changed.set(item, { mark, item: next });
  return next;
}

/** Pictures and words of one message arrive as rows of one record. */
type MessagePart = MessageItem | PicturesItem;
const merged = new WeakMap<MessageItem, { parts: MessagePart[]; item: MessageItem }>();
function mergeMessage(parts: MessagePart[]): MessageItem {
  const words = parts.filter((part) => part.kind === "message");
  /* The row that was on the page first keeps its place on it. */
  const head = words.find((part) => part.sent) ?? words.find((part) => part.text) ?? words[0]!;
  const before = merged.get(head);
  if (before && before.parts.length === parts.length && before.parts.every((part, index) => part === parts[index])) return before.item;
  const sentAt = head.sentAt ?? (head.at === null ? words.find((part) => part.sentAt != null)?.sentAt : undefined);
  const item = {
    ...head, ...(sentAt != null ? { sentAt } : {}), key: head.sent ? head.key : parts[0]!.key, anchorKey: head.sent ? head.anchorKey : parts[0]!.anchorKey,
    text: head.text || words.find((part) => part.text)?.text || "",
    at: head.at ?? parts.find((part) => part.at !== null)?.at ?? null,
    pictures: parts.flatMap((part) => part.pictures), files: words.flatMap((part) => part.files),
  };
  /* A copy: the caller goes on adding to its own list. */
  merged.set(head, { parts: [...parts], item });
  return item;
}

const isScript = (item: ConversationItem): boolean => item.kind === "call" && item.facts.kind === "script";

/**
 * A Codex script records each operation it ran as a call of its own. Once one
 * is recorded, the script's own row would repeat it, so the script gives its
 * place, and the context it cost, to those calls. A script that failed on its
 * own account stays: none of its calls says why.
 */
function unwrapScripts(items: ConversationItem[]): ConversationItem[] {
  if (!items.some(isScript)) return items;
  const drop = new Set<ConversationItem>();
  const replaced = new Map<ConversationItem, CallItem>();
  let script: CallItem | null = null;
  let children: CallItem[] = [];
  /* A figure the script showed stands for it as a call does, and costs nothing of its own. */
  let figures = 0;
  const close = () => {
    if (script && (children.length || figures) && (script.state !== "failed" || children.some((child) => child.state === "failed"))) {
      drop.add(script);
      if (script.context && children.length) {
        const shares = splitRound(script.context.tokens, children.map((child) => child.context?.tokens ?? 1));
        children.forEach((child, index) => replaced.set(child, change(child, {
          context: { tokens: shares[index]!, estimated: script!.context!.estimated || children.length > 1 },
        })));
      }
    }
    children = [];
    figures = 0;
  };
  for (const item of items) {
    if (isScript(item)) {
      close();
      script = item as CallItem;
    } else if (script && item.kind === "call" && item.id.startsWith("exec-")) children.push(item);
    else if (script && item.kind === "visual" && item.id.startsWith("exec-")) figures += 1;
  }
  close();
  return items.flatMap((item) => drop.has(item) ? [] : [replaced.get(item) ?? item]);
}

const endsTurn = (item: ConversationItem): boolean =>
  ((item.kind === "answer" || item.kind === "card") && item.turnMs !== null) || (item.kind === "notice" && (item.event === "interrupted" || item.event === "turn-failed"));

/** A call with no result is running only while its own turn is. */
function settle(items: ConversationItem[], running: boolean): ConversationItem[] {
  let open: CallState = running ? "running" : "unknown";
  let out = items;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (endsTurn(item)) open = item.kind === "notice" && item.event === "interrupted" ? "cancelled" : "unknown";
    else if (item.kind === "call" && item.state === "running" && open !== "running") {
      if (out === items) out = [...items];
      out[i] = change(item, { state: open });
    }
  }
  return out;
}

/** How far back a late call looks for its place. */
const LATE_MAX = 200;

/**
 * A call, and the figure one shows, belongs where it began. An engine can record it only when it ends,
 * after words that came later; put back, it joins the block it was part of and
 * neither splits that block nor starts one after the words. A message timed by
 * the browser holds its place: its clock is not the one that timed the call.
 */
export function placeByStart(items: readonly ConversationItem[]): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const item of items) {
    let at = out.length;
    if ((item.kind === "call" || item.kind === "visual") && item.at !== null) {
      const floor = Math.max(0, out.length - LATE_MAX);
      for (; at > floor; at -= 1) {
        const before = out[at - 1]!;
        if (before.at === null || before.at <= item.at || (before.kind === "message" && before.browserTime)) break;
      }
    }
    if (at === out.length) out.push(item);
    else out.splice(at, 0, item);
  }
  return out;
}

/** One row to read: a transcript entry, a row of the running turn, or a row the
    surface already holds as an item. `key` pins the identity of a row that was
    on the page under it before its record arrived. */
export type Source = {
  entry?: FeedEntry;
  live?: RuntimeLiveTurnItem;
  item?: ConversationItem;
  key?: string;
  /** The transcript line behind `item`, when it has one. */
  src?: number;
};

const pinned = new WeakMap<RuntimeLiveTurnItem, ConversationItem>();
/** A live row under the key it is drawn with. */
function liveRow(live: RuntimeLiveTurnItem, index: number, key: string | undefined): ConversationItem | null {
  const item = liveItem(live, index);
  if (!item || !key || key === item.key) return item;
  const before = pinned.get(live);
  if (before?.key === key) return before;
  const next = { ...item, key, anchorKey: key };
  pinned.set(live, next);
  return next;
}

export type Projected<Row extends Source = Source> = {
  items: ConversationItem[];
  /** The row each item came from; the first one, when several became one. */
  sources: ReadonlyMap<string, Row>;
};

export function projectRows<Row extends Source>(rows: readonly Row[], options: ProjectOptions): Projected<Row> {
  const out: ConversationItem[] = [];
  const sources = new Map<string, Row>();
  const keys = new Map<string, number>();
  const live = new Set(rows.flatMap((row, index) => row.live ? [liveItem(row.live, index)?.key] : []));
  /* A live row and the record that replaces it have one key: the record wins. */
  const recorded = new Set(live.size ? rows.flatMap((row) => row.entry ? [identity(row.entry, row.entry.item)] : []) : []);
  let messageLine: number | undefined;
  let messageParts: MessagePart[] = [];
  for (const [index, row] of rows.entries()) {
    const { entry } = row;
    let item: ConversationItem | null;
    if (entry) {
      const own = identity(entry, entry.item);
      const seen = keys.get(own) ?? 0;
      keys.set(own, seen + 1);
      item = readOnce(entry, options.resolve, row.key ?? (seen ? `${own}:${seen}` : own));
    } else if (row.live) {
      item = liveRow(row.live, index, row.key);
      if (item && !row.key && recorded.has(item.key)) item = null;
    } else item = row.item ?? null;
    if (!item) continue;
    if (entry?.unanswered && item.kind === "call" && item.state === "running") item = change(item, { state: "unknown" });
    const line = entry ? entry.src : row.src;
    const last = out.at(-1);
    const joins = last?.kind === "message" && messageLine !== undefined && messageLine === line;
    if (item.kind === "message") {
      if (joins && item.from === last.from && (!item.text || messageParts.every((part) => part.kind === "pictures" || !part.text))) {
        messageParts.push(item);
        out[out.length - 1] = mergeMessage(messageParts);
        if (item.sent) sources.set(item.key, row);
        continue;
      }
      messageLine = line;
      messageParts = [item];
    } else if (item.kind === "pictures" && joins && entry?.deliveryId) {
      /* A delivered message from another agent carries its pictures too. */
      messageParts.push(item);
      out[out.length - 1] = mergeMessage(messageParts);
      continue;
    } else messageLine = undefined;
    /* Codex can write one thought as an event and as an item. */
    if (item.kind === "thought" && last?.kind === "thought" && last.text === item.text) continue;
    /* Only a record that says the same is counted; one that says something else has its own row. */
    if (item.kind === "unknown" && last?.kind === "unknown" && item.recordType && last.recordType === item.recordType
      && last.summary === item.summary && last.body === item.body) {
      out[out.length - 1] = { ...last, count: last.count + item.count };
      continue;
    }
    sources.set(item.key, row);
    out.push(item);
  }
  /* A running Codex script gives way to its operations as they arrive too. */
  const operations = [...live].some((key) => key?.startsWith("c:exec-"));
  const kept = operations ? out.filter((item) => !(isScript(item) && (item as CallItem).state === "running")) : out;
  return { items: settle(placeByStart(unwrapScripts(kept)), options.running), sources };
}

export const projectItems = (entries: readonly FeedEntry[], options: ProjectOptions): ConversationItem[] =>
  projectRows(entries.map((entry) => ({ entry })), options).items;
