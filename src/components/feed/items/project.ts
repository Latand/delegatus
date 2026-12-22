import { describeMcpCall, isViewerMcpServer, mcpCallStandsAlone } from "@/lib/mcp/presentation";

import { splitRound } from "../contextTokens";
import { timestampMilliseconds } from "../duration";
import type { FeedEntry, ImageSource, Item, ToolEvent } from "../parse";
import { humanCommand, label, type CallFacts } from "./call";
import { claudeCall } from "./claude";
import type { AgentLink, CallItem, CallState, ConversationItem, MessageItem, NoticeEvent, PicturesItem } from "./types";

/* From the reader's rows to conversation items. Pure and linear: an unchanged
   row gives the same item object, so a long feed re-reads only its tail. */

export type ProjectOptions = {
  running: boolean;
  /** Delivery evidence: who really sent a message. Returns `item` unchanged
      when it knows nothing about it. */
  resolve?: (item: Item) => Item;
};

/** Most calls name no agent, carry no link and no picture. */
const NONE: never[] = [];
const CAUSE_MAX = 240;
const CAUSE_LINE = /\b(?:error|failed|failure|fatal|exception|denied|not found|cannot|refused|timed? ?out)\b|^\s*(?:✗|×|FAIL)|^E\s/i;
const NOT_A_CAUSE = /^(?:exit code \d+|process exited with code \d+)$/i;

/** The line of a failed result that says why. */
export function failureCause(output: string): string {
  const lines = output.slice(-12_000).replace(/<\/?tool_use_error>/g, "").split("\n").map((line) => line.trim())
    .filter((line) => line && !NOT_A_CAUSE.test(line));
  return label(lines.find((line) => CAUSE_LINE.test(line)) ?? lines.at(-1) ?? "", CAUSE_MAX);
}

const NO_LINKS = { agents: NONE, links: NONE, alone: false };

export function agentLinks(facts: CallFacts, viewer: CallItem["viewer"], nativeId: string | null): Pick<CallItem, "agents" | "links" | "alone"> {
  if (viewer) {
    const links = describeMcpCall(viewer.tool, viewer.args, viewer.result ?? undefined).links;
    const alone = mcpCallStandsAlone(viewer.tool);
    return {
      links, alone,
      agents: alone ? links.filter((link) => link.kind === "conversation").map((link): AgentLink => ({
        conversationId: link.id, nativeId: null, name: "", creates: link.creates === true,
      })) : NONE,
    };
  }
  if (facts.kind !== "agent") return NO_LINKS;
  return {
    agents: nativeId || facts.name ? [{ conversationId: null, nativeId, name: facts.name, creates: facts.act === "start" }] : NONE,
    links: NONE,
    alone: facts.act === "start" || facts.act === "message",
  };
}

export function viewerCall(facts: CallFacts, args: Record<string, unknown>, result: Record<string, unknown> | null): CallItem["viewer"] {
  return facts.kind === "mcp" && isViewerMcpServer(facts.server) ? { tool: facts.tool, args, result } : null;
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
  return facts.kind === "script" && steps.length ? { kind: "script", does: humanCommand(steps[0]!.summary), more: steps.length - 1 } : facts;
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
    pictures: !event.outputBlocks ? NONE : event.outputBlocks.flatMap((block): ImageSource[] => {
      if (block.type !== "image") return [];
      const { type: _type, ...source } = block;
      return [source as ImageSource];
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
      ...(item.dir === "out" ? { outgoing: true as const } : {}),
      ...(item.voiceRelay ? { from: "person" as const, name: "" } : {}),
    });
    case "image": {
      const { kind: _kind, own, ...source } = item;
      const pictures = [source as ImageSource];
      return own ? message({ pictures }) : { ...base, kind: "pictures", pictures };
    }
    case "inbox-image": return message({ files: [{ name: item.name, path: item.path }] });
    /* An engine that gave no readable text gives no thought. */
    case "think": return item.text.trim() ? { ...base, kind: "thought", text: item.text } : null;
    case "tool": return callItem(entry, item, key);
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
    case "review": case "voice": case "mandate": case "mem-citation": case "blob": return { ...base, kind: "card", card: item };
    case "record": return { ...base, kind: "unknown", recordType: item.recordType, summary: item.summary, body: item.body, count: 1 };
    case "raw": return { ...base, kind: "unknown", recordType: item.processingError?.recordType ?? "", summary: item.processingError?.message ?? label(item.text), body: item.text, count: 1 };
    case "svc": return { ...base, kind: "unknown", recordType: item.text, summary: "", body: "", count: 1 };
    /* The items session never folds calls into a group. */
    case "cmd-group": return { ...base, kind: "unknown", recordType: item.kind, summary: "", body: "", count: item.calls.length };
  }
}

type Known = { item: Item; key: string; turnMs: number | undefined; result: ConversationItem | null };
const known = new WeakMap<Item, Known>();

function readOnce(entry: FeedEntry, resolve: ProjectOptions["resolve"], key: string): ConversationItem | null {
  const before = known.get(entry.item);
  const item = resolve?.(entry.item) ?? entry.item;
  if (before && before.key === key && before.turnMs === entry.responseDurationMs
    && (before.item === item || (item !== entry.item && same(before.item, item)))) return before.result;
  const result = read(entry, item, key);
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
  const head = words.find((part) => part.text) ?? words[0]!;
  const before = merged.get(head);
  if (before && before.parts.length === parts.length && before.parts.every((part, index) => part === parts[index])) return before.item;
  const item = {
    ...head, key: parts[0]!.key, anchorKey: parts[0]!.anchorKey,
    at: head.at ?? parts.find((part) => part.at !== null)?.at ?? null,
    pictures: parts.flatMap((part) => part.pictures), files: words.flatMap((part) => part.files),
  };
  merged.set(head, { parts, item });
  return item;
}

const isScript = (item: ConversationItem): item is CallItem => item.kind === "call" && item.facts.kind === "script";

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
  const close = () => {
    if (script && children.length && (script.state !== "failed" || children.some((child) => child.state === "failed"))) {
      drop.add(script);
      if (script.context) {
        const shares = splitRound(script.context.tokens, children.map((child) => child.context?.tokens ?? 1));
        children.forEach((child, index) => replaced.set(child, change(child, {
          context: { tokens: shares[index]!, estimated: script!.context!.estimated || children.length > 1 },
        })));
      }
    }
    children = [];
  };
  for (const item of items) {
    if (isScript(item)) {
      close();
      script = item;
    } else if (script && item.kind === "call" && item.id.startsWith("exec-")) children.push(item);
  }
  close();
  return items.flatMap((item) => drop.has(item) ? [] : [replaced.get(item) ?? item]);
}

const endsTurn = (item: ConversationItem): boolean =>
  (item.kind === "answer" && item.turnMs !== null) || (item.kind === "notice" && (item.event === "interrupted" || item.event === "turn-failed"));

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
 * A call belongs where it began. An engine can record it only when it ends,
 * after words that came later; put back, it joins the block it was part of and
 * neither splits that block nor starts one after the words.
 */
export function placeByStart(items: readonly ConversationItem[]): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const item of items) {
    let at = out.length;
    if (item.kind === "call" && item.at !== null) {
      const floor = Math.max(0, out.length - LATE_MAX);
      for (; at > floor; at -= 1) {
        const before = out[at - 1]!;
        if (before.at === null || before.at <= item.at) break;
      }
    }
    if (at === out.length) out.push(item);
    else out.splice(at, 0, item);
  }
  return out;
}

export function projectItems(entries: readonly FeedEntry[], options: ProjectOptions): ConversationItem[] {
  const out: ConversationItem[] = [];
  const keys = new Map<string, number>();
  let messageLine: number | undefined;
  let messageParts: MessagePart[] = [];
  for (const entry of entries) {
    const own = identity(entry, entry.item);
    const seen = keys.get(own) ?? 0;
    keys.set(own, seen + 1);
    const item = readOnce(entry, options.resolve, seen ? `${own}:${seen}` : own);
    if (!item) continue;
    const last = out.at(-1);
    const joins = last?.kind === "message" && messageLine !== undefined && messageLine === entry.src;
    if (item.kind === "message") {
      if (joins && item.from === last.from && (!item.text || messageParts.every((part) => part.kind === "pictures" || !part.text))) {
        messageParts.push(item);
        out[out.length - 1] = mergeMessage(messageParts);
        continue;
      }
      messageLine = entry.src;
      messageParts = [item];
    } else if (item.kind === "pictures" && joins && entry.deliveryId) {
      /* A delivered message from another agent carries its pictures too. */
      messageParts.push(item);
      out[out.length - 1] = mergeMessage(messageParts);
      continue;
    } else messageLine = undefined;
    /* Codex can write one thought as an event and as an item. */
    if (item.kind === "thought" && last?.kind === "thought" && last.text === item.text) continue;
    if (item.kind === "unknown" && last?.kind === "unknown" && item.recordType && last.recordType === item.recordType) {
      out[out.length - 1] = { ...last, count: last.count + item.count };
      continue;
    }
    out.push(item);
  }
  return settle(placeByStart(unwrapScripts(out)), options.running);
}
