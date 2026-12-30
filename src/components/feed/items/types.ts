import type { McpCallLink } from "@/lib/mcp/presentation";
import type { VisualCall } from "@/lib/visual/tool";

import type { FeedEntry, ImageSource, Item, NoteEvent, TurnErrorReason } from "../parse";
import type { CallFacts } from "./call";

/* The items of a conversation, the same for every engine
   (docs/design/conversation-rewrite/README.md). They hold what a feed draws;
   words come from `titles.ts` in the reader's language, and a call's input and
   output from `detail.ts` when it is opened. */

type Base = {
  /** Stable while the item exists: live, recorded, and after older pages load. */
  key: string;
  /** Position identity for restoring a reading place across parser resets. */
  anchorKey: string | null;
  /** When it began, in epoch milliseconds; null when the record has no time. */
  at: number | null;
};

export type CallState = "running" | "done" | "failed" | "cancelled" | "unknown";

/** An agent a call started, wrote to or heard from. */
export type AgentLink = {
  /** The conversation to open, once the call has named it. */
  conversationId: string | null;
  /** The engine's own id of an agent it runs itself. */
  nativeId: string | null;
  name: string;
  /** The call creates the conversation, so it may not be listed yet. */
  creates: boolean;
};

export type MessageItem = Base & {
  kind: "message";
  from: "person" | "agent";
  /** The other agent, by role or name; empty for the person. */
  name: string;
  conversationId: string | null;
  text: string;
  pictures: readonly ImageSource[];
  /** Pictures attached as files: name and path. */
  files: readonly { name: string; path: string }[];
  /** The reader's row; null while only this browser knows the message. */
  entry: FeedEntry | null;
  /** The surface's own record of a message it sent, with its delivery. */
  sent?: object;
  /** The agent has not taken the message yet: it stands after the work it
      waits for, and does not count as coming after it. */
  waiting?: true;
  /** `at` is this browser's clock: no record of the message is here yet. */
  browserTime?: true;
  /** What the clock on the row says, when `at` does not know it: `at` also
      orders the row among the calls, and this never does. */
  sentAt?: number | null;
};

export type AnswerItem = Base & {
  kind: "answer";
  text: string;
  /** The whole turn, on the answer that closed it. */
  turnMs: number | null;
  /** Text is still arriving. */
  streaming: boolean;
  /** Characters the live turn dropped before this text. */
  omitted?: number;
  /** A live row whose stream named no text part: it may hold the text of
      several, so it draws no figure until its record replaces it. */
  plain?: true;
};

/** A figure an agent showed with a tool call. It is content, as an answer is:
    no block of calls takes it in and none counts it. */
export type VisualItem = Base & {
  kind: "visual";
  /** The engine's id of the call. */
  id: string;
  visual: VisualCall;
};

export type ThoughtItem = Base & { kind: "thought"; text: string };

export type CallItem = Base & {
  kind: "call";
  id: string;
  facts: CallFacts;
  state: CallState;
  durationMs: number | null;
  /** What the result added to the context. `estimated` draws the `~`. */
  context: { tokens: number; estimated: boolean } | null;
  /** Why a failed call failed, in one line of its own output. */
  cause: string;
  agents: readonly AgentLink[];
  /** Tasks, pipelines and conversations a Delegatus call names. */
  links: readonly McpCallLink[];
  /** Pictures the result carried. */
  pictures: readonly ImageSource[];
  /** A Delegatus call's own arguments and answer, for its title. */
  viewer: { tool: string; args: Record<string, unknown>; result: Record<string, unknown> | null } | null;
  /** Starts or messages an agent, or asks for a decision: a row of its own
      that no block takes in. */
  alone: boolean;
  /** The transcript line with the full input; null while only live. */
  line: number | null;
};

export type NoticeEvent = Exclude<NoteEvent, "plan"> | "compacted" | "turn-failed" | "system" | "note" | "earlier";

export type NoticeItem = Base & {
  kind: "notice";
  event: NoticeEvent;
  /** The engine's own detail; a compaction's summary, a system text. */
  text: string;
  label: string;
  failure: { reason: TurnErrorReason; code: string | null; withheld: boolean } | null;
  /** How many steps an `earlier` notice stands for. */
  count: number;
  entry: FeedEntry | null;
};

/** Pictures an agent produced outside a call. */
export type PicturesItem = Base & { kind: "pictures"; pictures: readonly ImageSource[] };

/** Structured content with a card of its own: a review, a voice turn, a
    mandate, quoted memory, a long paste. */
export type CardItem = Base & {
  kind: "card";
  card: Extract<Item, { kind: "review" | "voice" | "mandate" | "mem-citation" | "blob" }>;
  /** The whole turn, on a card that closed it: an answer can end in one. */
  turnMs: number | null;
};

/** A record no adapter knows. It is shown as it is and never dropped. */
export type UnknownItem = Base & {
  kind: "unknown";
  recordType: string;
  summary: string;
  body: string;
  /** Neighbouring records that say the same are one item. */
  count: number;
};

/** Something the surface draws itself in its place: a launch's state, a
    parallel self's block. */
export type PlaceItem = Base & { kind: "place"; place: object };

export type ConversationItem =
  | MessageItem | AnswerItem | VisualItem | ThoughtItem | CallItem | NoticeItem | PicturesItem | CardItem | UnknownItem | PlaceItem;
