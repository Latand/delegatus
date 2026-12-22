import { CodexHistory, HistoryIds, type CodexHistoryStats } from "./codexHistory";
import { redactTranscriptText, SENSITIVE_RECORD_KEY, SENSITIVE_RECORD_TEXT } from "./toolRedaction";
import {
  debugRaw,
  parseReview,
  redactSecrets,
  splitTargetLine,
  VERDICT_LINE_RE,
  type ReviewCardItem,
} from "@/lib/review";
import { claudeQueuedPromptUser, isClaudeProtocolUser, isClaudeSdkDeliveredUser } from "@/lib/claudeProtocolUser";
import { getLocale, translate } from "@/lib/i18n";
import { inboxImageExt, MAX_INBOX_IMAGE_BYTES, rasterImagePath } from "@/lib/imagePolicy";
import { messageTextDigest } from "@/lib/runtime/messageTextDigest";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import type { MandateDelivery, MessageOrigin } from "@/lib/runtime/messageOrigin";
import type { SelectedContextRef } from "@/lib/selection/selectedContext";
import { isViewerMcpServer, mcpCallStandsAlone } from "@/lib/mcp/presentation";
import type { FileEntry } from "@/lib/types";
import { classifyTurnRecord } from "@/lib/turnRecords";
import { parseScheduleWakeup, refineWakeupFromResult, type WakeupInfo } from "@/lib/wakeup";

import type { GlyphName } from "../icons";
import { hhmm } from "../utils";
import { decodeTerminalText } from "./ansi";
import { elapsedDurationMs, timestampMilliseconds } from "./duration";
import { diffFromApplyPatch, diffFromCodexFileChange, normalizeEdit, type DiffModel, type FileDiff } from "./diff";
import { feedCopy, taskText } from "./toolMeaning";
import { createContextLedger, sumContextTokens, type ContextTokens } from "./contextTokens";
import type { CallFacts } from "./items/call";
import { claudeCall, isClaudeBookkeeping } from "./items/claude";
import { codexCall, isCodexBookkeeping } from "./items/codex";
import { familyOf, isToolSchemaLoader, summarizeTool, type ArgChip, type FeedEngine, type ToolFamily } from "./tools";

/* Feed labels resolve against the active locale at build/render time; a locale
   flip rebuilds the feed (see LogFeed's memo), so cached items re-localize. */
export const tr = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(getLocale(), key, params);

export type ToolStatus = "run" | "ok" | "err";

/** Structured body attached to an expanded tool event (issue #9 §1). Only the
    diff body is built today; the code/text variants are added when a consumer
    (e.g. a highlighted Read body) actually needs them. */
export type ToolBody = { type: "diff"; files: FileDiff[]; filesTruncated: boolean };

/** One ordered block of a tool result (#1498). A result is text until an
    engine hands the agent a picture — a Read of a raster, a capture script's
    frame — and a picture cannot survive the flattened string. A `text` block
    is decoded, redacted and capped like the preview; an `image` block is the
    raster the agent saw, bounded by the inbox image policy, with the file's
    dimensions when the engine reported them. */
export type ToolOutputBlock =
  | { type: "text"; text: string }
  | ({ type: "image" } & ImageSource);

/** Where a picture's bytes are (#2075): inline in the transcript line the
    client already has, or a file on disk the card loads through the artifact
    route. When a transcript carries both, the inline copy wins — it is what the
    agent saw, and the file may have changed or gone since. Dimensions and size
    are optional on either. */
export type ImageSource = { w?: number; h?: number; bytes?: number } & (
  | { media: string; data: string; path?: undefined }
  | { path: string; media?: undefined; data?: undefined }
);

/** One inner operation of a `functions.exec` orchestration record. Per-call
    status and output are not in the transcript — the combined output attaches
    to the outer event — so a nested call carries only what was parsed: its
    target and summary. */
export type NestedCall = {
  id: string;
  tool: string;
  family: ToolFamily;
  icon: GlyphName;
  summary: string;
  children?: NestedCall[];
};

/** Parsed orchestration detail, including statically known nested exec inputs. */
export type Orchestration = { source: string; sourceTruncated: boolean; calls: NestedCall[] };

/** A `ScheduleWakeup` call, resolved for the dedicated countdown card.
    `superseded` is set once a later successful wakeup replaces this one — only
    the newest still-valid wakeup is "active" (issue #161 §2). `failed` is set
    when the scheduling call errored: a rejected schedule never counts down and
    never supersedes the previous valid one (issue #161 review). */
export type WakeupEventInfo = WakeupInfo & { superseded: boolean; failed: boolean };

export type ViewerMcpCall = {
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  result: Record<string, unknown> | null;
};

/**
 * One normalized, bounded, source-agnostic tool event shared by Claude, Codex,
 * and future engines. Every string field is redacted and capped inside the
 * `newToolEvent`/`attachResult` funnel, so no renderer, copy, or speech
 * consumer can reach an unbounded or unredacted value.
 */
export type ToolEvent = {
  kind: "tool";
  id: string;
  ts: unknown;
  /** Absolute line index of the tool_use/function_call record (provenance). */
  srcCall: number;
  /** Absolute line index of the result record, once attached. */
  srcResult?: number;
  family: ToolFamily;
  tool: string;
  icon: GlyphName;
  summary: string;
  chips: ArgChip[];
  body?: ToolBody;
  /** Highlight hint for an output rendered as code (Read/Write bodies). */
  lang?: string | null;
  /** Full redacted command text for the shell `$` line in the expanded view. */
  command?: string;
  status: ToolStatus;
  statusLabel: string;
  outputPreview: string;
  outputTruncated: boolean;
  /** The result's ordered text and image blocks (#1498). Present only when the
      result carried at least one picture; a text-only result keeps
      `outputPreview` alone and the card's plain text path. The flattened
      preview keeps a text placeholder where each picture sits, so copy,
      speech and the phone's failure detail still read in order. */
  outputBlocks?: ToolOutputBlock[];
  /** Literal paths a Codex code-mode `exec` passed to `tools.view_image`
      (#2075). The live overlay's `view_image` rows for this call carry an
      identity of their own, so the settled exec claims them by these paths. */
  viewedPaths?: string[];
  /** Working directory recovered from the call args or a `cd … &&` prefix. */
  cwd?: string;
  /** Numeric exit code recovered from a `exited with code N` result line. */
  exitCode?: number;
  /** Elapsed duration in ms. Transcript timestamps take precedence; legacy
      Codex wrappers can supply a `Wall time` fallback. */
  durationMs?: number;
  /** Result timestamp, once the tool result attaches (end of the run). */
  endTs?: unknown;
  /** Tokens this call's result added to the conversation's context
      (docs/design/tool-call-tokens.md). Absent while the call runs and
      whenever the transcript gives no basis; never zero. */
  contextTokens?: ContextTokens;
  /** stderr split from the combined result, rendered in its own disclosure. */
  stderr?: string;
  stderrTruncated?: boolean;
  /** Redacted, bounded interactive-shell session/cell display label. An exec
      reports it in its result preamble, and a wait/write_stdin follow-up names
      it in its args. Grouping uses a separate parser-private ownership token so
      display redaction or truncation cannot cross-attach sessions (#502). */
  session?: string;
  /** A bare interactive poll: a `wait`, or a `write_stdin` that sent no
      keystrokes. Empty consecutive polls collapse into one compact counted row
      and keep a long-running command's tail concise (#497). A `write_stdin`
      carrying real characters remains a readable keystroke. */
  poll?: boolean;
  open: boolean;
  orchestration?: Orchestration;
  /** Present on a `ScheduleWakeup` call: drives the dedicated wakeup card. */
  wakeup?: WakeupEventInfo;
  /** Structured Viewer MCP attribution recovered from engine-owned metadata. */
  mcp?: ViewerMcpCall;
  /* The fields below exist only in a session read for conversation items
     (`FeedSessionConfig.items`, docs/design/conversation-rewrite/README.md). */
  /** What the call does, in the words both engines share. */
  facts?: CallFacts;
  /** The call was refused or stopped before it did its work. */
  cancelled?: true;
  /** The engine's own id of the agent this call started or heard from. */
  agentId?: string;
};

/* Session ownership stays outside the serializable ToolEvent surface. The
   parser assigns an opaque per-feed token while the UI receives only the
   redacted display label carried by `event.session`. */
type SessionOwner = object;
const sessionOwnership = new WeakMap<ToolEvent, SessionOwner>();

/** Compare the private ownership tokens produced by the parser. Synthetic and
    legacy events without tokens retain display-label matching for fixtures and
    older callers. A token on either side requires an exact private match. */
export function hasSameSessionOwner(left: ToolEvent, right: ToolEvent): boolean {
  const leftOwner = sessionOwnership.get(left);
  const rightOwner = sessionOwnership.get(right);
  if (leftOwner !== undefined || rightOwner !== undefined) {
    return leftOwner !== undefined && leftOwner === rightOwner;
  }
  return left.session !== undefined && left.session === right.session;
}

function retainSessionOwner(event: ToolEvent, owner: SessionOwner | undefined): ToolEvent {
  if (owner !== undefined) sessionOwnership.set(event, owner);
  return event;
}

/** A turn the voice call delegated into the thread (#664). Codex records these
    as user rows carrying a `<realtime_delegation>` envelope: `input` is the
    utterance being handed over, `delta` the rolling interleaved transcript
    around it. Rendering the envelope raw put XML in the operator's feed. */
export type VoiceTurnItem = {
  kind: "voice";
  ts: unknown;
  input: string;
  delta: string;
};

/** Lenient by construction: a delegation envelope can arrive truncated when the
    transcript tail is long, so the closing tag is never required. */
export function parseRealtimeDelegation(text: string): { input: string; delta: string } | null {
  if (!/^\s*<realtime_delegation>/.test(text)) return null;
  const input = text.match(/<input>([\s\S]*?)<\/input>/)?.[1]?.trim() ?? "";
  const delta = text.match(/<transcript_delta>([\s\S]*?)(?:<\/transcript_delta>|$)/)?.[1]?.trim() ?? "";
  return input || delta ? { input, delta } : null;
}

export type CitationEntry = {
  target: string;
  line?: string;
  note?: string;
  raw: string;
};
export type MemCitationItem = {
  kind: "mem-citation";
  /** Canonical assistant response that projected this citation card. */
  sourceId?: string;
  entries: CitationEntry[];
  rolloutIds: string[];
  raw: string;
  truncated: boolean;
};
export type TranscriptRecordItem = {
  kind: "record";
  ts: unknown;
  recordType: string;
  summary: string;
  body: string;
  truncated: boolean;
};
export type Tmsg = {
  kind: "tmsg";
  ts: unknown;
  dir: "in" | "out";
  peer: string;
  summary: string;
  text: string;
  /** Outgoing only: delivery state recovered from the tool result. */
  delivery?: "ok" | "err";
  msgId?: string;
  /** #1117: an MCP/structured inter-agent relay rather than a teammate
      envelope — the card adds an explicit "internal" tag and `peer` names the
      sender ROLE the delivery evidence attributed, not a teammate id. */
  internal?: boolean;
  senderProject?: string;
  senderConversationId?: string;
  /** #2519: the operator's own instruction, relayed by the voice companion
      after an explicit confirmation. Its own tint, and no agent author. */
  voiceRelay?: boolean;
};
export type CmdGroupItem = {
  kind: "cmd-group";
  ids: string[];
  calls: ToolEvent[];
  t0: unknown;
  t1: unknown;
  byTool: Record<string, number>;
  okCount: number;
  errCount: number;
  hasErr: boolean;
  /** Sum of the settled calls' context tokens (docs/design/tool-call-tokens.md). */
  contextTokens?: ContextTokens;
  /** True while this is the live trailing run: one expanded aggregate that
      shows every command and its output immediately. Flips to false when the
      run settles (a new turn appends after it, or the session stops being
      live), which the card reads to auto-collapse exactly once (issue #475). */
  active: boolean;
};
/** Render-time only (#1166): the parser never emits this. `resolveDeliveredItem`
    mints it for a row the delivery evidence names as an orchestrator seat's own
    mandate, so 8 KB of seat scaffold stops posing as something the operator
    typed. `mandate` is which mandate the evidence proved it to be — and it may
    prove nothing beyond the row being one. Nothing about the transcript
    changes: this kind exists only between the resolver and the card. */
export type MandateItem = { kind: "mandate"; ts: unknown; text: string; mandate: MandateDelivery };
export interface ReasoningMember {
  sourceId: string;
  anchorKey: string;
  text: string;
  availability: "available" | "unavailable";
}

/** What ended the turn, as far as the record says: an expired or rejected
    sign-in the operator can act on, or any other provider failure. */
export type TurnErrorReason = "auth" | "other";

/** A note's meaning where one exists; its text is the engine's own detail. */
export type NoteEvent = "interrupted" | "retry" | "plan" | "review-started" | "review-ended";

export type Item = (
  | { kind: "prose"; ts: unknown; text: string; engine: FeedEngine; sourceId?: string }
  | { kind: "user"; ts: unknown; text: string; selectedContext?: SelectedContextRef }
  | MandateItem
  | VoiceTurnItem
  | { kind: "svc"; text: string }
  /* `event` and `ts` are set only for conversation items: what happened, so the
     feed can say it in the reader's language. */
  | { kind: "note"; text: string; event?: NoteEvent; ts?: unknown }
  /* The turn ended on a provider failure instead of an answer (#1846
     recurrence). Codex closes both with the same `task_complete` record, and
     the completion note dropped its `error`, so a first turn that never ran
     read as "Task completed" with nothing under it.
     Nothing here is the provider's own text. `reason` chooses which
     Viewer-authored explanation the row shows, `code` is null unless the
     record's error code is one the Viewer recognizes by name, and `withheld`
     records that the failure carried a message the row did not print. */
  | { kind: "turn-error"; ts: unknown; reason: TurnErrorReason; code: string | null; withheld: boolean; text?: string }
  | ToolEvent
  | CmdGroupItem
  | ReviewCardItem
  | MemCitationItem
  | TranscriptRecordItem
  | Tmsg
  | { kind: "tnote"; text: string }
  | { kind: "think"; text: string; ts?: unknown; sourceId?: string; availability?: "available" | "unavailable"; members?: ReasoningMember[] }
  /* `own`: a picture in the operator's own message rather than one an agent
     produced or looked at, drawn on the operator's side of the conversation. */
  | ({ kind: "image"; own?: true } & ImageSource)
  | { kind: "inbox-image"; name: string; path: string }
  | { kind: "blob"; bytes: number; text: string; sourceId?: string }
  /* `deliveredMessage` (#1117): set on a Claude user row that is a REAL message
     delivered through the structured/SDK path — its engine uuid joins the
     delivery ledger, so the renderer can resolve it into the operator's bubble
     or an internal relay card. Without evidence it renders as this system row. */
  | { kind: "sysmsg"; label: string; text: string; deliveredMessage?: { engineMessageId: string | null; ts: unknown; partIndex?: number } }
  | { kind: "compact"; ts: unknown; trigger?: string; preTokens?: number; summary?: string }
  | { kind: "raw"; text: string; err: boolean; processingError?: { recordType: string; message: string } }
) & { structuredUserRef?: string };

/* The wire text can begin with marker-shaped literal content. Keep it outside
   the public Item shape so legacy parsed rows retain their exact contracts. */
const rawUserTexts = new WeakMap<Item, string>();
// Correlation uses original complete segments; public cards keep redaction and caps.
const assistantEchoTexts = new WeakMap<Item, string>();
export function assistantEchoText(item: Item): string | null {
  if (item.kind === "prose") return item.text;
  if (item.kind === "blob") return assistantEchoTexts.get(item) ?? item.text;
  if (item.kind === "review" || item.kind === "mem-citation") return assistantEchoTexts.get(item) ?? item.raw;
  return null;
}

const nativeUserRefs = new WeakMap<Item, string>();
/** Exact journal record identity survives Codex echo reconciliation. */
export function nativeUserRefFor(item: Item): string | undefined { return nativeUserRefs.get(item); }
export function rawUserTextFor(item: Item): string | undefined {
  return rawUserTexts.get(item);
}

/** One rendered feed row: `key` is stable across incremental re-feeds, so a
    row keeps its DOM node (and its memoized render) while the tail grows. */
export interface FeedEntry {
  /** Source-position identity for viewport restoration across parser resets. */
  anchorKey: string | null;
  key: string;
  item: Item;
  /** Receipt-to-completion total attached to the response that closed a turn. */
  responseDurationMs?: number;
  /**
   * WHICH delivery wrote this row, as the record itself says (#1950 round 2):
   * the `dedup` token on the Codex structured-user marker, carried unchanged
   * from the transcript. Every row a structured user record produced carries
   * it — the bubble AND the attachment cards beside it — so the feed can bind
   * a whole record to the submission it came from without comparing text, and
   * an attachment-only send is bindable even though it has no text at all.
   *
   * It is an identity, not a resolution: the token names an operation, and
   * only the registry can say which submission that operation belonged to.
   */
  submissionDedup?: string;
  /** On a picture: the engine id of the delivered record that carried it, so
      the delivery ledger can say whose message (or batch part) it belongs to
      (`splitInboxBatchFeed`). */
  deliveryId?: string;
  /** The transcript line that created the row. Set only for conversation items. */
  src?: number;
}

export interface FeedSnapshot {
  items: FeedEntry[];
  hiddenServiceCount: number;
}

export interface FeedSessionConfig {
  engine: string;
  fmt: string;
  cwd?: string | null;
  showSvc: boolean;
  /** Lowercased needle; empty string disables filtering. */
  lineFilter: string;
  /** Read for conversation items (`feed/items`): one row per call, no folded
      groups, no unknown record hidden, thoughts with their own line breaks. */
  items?: boolean;
}

export interface FeedSession {
  /**
   * Consume the current line window and return the rendered feed. `start` is
   * the absolute index of `lines[0]` in the tail stream (see useLogTail's
   * `linesStart`): the session parses only lines it has not seen, drops items
   * whose source lines slid out of the window, and keeps every untouched
   * item's identity so memoized rows skip re-rendering. A window that moved
   * backwards takes a page hand-over where supported; invalidated windows reset.
   */
  feed(lines: string[], start: number, isLive: boolean): FeedSnapshot;
}

/** Lines past the seam no join point may sit within. A record just after the
    seam can reach back for a row the older page holds (an echo, a compaction
    summary), and this window has no such row to match it with. */
const JOIN_SEAM_LINES = 24;

/** Characters past the seam a join may parse before it gives up and parses the
    window whole, so a failed join costs about what the page itself does. */
const JOIN_OVERLAP_MIN_CHARS = 512 * 1024;

const BLOB_MIN = 20_000;
const BLOB_KEEP = 200_000;
const ATTACHMENT_TYPE_MAX = 80;
const MEM_CITATION_RE = /<oai-mem-citation>\s*<citation_entries>([\s\S]*?)<\/citation_entries>\s*<rollout_ids>([\s\S]*?)<\/rollout_ids>\s*<\/oai-mem-citation>/g;

/* A near-whitespace-free run this large is base64/binary:
   render it as a compact chip to keep the feed readable. */
function looksLikeBlob(text: string): boolean {
  if (text.length <= BLOB_MIN) return false;
  const ws = text.match(/\s/g)?.length ?? 0;
  return ws / text.length < 0.02;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/* Both inter-agent envelopes card-ify the same way: <teammate-message …> and
   <agent-message from="…"> carry the sender in different attribute names. */
const TMSG_RE = /<(teammate-message|agent-message)\b([^>]*)>([\s\S]*?)<\/\1>/g;

/* Inbox image paths the composer appends to a delivered message, one per line
   after the text. The captured basename is
   what /api/inbox accepts. Every inbox home matches: delegatus/inbox (a new
   install), agent-log-viewer/inbox (an install from before the rename) and the
   legacy .claude/viewer-inbox that old transcripts still reference. */
const INBOX_PATH_RE = /\S*\/(?:delegatus\/inbox|agent-log-viewer\/inbox|\.claude\/viewer-inbox)\/([A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp))/gi;
/** Claude Code's dimension note for a picture it returned from a tool. */
const IMAGE_NOTE_RE = /^\[Image: original \d+x\d+/;

interface InboxImageRef {
  name: string;
  path: string;
}

/* A line that is only inbox path(s) folds away entirely — its card replaces
   it; a path mentioned mid-sentence keeps its line verbatim and still gets a
   card, so prose around it never garbles. */
function extractInboxImages(text: string): { cleaned: string; images: InboxImageRef[] } {
  if (!text.includes("/.claude/viewer-inbox/") && !text.includes("/agent-log-viewer/inbox/") && !text.includes("/delegatus/inbox/")) return { cleaned: text, images: [] };
  const images: InboxImageRef[] = [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const rest = line.replace(INBOX_PATH_RE, (whole, name: string) => {
      if (!seen.has(whole)) {
        seen.add(whole);
        images.push({ name, path: whole });
      }
      return "";
    });
    if (rest.trim()) kept.push(line);
  }
  return { cleaned: kept.join("\n").trim(), images };
}

function sysMsgLabel(text: string, fallback?: string): string {
  const tag = text.match(/^\s*<([a-zA-Z][\w:-]*)/)?.[1];
  if (tag) return tag;
  if (/^\s*# AGENTS\.md/.test(text)) return "AGENTS.md";
  if (/^\s*Caveat:/.test(text)) return "caveat";
  return fallback || tr("render.system");
}

function isCodexHarnessUserText(text: string): boolean {
  return /^\s*(?:# AGENTS\.md instructions\b|<(?:environment_context|permissions instructions|multi_agent_mode|turn_aborted)\b)/.test(text);
}

function tmsgAttr(attrs: string, name: string): string {
  return attrs.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? "";
}

function textPart(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The provider value OpenClaw stamps on assistant records it synthesised
    itself (a channel delivery mirrored back, a Gateway injection) rather than
    on a model's answer. Repeated from `@/lib/scanner/openclawNative`, which
    reads files and so cannot be imported into a client bundle; both definitions
    describe the same on-disk value. */
const OPENCLAW_SYNTHETIC_PROVIDER = "openclaw";

/** Claude attachment records whose content enters the prompt between two
    responses, so the round they fall in cannot be measured (§3.3 of
    docs/design/tool-call-tokens.md). Everyday reminders are not listed. */
const CONTEXT_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
  "queued_command", "edited_text_file", "environment", "file", "nested_memory", "hook_additional_context",
  "deferred_tools_delta", "mcp_instructions_delta", "agent_listing_delta", "skill_listing", "instructions",
  "compact_file_reference", "thinking_drop",
]);

/** Narrow a session's configured engine to the set the rows carry. */
function feedEngine(engine: string): FeedEngine {
  if (engine === "codex") return "codex";
  if (engine === "openclaw") return "openclaw";
  if (engine === "copilot") return "copilot";
  if (engine === "antigravity") return "antigravity";
  if (engine === "opencode") return "opencode";
  return "claude";
}

/* Copilot CLI tool names mapped onto the feed's shared tool vocabulary, so a
   Copilot card gets the same family, icon and summary as its Claude
   counterpart. A tool the table does not know keeps its own name. Tool names
   are CLI-version data (1.0.87 renamed `grep` to `rg`), so this only chooses
   presentation and nothing depends on it. */
const COPILOT_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  view: "Read",
  create: "Write",
  edit: "Edit",
  str_replace_editor: "Edit",
  rg: "Grep",
  grep: "Grep",
  glob: "Glob",
  web_fetch: "WebFetch",
};

/** A Copilot tool name as the feed presents it. Copilot names MCP tools
    `<server>-<tool>`; `viewer-<tool>` is the Viewer MCP and reads as
    `mcp__viewer__<tool>`, the Claude spelling, so one path presents both. */
export function copilotFeedToolName(name: string): string {
  if (name.startsWith("viewer-") && name.length > "viewer-".length) return `mcp__viewer__${name.slice("viewer-".length)}`;
  return COPILOT_TOOL_NAMES[name] ?? name;
}

const ANTIGRAVITY_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  run_command: "Bash",
  execute: "Bash",
  read_file: "Read",
  view_file: "Read",
  view: "Read",
  write_file: "Write",
  write_to_file: "Write",
  create: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  edit: "Edit",
  grep_search: "Grep",
  rg: "Grep",
  grep: "Grep",
  find_by_name: "Glob",
  glob: "Glob",
  list_dir: "Glob",
  web_fetch: "WebFetch",
  read_url_content: "WebFetch",
  search_web: "WebSearch",
};

/** An Antigravity tool name mapped onto the feed's shared taxonomy, normalizing
    Viewer MCP prefixes (`mcp_viewer_<tool>` and `viewer-<tool>`) to `mcp__viewer__<tool>`. */
export function antigravityFeedToolName(name: string): string {
  if (name.startsWith("mcp_viewer_") && name.length > "mcp_viewer_".length) return `mcp__viewer__${name.slice("mcp_viewer_".length)}`;
  if (name.startsWith("viewer-") && name.length > "viewer-".length) return `mcp__viewer__${name.slice("viewer-".length)}`;
  return ANTIGRAVITY_TOOL_NAMES[name] ?? name;
}

function antigravityToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  return {
    ...args,
    ...(args.file_path === undefined && typeof args.path === "string" ? { file_path: args.path } : {}),
    ...(args.file_path === undefined && typeof args.AbsolutePath === "string" ? { file_path: args.AbsolutePath } : {}),
    ...(args.file_path === undefined && typeof args.TargetFile === "string" ? { file_path: args.TargetFile } : {}),
    ...(args.command === undefined && typeof args.CommandLine === "string" ? { command: args.CommandLine } : {}),
    ...(args.command === undefined && typeof args.cmd === "string" ? { command: args.cmd } : {}),
  };
}

/** Copilot's argument names mapped onto the ones the shared summaries read. */
function copilotToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === "view" || name === "create" || name === "edit" || name === "str_replace_editor") {
    return {
      ...args,
      ...(args.path !== undefined && args.file_path === undefined ? { file_path: args.path } : {}),
      ...(args.old_str !== undefined ? { old_string: args.old_str } : {}),
      ...(args.new_str !== undefined ? { new_string: args.new_str } : {}),
      ...(args.file_text !== undefined ? { content: args.file_text } : {}),
    };
  }
  return args;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((x): x is Record<string, unknown> => x && typeof x === "object" && !Array.isArray(x)) : [];
}

function jsonRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function viewerMcpInvocation(value: unknown): ViewerMcpCall | null {
  const invocation = rec(value);
  const serverName = textPart(invocation.server);
  const toolName = textPart(invocation.tool);
  if (!serverName || !toolName || !isViewerMcpServer(serverName)) return null;
  return { serverName, toolName, args: rec(invocation.arguments), result: null };
}

function viewerMcpToolUse(name: string): Pick<ViewerMcpCall, "serverName" | "toolName"> | null {
  if (!name.startsWith("mcp__")) return null;
  const identity = name.slice("mcp__".length);
  const separator = identity.indexOf("__");
  if (separator <= 0 || separator === identity.length - 2) return null;
  const serverName = identity.slice(0, separator);
  const toolName = identity.slice(separator + 2);
  if (!isViewerMcpServer(serverName)) return null;
  return { serverName, toolName };
}

function codexMcpResult(value: unknown): { output: string; result: Record<string, unknown> | null; error: boolean } {
  const envelope = rec(value);
  const ok = rec(envelope.Ok);
  const error = envelope.Err !== undefined || ok.isError === true;
  const content = arr(ok.content);
  const output = content.map((block) => textPart(block.text)).filter(Boolean).join("\n")
    || (envelope.Err === undefined ? "" : JSON.stringify(envelope.Err));
  return { output, result: jsonRecord(output), error };
}

function hasNonEmptyValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(hasNonEmptyValue);
  return value !== null && typeof value === "object" && Object.values(value).some(hasNonEmptyValue);
}

function codexAttachmentLabel(type: string): string {
  const normalized = type.trim().replace(/[_-]/g, " ");
  if (!normalized) return "Attachment";
  return `Attachment: ${normalized.slice(0, ATTACHMENT_TYPE_MAX)}${normalized.length > ATTACHMENT_TYPE_MAX ? "…" : ""}`;
}

function base64DecodedLength(base64: string): number {
  if (!base64.length) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Error codes this row knows by name. Two things hang off recognition, and
 * only recognized codes get either: which explanation the row shows, and
 * whether the code itself is printed — the printed string is the constant
 * below, never the bytes out of the record, so no payload glued behind a code
 * can ride onto the screen inside it.
 */
const AUTH_TURN_ERROR_CODES = new Set([
  "unauthorized",
  "unauthenticated",
  "auth_error",
  "authentication_error",
  "authentication_failed",
  "invalid_credentials",
  "token_expired",
  "refresh_token_expired",
  "login_required",
]);
/** Recognized and explicitly NOT a sign-in problem. An auth SERVICE being down
    is the clearest of them: the operator's credentials are fine, and telling
    them to sign in again would send them after the wrong thing. */
const OTHER_TURN_ERROR_CODES = new Set([
  "auth_service_unavailable",
  "service_unavailable",
  "usage_limit",
  "usage_limit_exceeded",
  "rate_limited",
  "stream_error",
  "server_error",
  "internal_error",
  "network_error",
  "timeout",
  "context_length_exceeded",
  "cancelled",
]);
/** Prose that names an expired sign-in, read ONLY when the record carries no
    code at all. A code that exists is the provider's own classification and
    outranks anything its prose happens to mention. */
const AUTH_MESSAGE_RE = /\b(?:unauthorized|refresh token has expired|sign ?in again|log ?out and sign in)\b/i;

function turnErrorCodeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * The provider failure a Codex turn-end record carries, or null when the turn
 * simply ended. A clean completion has no `error` and no `codex_error_info` at
 * all, so anything read here is a real failure — including the observed
 * `unauthorized` first turn, which returned no assistant message whatsoever.
 *
 * **Nothing the provider wrote is returned for display.** A provider's error
 * message is arbitrary prose that can quote the request it rejected — a JSON
 * body, a header, a token in single quotes, escaped, or nested three levels
 * down — and no set of patterns over arbitrary text can be trusted to have
 * found every credential in it. So the row is keyed on values this parser
 * RECOGNIZES and rendered from strings the Viewer itself authored. What the
 * record said is still in the transcript record rows, under the same bounded,
 * key-aware redaction every other raw record gets.
 *
 * `withheld` says a message existed and was not printed, so the row can be
 * honest about the choice rather than silently dropping it.
 */
function codexTurnFailure(payload: Record<string, unknown>): Omit<Extract<Item, { kind: "turn-error" }>, "kind" | "ts"> | null {
  const error = rec(payload.error);
  const info = (textPart(payload.codex_error_info) || textPart(error.codex_error_info)).trim();
  const message = (textPart(error.message) || textPart(payload.error) || (info ? textPart(payload.message) : "")).trim();
  if (!info && !message) return null;
  const key = turnErrorCodeKey(info);
  /* A code the Viewer knows decides on its own. An unrecognized code may still
     LEAD with a known one ("unauthorized <payload>"), which classifies the
     failure without being printed. With no code at all, the prose is all there
     is to go on. */
  const leading = turnErrorCodeKey(info.split(/[\s,;(]/, 1)[0] ?? "");
  const auth = AUTH_TURN_ERROR_CODES.has(key)
    || (!OTHER_TURN_ERROR_CODES.has(key) && AUTH_TURN_ERROR_CODES.has(leading))
    || (!info && AUTH_MESSAGE_RE.test(message));
  const recognized = AUTH_TURN_ERROR_CODES.has(key) || OTHER_TURN_ERROR_CODES.has(key);
  return { reason: auth ? "auth" : "other", code: recognized ? key : null, withheld: Boolean(message || info) };
}

function codexImageFromDataUrl(value: string): { kind: "image"; media: string; data: string } | null {
  const match = value.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;
  const media = match[1].toLowerCase();
  if (!inboxImageExt(media)) return null;
  if (base64DecodedLength(match[2]) > MAX_INBOX_IMAGE_BYTES) return null;
  return { kind: "image", media, data: match[2] };
}

function inboxImagesFromPath(path: string): Extract<Item, { kind: "inbox-image" }>[] {
  const { images } = extractInboxImages(path);
  return images.map((image) => ({ kind: "inbox-image", ...image }));
}

interface CodexUserContent {
  metadataRef?: string;
  text: string;
  /** Exact user text before marker decoding, retained for delivery receipt joins. */
  rawText: string;
  attachments: Item[];
  structured: boolean;
  /** The Viewer card this turn was submitted against (#844), read off the
      canonical structured-user marker. Absent on every record written before
      the field existed, and on every turn that carried none. */
  selectedContext?: SelectedContextRef | null;
  /** Authorship stamped on the marker at delivery (#1117). `agent` renders as
      an internal relay card; `operator` and records that predate the attribute
      keep the user bubble. */
  origin?: MessageOrigin | null;
  /** The delivery's own identity on the marker (#1366), passed through to the
      rows this record produces so they can be bound to their submission. */
  deliveryDedup?: string;
}

/* Codex has added content-part variants over time. Keep the text path broad,
   render approved inline raster data as an image, and describe every other
   non-empty attachment without exposing its payload in the feed. */
function normalizeCodexUserContent(content: unknown): CodexUserContent {
  if (typeof content === "string") return { ...decodeCodexStructuredUserText(content), rawText: content, attachments: [] };
  const text: string[] = [];
  const attachments: Item[] = [];
  for (const part of arr(content)) {
    const type = textPart(part.type);
    const partText = textPart(part.text) || textPart(part.input_text) || textPart(part.output_text);
    if (partText) text.push(partText);

    if (type === "input_image" || type === "image") {
      const referencedPath = textPart(rec(part.image_url).path) || textPart(rec(part.source).path);
      const referenced = referencedPath ? inboxImagesFromPath(referencedPath) : [];
      if (referenced.length) {
        attachments.push(...referenced);
        continue;
      }
      const imageUrl = textPart(part.image_url) || textPart(rec(part.image_url).url) || textPart(part.data);
      const image = codexImageFromDataUrl(imageUrl);
      if (image) attachments.push(image);
      else if (hasNonEmptyValue(part)) attachments.push({ kind: "note", text: codexAttachmentLabel(type) });
      continue;
    }

    if (type === "local-image" || type === "local_image" || type === "localImage") {
      const path = textPart(part.path) || textPart(part.local_path) || textPart(part.image_url) || textPart(part.url);
      const images = inboxImagesFromPath(path);
      const onDisk = images.length ? null : rasterImagePath(path);
      if (images.length) attachments.push(...images);
      else if (onDisk) attachments.push({ kind: "image", path: onDisk });
      else if (hasNonEmptyValue(part)) attachments.push({ kind: "note", text: codexAttachmentLabel(type) });
      continue;
    }

    if ((type === "input_text" || type === "text" || type === "output_text") && partText) continue;
    if (!partText && hasNonEmptyValue(part)) {
      attachments.push({ kind: "note", text: codexAttachmentLabel(type) });
    }
  }
  /* The edges belong to the message (a first line's indentation, a trailing
     newline), as in the string form of the same record; only a record of
     nothing but whitespace reads as empty. */
  const joined = text.join(" ");
  const rawText = joined.trim() ? joined : "";
  return { ...decodeCodexStructuredUserText(rawText), rawText, attachments };
}

type ToolImageBlock = Extract<ToolOutputBlock, { type: "image" }>;
/** A tool result parsed for the card: the flattened text every consumer reads,
    and — only when a picture survived — the ordered blocks the card draws. */
type ToolOutput = { text: string; blocks?: ToolOutputBlock[];
  /** Pictures the result carried, drawable or not: each costs context tokens. */
  rasters?: number };

const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_SAMPLE = 4096;

/** Whether `body` reads as base64. A screenshot is a megabyte of it, and every
    scan of the whole string is time the feed spends before it draws a row, so
    a long body is judged by its head and its tail: a payload that is not an
    image either fails the media type or breaks within the first bytes, and one
    damaged in the middle degrades to the browser's broken-image box. */
function looksLikeBase64(body: string): boolean {
  if (body.length <= BASE64_SAMPLE * 4) return BASE64_BODY_RE.test(body);
  return BASE64_BODY_RE.test(body.slice(0, BASE64_SAMPLE)) && BASE64_BODY_RE.test(body.slice(-BASE64_SAMPLE));
}

/* The raster a tool-result block carries, in either engine's shape: Claude's
   `{ source: { type: "base64", media_type, data } }` and Codex's
   `{ image_url: "data:…;base64,…" }` (or `{ image_url: { url } }` / `data`).
   Null for anything the feed may not draw — no payload, an unsupported media
   type, a body that is not base64, or one over the inbox limit — so the caller
   keeps the text placeholder for it and the card degrades to text (#1498). */
function toolImageBlock(block: Record<string, unknown>): ToolImageBlock | null {
  const source = rec(block.source);
  const inline = textPart(source.data);
  if (inline) {
    const media = textPart(source.media_type).trim().toLowerCase();
    if (!inboxImageExt(media)) return null;
    if (base64DecodedLength(inline) > MAX_INBOX_IMAGE_BYTES || !looksLikeBase64(inline)) return null;
    return { type: "image", media, data: inline };
  }
  const url = textPart(block.image_url) || textPart(rec(block.image_url).url) || textPart(block.data);
  const image = url ? codexImageFromDataUrl(url) : null;
  return image ? { type: "image", media: image.media, data: image.data } : null;
}

/* Typed result parts become one flattened text and, when a picture survived,
   the ordered blocks. Text parts keep flowing into the string exactly as
   before; a picture leaves a placeholder in the string and rides beside it as
   a block, so the card can draw it where the transcript put it (#1498).
   `decorate` lets the Claude arm attach the file's reported dimensions. */
function toolOutputFromBlocks(parts: unknown[], decorate: (image: ToolImageBlock, ordinal: number) => ToolImageBlock = (image) => image): ToolOutput {
  const texts: string[] = [];
  const blocks: ToolOutputBlock[] = [];
  let pictures = 0;
  let rasters = 0;
  const pushText = (text: string) => {
    if (!text) return;
    texts.push(text);
    const last = blocks[blocks.length - 1];
    if (last?.type === "text") last.text = `${last.text}\n${text}`;
    else blocks.push({ type: "text", text });
  };
  for (const part of parts) {
    if (typeof part === "string") {
      pushText(redactTranscriptText(part));
      continue;
    }
    if (typeof part === "number" || typeof part === "boolean") {
      pushText(String(part));
      continue;
    }
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const block = rec(part);
    const text = textPart(block.text) || textPart(block.input_text) || textPart(block.output_text);
    if (text) {
      pushText(redactTranscriptText(text));
      continue;
    }
    if (block.type === "input_image" || block.type === "image") {
      rasters += 1;
      const image = toolImageBlock(block);
      if (image) {
        pictures += 1;
        blocks.push(decorate(image, pictures));
        texts.push(`[${tr("render.imageOutput")}]`);
      } else {
        pushText(`[${tr("render.imageOutput")}]`);
      }
      continue;
    }
    const type = redactTranscriptText(textPart(block.type)).slice(0, ATTACHMENT_TYPE_MAX);
    pushText(`[${type ? tr("render.toolOutputType", { type }) : tr("render.toolOutput")}]`);
  }
  return { text: texts.join("\n"), ...(pictures ? { blocks } : {}), ...(rasters ? { rasters } : {}) };
}

/** Responses custom tools return either plain text or typed text blocks, and a
    typed block may be a picture (#1498). */
function toolOutput(value: unknown): ToolOutput {
  if (typeof value === "string") return { text: redactTranscriptText(value) };
  if (Array.isArray(value)) return toolOutputFromBlocks(value);
  return { text: value === undefined || value === null ? "" : redactTranscriptText(JSON.stringify(value)) };
}

function toolOutputText(value: unknown): string {
  return toolOutput(value).text;
}

/* A Read's `toolUseResult.file` describes the one raster the Read returned:
   its dimensions and byte size label the picture's chip. It says nothing about
   a result carrying several pictures, so those keep their bare blocks. */
function withFileDimensions(image: ToolImageBlock, fileWrap: Record<string, unknown>): ToolImageBlock {
  const dims = rec(fileWrap.dimensions);
  const w = num(dims.originalWidth);
  const h = num(dims.originalHeight);
  const bytes = num(fileWrap.originalSize);
  return { ...image, ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}), ...(bytes !== undefined ? { bytes } : {}) };
}

/* Read the interactive session identifier from the original output envelope
   before toolOutputText redacts its display copy. The value feeds only the
   parser-private ownership map. */
function toolOutputSession(value: unknown): string | undefined {
  const matchText = (text: string) => text.match(SESSION_RESULT_RE)?.[1];
  if (typeof value === "string") return matchText(value);
  if (!Array.isArray(value)) return undefined;
  for (const part of value) {
    if (typeof part === "string") {
      const session = matchText(part);
      if (session !== undefined) return session;
      continue;
    }
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const block = rec(part);
    const text = textPart(block.text) || textPart(block.input_text) || textPart(block.output_text);
    const session = matchText(text);
    if (session !== undefined) return session;
  }
  return undefined;
}

function toolOutputFailed(text: string): boolean {
  return /^Script failed\b/im.test(text) || /\b(?:exit|exited with) code [1-9]\d*\b/i.test(text);
}

const RECORD_FIELD_MAX = 4_000;
const RECORD_SUMMARY_MAX = 160;

/* Future rollout records stay diagnosable without allowing a new payload to
   inject an unbounded string, ciphertext, image data, or credential into the
   feed. The whole formatted record still passes through the shared debug cap. */
function transcriptRecordBody(value: unknown): { body: string; truncated: boolean } {
  let fieldTruncated = false;
  const serialized = JSON.stringify(
    value,
    (key, item) => {
      if (SENSITIVE_RECORD_KEY.test(key)) return "[redacted]";
      if (key === "encrypted_content") return "[encrypted]";
      if (typeof item !== "string") return item;
      if (/^data:image\//i.test(item)) {
        fieldTruncated = true;
        return `[image data · ${item.length} chars]`;
      }
      const safeItem = SENSITIVE_RECORD_TEXT.test(item) ? redactTranscriptText(item) : item;
      if (safeItem.length <= RECORD_FIELD_MAX) return safeItem;
      fieldTruncated = true;
      return safeItem.slice(0, RECORD_FIELD_MAX) + "…";
    },
    2,
  ) ?? "{}";
  const bounded = debugRaw(serialized);
  return { body: bounded.raw, truncated: fieldTruncated || bounded.truncated };
}

function transcriptRecordSummary(value: unknown, body: string): string {
  const record = rec(value);
  const preferred = [record.summary, record.message, record.text, record.detail, record.name, record.query, record.path, record.status]
    .find((candidate) => typeof candidate === "string" && candidate.trim());
  const source = typeof preferred === "string" ? preferred : body;
  const safe = redactTranscriptText(source).replace(/\s+/g, " ").trim();
  return safe.length > RECORD_SUMMARY_MAX ? safe.slice(0, RECORD_SUMMARY_MAX - 1) + "…" : safe;
}

function boundedMcpRecord(value: unknown): Record<string, unknown> {
  let remaining = 24_000;
  const visit = (item: unknown, key: string, depth: number): unknown => {
    if (SENSITIVE_RECORD_KEY.test(key)) return "[redacted]";
    if (depth > 8) return "[depth limit]";
    if (typeof item === "string") {
      if (/^data:image\//i.test(item)) return `[image data · ${item.length} chars]`;
      const safe = redactTranscriptText(item);
      const limit = Math.max(0, Math.min(RECORD_FIELD_MAX, remaining));
      remaining -= Math.min(safe.length, limit);
      return safe.length > limit ? safe.slice(0, limit) + "…" : safe;
    }
    if (item === null || typeof item === "number" || typeof item === "boolean") return item;
    if (Array.isArray(item)) {
      const values = item.slice(0, 40).map((child) => visit(child, "", depth + 1));
      if (item.length > values.length) values.push(`[${item.length - values.length} more items]`);
      return values;
    }
    if (!item || typeof item !== "object") return String(item ?? "");
    const entries = Object.entries(item as Record<string, unknown>).slice(0, 80);
    const output = Object.fromEntries(entries.map(([childKey, child]) => [childKey, visit(child, childKey, depth + 1)]));
    if (Object.keys(item as Record<string, unknown>).length > entries.length) output.__truncated__ = "additional fields hidden";
    return output;
  };
  return rec(visit(value, "", 0));
}

function parseMemCitation(matchText: string, entriesText: string, idsText: string): MemCitationItem {
  const entries = entriesText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((raw): CitationEntry => {
      const note = raw.match(/\|note=\[(.*)\]$/)?.[1];
      const locator = raw.replace(/\|note=\[.*\]$/, "");
      const target = splitTargetLine(locator);
      return { target: target.target, line: target.line, note, raw };
    });
  const rolloutIds = idsText
    .split(/\s+/)
    .map((id) => id.trim())
    .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  const raw = debugRaw(matchText);
  return { kind: "mem-citation", entries, rolloutIds, raw: raw.raw, truncated: raw.truncated };
}

const CMD_GROUP_MIN = 2;
/* Output preview caps (unchanged from the original cmd model): ok output keeps
   the last 12 KB, an error the last 60 KB. The full command line keeps a bound
   too, so a giant heredoc cannot balloon the DOM in the expanded view. */
const OUTPUT_OK_MAX = 12_000;
const OUTPUT_ERR_MAX = 60_000;
const COMMAND_MAX = 8_000;
/* An explicit stderr delimiter a payload may carry so the readable block can
   split the two streams into their own bounded disclosures (issue #475). Only an
   explicit marker splits — an undelimited body stays entirely stdout, so the
   parser never guesses which lines were errors. */
const STDERR_MARKER = /^[ \t]*(?:\[stderr\]|-{2,}\s*stderr\s*-{2,}|stderr:)[ \t]*$/im;
/* Wakeup reason/prompt are redacted and bounded before they reach the card, the
   same safety funnel every other tool field passes through (issue #161 review).
   The reason is a one-line summary; the prompt is the longer wake plan. */
const WAKEUP_REASON_MAX = 300;
const WAKEUP_PROMPT_MAX = 4_000;
/* A Codex result-preamble line (custom-tool + interactive-shell wrappers, all
   known variants). Used to strip the contiguous leading metadata block. */
const PREAMBLE_LINE = /^(?:Chunk ID:|Wall time\b|Original token count:|Output:[ \t]*$|Script completed\b|Script running with (?:cell|session) ID\b|Process running with (?:cell|session) ID\b|Process exited with code\b)/;

/* One result text made readable: real newlines, ANSI removed (issue #141), and
   — for the leading block of a result — the Codex wrapper preamble stripped.
   A bare `{}` (a script that returned nothing) is no output (issue #90). */
function cleanOutputText(text: string, stripPreamble: boolean): string {
  const lines = decodeTerminalText(text).split("\n");
  let start = 0;
  if (stripPreamble) while (start < lines.length && PREAMBLE_LINE.test(lines[start]!)) start += 1;
  const stripped = lines.slice(start).join("\n").trim();
  return stripped === "{}" ? "" : stripped;
}

/* Adjacent text blocks read as one block, so the seam between what earlier
   polls carried and what a new result adds never splits a paragraph. */
function mergeTextBlocks(blocks: readonly ToolOutputBlock[]): ToolOutputBlock[] {
  const out: ToolOutputBlock[] = [];
  for (const block of blocks) {
    const last = out[out.length - 1];
    if (block.type === "text" && last?.type === "text") out[out.length - 1] = { type: "text", text: `${last.text}\n${block.text}` };
    else out.push(block);
  }
  return out;
}
const CODE_EXT_RE = /\.([A-Za-z0-9]{1,10})$/;
const CWD_MAX = 400;

function extLang(path: string): string | null {
  return path.match(CODE_EXT_RE)?.[1]?.toLowerCase() ?? null;
}

/* The working directory a shell call ran in: an explicit `cwd`/`workdir` arg
   (Codex `exec_command`, orchestrated `tools.exec_command`) wins; otherwise the
   leading `cd <path> &&` of the command reveals it. Redacted and bounded here so
   the readable block (issue #475) never surfaces a raw or unbounded path. */
function cwdOf(args: Record<string, unknown>, command?: string): string | undefined {
  const explicit = args.cwd ?? args.workdir ?? args.working_directory ?? args.cd;
  const raw = typeof explicit === "string" && explicit.trim() ? explicit.trim() : command?.match(/^\s*cd\s+('([^']+)'|"([^"]+)"|(\S+))\s*&&/)?.slice(2).find(Boolean);
  if (!raw) return undefined;
  const safe = redactSecrets(raw).trim().slice(0, CWD_MAX);
  return safe || undefined;
}

const SESSION_ID_MAX = 120;
/* The interactive-shell session/cell a result preamble reports for the exec that
   opened it: `Process running with session ID N`, `Script running with cell ID N`
   (both engines/wrappers, issue #141). */
const SESSION_RESULT_RE = /\brunning with (?:cell|session) ID\s+(\S+)/i;

/* Normalize the private session/cell identifier before assigning an opaque
   ownership token. Numeric and string forms of the same identifier converge. */
function rawSessionId(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  return raw.trim() || undefined;
}

/* The bounded label is the only session identity available to serialization
   and renderers. Private matching uses the token retained in sessionOwnership. */
function sessionLabel(raw: string): string | undefined {
  const safe = redactSecrets(raw).trim().slice(0, SESSION_ID_MAX);
  return safe || undefined;
}

/* Grouping bucket key: the verbatim tool name, falling back to the family for
   engine calls that carry none (Codex shell, plain job-log commands). */
function toolBucket(event: ToolEvent): string {
  return event.tool || event.family;
}

const NO_CHIPS: ArgChip[] = [];
/** Claude Code's own record that the person stopped the turn. */
const CLAUDE_INTERRUPTED_RE = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;
/** A result that says the call was refused or stopped, in either engine. */
const CALL_CANCELLED_RE = /^\s*(?:<tool_use_error>\s*)?(?:Cancelled:|The user doesn't want to |\[Request interrupted by user|aborted by user|execution interrupted\b)/i;

/* Any tool event folds into a cmd-group (design doc §3.4: a run of ≥2
   consecutive tool events — Read/Bash/Edit/… alike — reads as one quiet
   ToolLine header). Diff-bodied edits and orchestration records fold too: the
   shared ToolLine reveals their diff / nested-call body when the group row is
   expanded, so nothing is lost by collapsing them into the quiet run. A wakeup
   is the exception: its countdown/reason card carries live state a folded
   header would hide, so it always stays a standalone card (issue #161).
   A Viewer MCP call folds only as a member of a Codex code-mode batch (its id
   carries the `exec-` marker the wrapper pairs on), and never when it spawns
   or messages an agent: that row is the link to the conversation. Claude
   writes no batches, so its Viewer calls stay one row each (seat-panel b2). */
function foldableTool(item: Item): item is ToolEvent {
  if (item.kind !== "tool" || item.wakeup || hasImageBlock(item)) return false;
  return !item.mcp || (item.id.startsWith("exec-") && !mcpCallStandsAlone(item.mcp.toolName));
}

/** A tool row that shows a picture (#2075). It never folds into a command
    group: a folded run shows one line, and the picture is the thing the
    operator came to see. Its neighbours still fold around it. */
export function hasImageBlock(event: ToolEvent): boolean {
  return Boolean(event.outputBlocks?.some((block) => block.type === "image"));
}

/* Maps a `tools.<method>` orchestration call to a canonical tool name so the
   nested row reuses the same summarizer/icon as a top-level call. */
const ORCH_METHOD_TOOL: Record<string, string> = {
  exec_command: "Bash",
  shell: "Bash",
  bash: "Bash",
  read_file: "Read",
  read: "Read",
  view_image: "Read",
  write_file: "Write",
  write: "Write",
  apply_patch: "apply_patch",
  edit_file: "Edit",
  search: "Grep",
  grep: "Grep",
  glob: "Glob",
  fetch: "WebFetch",
  web_search: "WebSearch",
};
/* Compose helpers shape display output. Render them as quiet semantic labels
   outside full tool rows (issue #9 fresh production evidence). */
const ORCH_HELPERS = new Set(["text", "image", "generatedImage", "store", "notify"]);
const ORCH_CALL_RE = /\btools\.([A-Za-z_]\w*)\s*\(/g;
const ORCH_HELPER_RE = /(?:^|[^.\w])(text|image|generatedImage|store|notify)\s*\(/g;
const ORCH_MAX_CALLS = 16;
// Correlation inspects more than the display preview: an ordinary patch can
// exceed 8 KiB. Still bounded per record, with no transcript reads or eval.
const EXEC_PAIR_SOURCE_MAX = 128 * 1024;
/** Copilot picture assets kept for the completions that reference them (#2075). */
const COPILOT_ASSET_LIMIT = 32;

/* Reads a JS string/template literal that opens at `start` (its quote char) and
   returns the index of the matching close quote. Backslash escapes are skipped;
   a template literal's ${…} body is scanned as plain text, which is enough for
   the machine-generated argument literals Codex emits (no nested backticks). */
function skipStringLiteral(src: string, start: number): number {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return src.length - 1;
}

/* Slices the argument source of a `tools.method(` call — the text between the
   opening paren at `open` and its balanced close — skipping nested brackets and
   string/template literals so a `)` inside a command never ends it early. */
function sliceCallArgs(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(src, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return src.slice(open + 1);
}

/* Value of a named field in an object-literal argument source
   (`{cmd: "…", workdir: "…"}`). Returns "" when the key is absent or its value
   is not a string/template literal (e.g. a bare variable or a number). */
function objFieldValue(argsSrc: string, keys: readonly string[]): string {
  for (const key of keys) {
    const re = new RegExp(`(?:^|[{,([\\s])${key}\\s*:\\s*`);
    const m = re.exec(argsSrc);
    if (!m) continue;
    const start = (m.index ?? 0) + m[0].length;
    const ch = argsSrc[start];
    if (ch === '"' || ch === "'" || ch === "`") return argsSrc.slice(start + 1, skipStringLiteral(argsSrc, start));
  }
  return "";
}

/* Scalar counterpart used by interactive-shell control calls. Session ids are
   numeric in write_stdin payloads and string-valued in wait payloads, while
   chars may be the deliberately empty string that denotes a poll. */
function objFieldScalar(argsSrc: string, keys: readonly string[]): string | number | boolean | undefined {
  for (const key of keys) {
    const re = new RegExp(`(?:^|[{,([\\s])${key}\\s*:\\s*`);
    const match = re.exec(argsSrc);
    if (!match) continue;
    const start = (match.index ?? 0) + match[0].length;
    const quote = argsSrc[start];
    if (quote === '"' || quote === "'" || quote === "`") {
      return decodeJsString(argsSrc.slice(start + 1, skipStringLiteral(argsSrc, start)));
    }
    const token = argsSrc.slice(start).match(/^-?\d+(?:\.\d+)?|^(?:true|false)\b/)?.[0];
    if (token) {
      if (token === "true" || token === "false") return token === "true";
      const value = Number(token);
      return Number.isFinite(value) ? value : undefined;
    }
    const expression = argsSrc.slice(start).match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\b/)?.[1];
    if (expression) return expression;
    return undefined;
  }
  for (const key of keys) {
    if (new RegExp(`(?:^|[{,]\\s*)${key}\\s*(?=[,}])`).test(argsSrc)) return key;
  }
  return undefined;
}

/* Whether an object field is encoded as a concrete literal in generated tool
   source. Interactive wrappers need this distinction because identifier values
   such as `chars` can only be interpreted by the runtime. */
function objFieldIsConcreteScalar(argsSrc: string, keys: readonly string[]): boolean {
  for (const key of keys) {
    const re = new RegExp(`(?:^|[{,([\\s])${key}\\s*:\\s*`);
    const match = re.exec(argsSrc);
    if (!match) continue;
    const start = (match.index ?? 0) + match[0].length;
    const ch = argsSrc[start];
    if (ch === '"' || ch === "'" || ch === "`") return true;
    return /^(?:-?\d+(?:\.\d+)?|true\b|false\b)/.test(argsSrc.slice(start));
  }
  return false;
}

/* The first string/template literal in an argument source. */
function firstLiteral(argsSrc: string): string {
  for (let i = 0; i < argsSrc.length; i += 1) {
    const ch = argsSrc[i];
    if (ch === '"' || ch === "'" || ch === "`") return argsSrc.slice(i + 1, skipStringLiteral(argsSrc, i));
  }
  return "";
}

/* Only meaningful for a positional call (`tools.exec_command(cmd)`); an object
   literal is skipped so a non-target field (workdir, encoding) never
   masquerades as the value. */
function positionalLiteral(argsSrc: string): string {
  return /^\s*\{/.test(argsSrc) ? "" : firstLiteral(argsSrc);
}

/* Resolves the string a nested-call field points at, in order: an inline
   literal (`cmd: "git status"`), a shorthand (`{cmd}`), or an identifier
   (`cmd: c`) chased back to the `const c = <literal>` that defined it in the
   block. Returns "" when the value is built at runtime (a loop/destructured
   variable, a call expression), which is genuinely unrecoverable statically. */
function resolveField(argsSrc: string, fullInput: string, keys: readonly string[]): string {
  for (const key of keys) {
    const literal = objFieldValue(argsSrc, [key]);
    if (literal) return literal;
    const ref = new RegExp(`(?:^|[{,\\s])${key}\\s*(?::\\s*([A-Za-z_$][\\w$]*)\\s*[,}]|[,}])`).exec(argsSrc);
    if (!ref) continue;
    const ident = ref[1] ?? key;
    const def = new RegExp(`\\b(?:const|let|var)\\s+${ident}\\s*=\\s*`).exec(fullInput);
    if (!def) continue;
    const start = def.index + def[0].length;
    const ch = fullInput[start];
    if (ch === '"' || ch === "'" || ch === "`") return fullInput.slice(start + 1, skipStringLiteral(fullInput, start));
  }
  return "";
}

/* Decodes the escape sequences of a JavaScript string literal's body. The
   apply_patch payload usually lives inside a `const patch = "…"` double-quoted
   literal, so its newlines arrive as a two-char `\n` and its quotes as `\"`;
   left raw they would render as one escaped line rather than a diff. A template
   literal (backticks) carries real newlines and needs no decode — its body has
   no escapes to match, so this is a no-op there. */
function decodeJsString(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (whole, seq: string) => {
    switch (seq[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return seq.length === 1 ? "\0" : whole;
      case "u":
      case "x":
        return String.fromCodePoint(parseInt(seq.slice(1), 16));
      case "\n":
        return ""; // escaped line continuation
      case '"':
      case "'":
      case "`":
      case "\\":
        return seq;
      default:
        return seq; // unknown escape: keep the char, drop the backslash
    }
  });
}

/* Pulls every apply_patch payload out of a Codex exec's JS source and decodes
   the surrounding literal, so a `const patch = "*** Begin Patch\n…"` assignment
   (or an inline string argument) becomes real multi-line patch text ready for
   {@link diffFromApplyPatch}. Empty when no `*** Begin Patch` block is present
   or the patch is built at runtime. */
function applyPatchBody(input: string): string {
  const blocks = input.match(/\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/g);
  return blocks ? blocks.map(decodeJsString).join("\n") : "";
}

/* Builds canonical summarizer args for one nested `tools.method(argsSrc)` call,
   pulling the meaningful field (command, path, pattern, url) out of the argument
   source so the nested row summarizes like a first-class tool call rather than
   grabbing whatever substring happened to be quoted first. */
function orchCallArgs(tool: string, argsSrc: string, fullInput: string): Record<string, unknown> {
  if (tool === "write_stdin") {
    return {
      session_id: objFieldScalar(argsSrc, ["session_id"]),
      cell_id: objFieldScalar(argsSrc, ["cell_id"]),
      chars: objFieldScalar(argsSrc, ["chars"]),
    };
  }
  if (tool === "wait") {
    return {
      cell_id: objFieldScalar(argsSrc, ["cell_id"]),
      session_id: objFieldScalar(argsSrc, ["session_id"]),
    };
  }
  switch (familyOf(tool)) {
    case "shell":
      return { command: resolveField(argsSrc, fullInput, ["cmd", "command"]) || positionalLiteral(argsSrc) };
    case "read":
    case "write":
      return { file_path: resolveField(argsSrc, fullInput, ["path", "file_path", "filePath"]) || positionalLiteral(argsSrc) };
    case "search":
      return {
        pattern: resolveField(argsSrc, fullInput, ["pattern", "query", "regex", "q"]) || positionalLiteral(argsSrc),
        path: objFieldValue(argsSrc, ["path", "glob", "include"]),
      };
    case "web":
      return { url: resolveField(argsSrc, fullInput, ["url"]) || positionalLiteral(argsSrc) };
    case "edit": {
      /* apply_patch's argument is usually a `patch` variable, so recover the
         patch body from the surrounding source (the literal's `\n`, `\"`, … are
         decoded) to keep the file names — and the real diff — in view. */
      return { input: applyPatchBody(fullInput) };
    }
    default:
      /* Codex helper methods (create_goal, update_plan, view_image, …) carry no
         canonical field, so name them by their first string argument. */
      return { value: objFieldValue(argsSrc, ["cmd", "path", "url", "query", "pattern", "goal", "step", "title", "name"]) || firstLiteral(argsSrc) };
  }
}

/* The literal arguments of a `tools.mcp__…(…)` call in a script's source: the
   JSON object a code-mode batch writes, or else the literal scalar fields of an
   object literal. A field built at runtime is left out, never guessed. */
function mcpLiteralArgs(argsSrc: string): Record<string, unknown> {
  const parsed = jsonRecord(argsSrc.trim());
  if (parsed) return parsed;
  if (!/^\s*\{/.test(argsSrc)) return {};
  const args: Record<string, unknown> = {};
  for (const match of argsSrc.matchAll(/(?:^|[{,]\s*)["']?([A-Za-z_$][\w$]*)["']?\s*:/g)) {
    const key = match[1];
    if (key in args || !objFieldIsConcreteScalar(argsSrc, [key])) continue;
    const value = objFieldScalar(argsSrc, [key]);
    if (value !== undefined) args[key] = value;
  }
  return args;
}

/* A `const cmds = [[label, command, …], …]` batch mapped into a single
   `tools.exec_command({cmd})` call: the runtime `cmd` is a destructured loop
   variable, but every command is a static string element of the array. Recovers
   those command heads so the batch reads as a real multi-command record instead
   of one blank shell row. Returns [] when no such array of tuples is present. */
function batchCommands(fullInput: string): string[] {
  const tuples = fullInput.match(/=\s*\[\s*\[[\s\S]*?\]\s*,?\s*\]/)?.[0];
  if (!tuples) return [];
  const commands: string[] = [];
  for (let i = 0; i < tuples.length && commands.length < ORCH_MAX_CALLS; i += 1) {
    const ch = tuples[i];
    if (ch !== '"' && ch !== "'" && ch !== "`") continue;
    const end = skipStringLiteral(tuples, i);
    const value = tuples.slice(i + 1, end);
    i = end;
    /* A command carries a space and a bareword head; the tuple's label and
       path/url elements (no space, or a leading `/`/`http`/`#`) are skipped. */
    if (/\s/.test(value.trim()) && !/^\s*(?:[/#]|https?:)/.test(value)) commands.push(value);
  }
  return commands;
}

/* The literal paths a code-mode exec hands to `tools.view_image` (#2075). A
   path built at runtime (a loop variable, a template with `${…}`) is not
   recoverable from the source and is skipped. */
function viewedImagePathsOf(input: string): string[] {
  if (!input.includes("view_image")) return [];
  const paths: string[] = [];
  const callPattern = new RegExp(ORCH_CALL_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = callPattern.exec(input)) && paths.length < ORCH_MAX_CALLS) {
    if (match[1] !== "view_image") continue;
    const argsSrc = sliceCallArgs(input, match.index + match[0].length - 1);
    const literal = resolveField(argsSrc, input, ["path"]) || positionalLiteral(argsSrc);
    const path = literal.includes("${") ? null : rasterImagePath(decodeJsString(literal));
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

/**
 * Recognizes a Codex `functions.exec` orchestration (a `custom_tool_call` whose
 * JS input drives `tools.*` operations) and turns it into a meaningful outer
 * summary plus structured nested children. The nested per-call status/output is
 * not separately recorded in the transcript — the combined output attaches to
 * the outer event — so children carry their statically-parsed target summary;
 * the full source and raw record expose the ground truth at level 2. Returns
 * null for a plain custom tool, which keeps rendering as one generic row.
 */
function parseOrchestration(input: string, depth = 0): {
  overlay: Partial<ToolEvent>;
  body?: Orchestration;
  diff?: DiffModel;
  directInteractive?: { tool: "wait" | "write_stdin"; args: Record<string, unknown> };
} | null {
  if (!input || !/\btools\.[A-Za-z_]\w*\s*\(/.test(input)) return null;
  const calls: NestedCall[] = [];
  let concreteInteractive: { tool: "wait" | "write_stdin"; args: Record<string, unknown> } | undefined;
  const callPattern = new RegExp(ORCH_CALL_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = callPattern.exec(input)) && calls.length < ORCH_MAX_CALLS) {
    const method = match[1];
    const open = match.index + match[0].length - 1; // the '(' at the end of the match
    const argsSrc = sliceCallArgs(input, open);
    const tool = ORCH_METHOD_TOOL[method] ?? method;
    const args = orchCallArgs(tool, argsSrc, input);
    const s = summarizeTool(tool, args, "codex");
    // Only a literal exec input establishes another level. Dynamic arguments
    // stay at their known summary; source text is never evaluated.
    const nestedSource = method === "exec" ? decodeJsString(resolveField(argsSrc, input, ["input"]) || positionalLiteral(argsSrc)) : "";
    const children = nestedSource && depth < 8 ? parseOrchestration(nestedSource, depth + 1)?.body?.calls : undefined;
    calls.push({ id: `${method}#${calls.length}`, tool: method, family: s.family, icon: s.icon, summary: s.summary, ...(children?.length ? { children } : {}) });
    if (method === "exec") callPattern.lastIndex = open + argsSrc.length + 2;
    if (tool === "wait" || tool === "write_stdin") {
      const concreteSession = objFieldIsConcreteScalar(argsSrc, ["session_id", "cell_id"]);
      const concreteInput = tool === "wait" || objFieldIsConcreteScalar(argsSrc, ["chars"]);
      if (concreteSession && concreteInput) concreteInteractive = { tool, args };
    }
  }
  ORCH_HELPER_RE.lastIndex = 0;
  while ((match = ORCH_HELPER_RE.exec(input)) && calls.length < ORCH_MAX_CALLS) {
    const helper = match[1];
    if (!ORCH_HELPERS.has(helper)) continue;
    calls.push({ id: `${helper}#${calls.length}`, tool: helper, family: "other", icon: "note", summary: helper });
  }
  const toolCalls = calls.filter((call) => call.icon !== "note");
  if (!toolCalls.length) return null;
  const source = redactSecrets(input).slice(0, COMMAND_MAX);
  const sourceTruncated = input.length > COMMAND_MAX;

  /* A one-operation generated wrapper represents the concrete wait/stdin call
     directly. The normalized event inherits session ownership, polling intent,
     result output, and compact follow-up grouping. */
  if (toolCalls.length === 1 && concreteInteractive) {
    return { overlay: {}, directInteractive: concreteInteractive };
  }

  /* An apply_patch payload embedded in the JS source parses into the same diff
     model a first-class apply_patch gets, so the card renders the structured
     DiffCard instead of dumping the escaped `const patch = "…"` string. The edit
     op is represented by the diff itself, so it is dropped from the nested rows
     to avoid showing the same change twice (issue #90). */
  const patchText = applyPatchBody(input);
  const patchDiff = patchText ? diffFromApplyPatch(patchText) : undefined;
  if (patchDiff && patchDiff.files.length) {
    const editView = summarizeTool("apply_patch", { input: patchText }, "codex", patchDiff);
    const others = toolCalls.filter((call) => call.family !== "edit");
    if (others.length === 0) {
      /* Pure apply_patch: a clean diff card. The JS source stays reachable
         through the level-2 raw record, never dumped into the body. */
      return { overlay: { summary: editView.summary, icon: editView.icon, family: "edit", chips: editView.chips }, diff: patchDiff };
    }
    /* Mixed record: the diff plus the remaining (non-edit) nested operations. */
    const nested = calls.filter((call) => call.family !== "edit");
    return {
      overlay: {
        summary: `${editView.summary} · ${tr("tools.orchestration", { count: others.length })}`.slice(0, 160),
        icon: "cmd-group",
        family: "edit",
        chips: editView.chips,
      },
      body: { source, sourceTruncated, calls: nested },
      diff: patchDiff,
    };
  }

  /* A single shell op whose command didn't resolve (summary is the bare tool
     name, no space) but which maps over a static command-tuple array expands
     into one nested row per command — the batch it actually runs. */
  let nested = calls;
  let ops = toolCalls;
  if (toolCalls.length === 1 && toolCalls[0].family === "shell" && !/\s/.test(toolCalls[0].summary)) {
    const batch = batchCommands(input);
    if (batch.length >= 2) {
      nested = batch.map((cmd, i) => {
        const s = summarizeTool("Bash", { command: cmd }, "codex");
        return { id: `exec_command#${i}`, tool: "exec_command", family: s.family, icon: s.icon, summary: s.summary };
      });
      ops = nested;
    }
  }
  const lead = ops[0];
  /* A lone operation reads as its own card — same summary, icon, and family a
     first-class shell/read/edit call would get. A multi-op record leads with
     the first command's head and tags the remaining count. The raw JS source is
     carried by the orchestration body, so the card never needs an argument chip. */
  const overlay: Partial<ToolEvent> =
    ops.length === 1
      ? { summary: lead.summary, icon: lead.icon, family: lead.family, chips: [] }
      : { summary: `${lead.summary} · ${tr("tools.orchestration", { count: ops.length })}`.slice(0, 160), icon: "cmd-group", chips: [] };
  return { overlay, body: { source, sourceTruncated, calls: nested } };
}

interface StoredEntry {
  /** Stable internal row reference. Quiet joins use consecutive counters;
      the Codex journal addresses each source emission independently. */
  seq: number;
  /** Initial source line. A later echo can move `src`; crossing that seam
      requires a fresh window parse to preserve one-shot ordering. */
  bornSrc: number;
  reasoningBoundary: number;
  /** Absolute index of the source line, for window-slide eviction. */
  src: number;
  item: Item;
  responseDurationMs?: number;
  /** The delivery identity on the record that produced this row; see
      {@link FeedEntry.submissionDedup}. */
  submissionDedup?: string;
  /** The engine id of the message record that produced this row, whatever
      kind the row has; two records naming one id are one delivery. */
  deliveryId?: string;
}

interface CallRec {
  event: ToolEvent;
  seq: number;
}

/** A line after which the session holds nothing a later line could still
    change or read, so the rows before it do not depend on what follows. */
interface QuietPoint {
  line: number;
  /** Every scalar the later lines read, so two sessions that report the same
      signature at one line parse every following line identically. */
  sig: string;
  boundary: number;
}

/** What a session that parsed an older page hands over at a join point. */
interface HeadState {
  line: number;
  entries: StoredEntry[];
  quiet: QuietPoint[];
  calls: Map<string, CallRec>;
  wakeupCalls: CallRec[];
  reasoningSeqs: Map<string, number>;
  tmsgSeqs: Map<string, number>;
  tmsgKeyBySeq: Map<number, string>;
  agentCalls: Map<string, string>;
  sessionOwners: Map<string, SessionOwner>;
  viewedImagePaths: Map<string, string>;
  copilotViewPaths: Map<string, string>;
  representedExecs: Set<string>;
  schemaLoaderCalls: Set<string>;
  hiddenSvcBySrc: Map<number, number>;
}

/** What a session did with the older pages it was handed. */
export interface FeedJoinStats {
  /** Pages taken by parsing only the page and the seam. */
  joined: number;
  /** Pages that needed the whole window parsed again. */
  rebuilt: number;
  /** Lines parsed for the pages that joined, the page itself included. */
  joinedLines: number;
  /** Lines `quiet` currently holds as join points. */
  points: number;
}

interface FeedSessionInternals {
  stats(): FeedJoinStats;
  /** Parses `lines` from the absolute index `start` and stops at the first of
      the `stops` this session reaches in the same clean state, within `limit`
      lines and `budget` characters past `from`. */
  parseHead(lines: string[], start: number, from: number, limit: number, budget: number, stops: readonly QuietPoint[], seqBase: number): HeadState | null;
}
const sessionInternals = new WeakMap<FeedSession, FeedSessionInternals>();
function sameHistoryItem(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const a = left as Item, b = right as Item;
  if (nativeUserRefs.get(a) !== nativeUserRefs.get(b) || rawUserTexts.get(a) !== rawUserTexts.get(b)
    || assistantEchoTexts.get(a) !== assistantEchoTexts.get(b)
    || sessionOwnership.get(a as ToolEvent) !== sessionOwnership.get(b as ToolEvent)) return false;
  const equal = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => equal(value, b[index]));
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
      && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  };
  return equal(a, b);
}

const codexDiagnostics = new WeakMap<FeedSession, () => CodexHistoryStats>();
class CodexHistoryReservedId extends Error {}

/** Work counters and phase timings; no transcript content leaves the parser. */
export function codexHistoryStats(session: FeedSession): CodexHistoryStats | undefined {
  return codexDiagnostics.get(session)?.();
}

/** Other formats retain their quiet-point join. Codex owns an indexed journal
 * for precisely the loaded window; eviction or a rewrite starts a generation. */
export function createFeedSession(cfg: FeedSessionConfig): FeedSession {
  if (cfg.fmt !== "codex") return createReducerSession(cfg);
  let history = new CodexHistory(sameHistoryItem);
  let reducer: FeedSession | null = null;
  let previous: string[] = [];
  let previousStart = 0;
  let previousEnd = 0;
  let parsedLocale = getLocale();
  const joins = { joined: 0, rebuilt: 0, joinedLines: 0, points: 0 };
  const resets: Record<string, number> = {};
  let reservedIds = false;
  const session: FeedSession = { feed(lines, start, live) {
    const end = start + lines.length;
    let reason: string | undefined;
    const began = performance.now();
    if (reducer) {
      if (getLocale() !== parsedLocale) reason = "configuration";
      else if (end < previousEnd) reason = "truncated";
      else if (start > previousEnd) reason = "gap";
      else if (start > previousStart) reason = "evicted";
      else for (let i = 0; i < previous.length; i += 1) {
        if (previous[i] !== lines[previousStart - start + i]) { reason = "rewritten"; break; }
      }
    }
    const verifyMs = performance.now() - began;
    let countedJoin = false;
    if (!reducer || reason) {
      reservedIds = false;
      if (reason) {
        resets[reason] = (resets[reason] ?? 0) + 1;
        if (start < previousStart) joins.rebuilt += 1;
        history = new CodexHistory(sameHistoryItem);
      }
      reducer = createReducerSession(cfg, history, start > 0);
      parsedLocale = getLocale();
    } else if (start < previousStart && !reservedIds) {
      joins.joined += 1;
      countedJoin = true;
      joins.joinedLines += previousStart - start;
      history.stats.reusedLines += previous.length;
    }
    history.partial(start > 0);
    history.stats.verifyMs += verifyMs;
    let result: FeedSnapshot;
    const wholeReserved = () => {
      resets["reserved-id"] = (resets["reserved-id"] ?? 0) + 1;
      history.stats.rawLines += lines.length;
      const began = performance.now();
      for (const line of lines) history.stats.rawBytes += new TextEncoder().encode(line).length;
      const result = createReducerSession(cfg).feed(lines, start, live);
      history.stats.decodeMs += performance.now() - began;
      return result;
    };
    if (reservedIds && start < previousStart) joins.rebuilt += 1;
    try { result = reservedIds ? wholeReserved() : reducer.feed(lines, start, live); }
    catch (error) {
      if (countedJoin) { joins.joined -= 1; joins.joinedLines -= previousStart - start; }
      if (!reason && start < previousStart) joins.rebuilt += 1;
      history = new CodexHistory(sameHistoryItem);
      if (error instanceof CodexHistoryReservedId) {
        reservedIds = true;
        result = wholeReserved();
      } else {
        resets.invariant = (resets.invariant ?? 0) + 1;
        reducer = createReducerSession(cfg, history, start > 0);
        result = reducer.feed(lines, start, live);
      }
    }
    const copyBegan = performance.now();
    previous = lines.slice();
    history.stats.verifyMs += performance.now() - copyBegan;
    previousStart = start;
    previousEnd = end;
    return result;
  } };
  codexDiagnostics.set(session, () => ({ ...history.diagnostics(), resets: { ...resets } }));
  sessionInternals.set(session, { stats: () => ({ ...joins }), parseHead: () => null });
  return session;
}

/** Counters for tests and measurements; the feed itself never reads them. */
export function feedJoinStats(session: FeedSession): FeedJoinStats {
  return sessionInternals.get(session)!.stats();
}

type CodexUserRefs = HistoryIds;
const appendUserRef = (list: CodexUserRefs | null, id: string): CodexUserRefs => new HistoryIds(id, list);
function userRefIds(list: CodexUserRefs | null): string[] {
  const ids: string[] = [];
  for (let node = list; node; node = node.previous) ids.push(node.id);
  return ids.reverse();
}

/** Coarse time buckets select candidates; the original exact predicate below
 * remains the authority, including legacy synthetic timestamps. A timestamp
 * may participate in both date and synthetic comparisons. */
function codexUserBucketKeys(text: string, ts: unknown): { write: string[]; read: string[] } {
  const stamp = textPart(ts).trim();
  if (!text.trim() || !stamp) return { write: [], read: [] };
  const digest = messageTextDigest(text.trim());
  const exact = JSON.stringify([digest, "exact", stamp]);
  const write = [exact], read = [exact];
  const add = (kind: string, prefix: string, bucket: number) => {
    write.push(JSON.stringify([digest, kind, prefix, bucket]));
    for (const offset of [-1, 0, 1]) read.push(JSON.stringify([digest, kind, prefix, bucket + offset]));
  };
  const date = Date.parse(stamp);
  if (Number.isFinite(date)) add("date", "", Math.floor(date / 1000));
  const match = stamp.match(/^(.*?)(\d+)(?:\.(\d+))?$/);
  if (match) {
    const value = Number(match[2] + "." + (match[3] ?? "0"));
    if (Number.isFinite(value)) add("synthetic", match[1], Math.floor(value));
  }
  return { write, read: [...new Set(read)] };
}

interface PendingCodexUser {
  src: number;
  ts: unknown;
  text: string;
  entrySeqs: number[];
  bucketKeys?: string[];
  structured: boolean;
  /** The delivery identity on the record that opened this row (#1366), when
      it carried one. Two records that name DIFFERENT deliveries are two
      messages however alike their words and their clocks are. */
  dedup?: string;
  /** A later record of the same text at the same instant already replaced
      this row like for like (#1398): the message is real whatever its text
      looks like, and any further echo folds into the same row. */
  echoed?: boolean;
}

type CodexAssistantShape = "event-agent" | "response-assistant";

interface CodexAssistantRecord {
  shape: CodexAssistantShape;
  text: string;
  ts: unknown;
  src: number;
  sourceId?: string;
  firstSeq: number;
  lastSeq: number;
  entrySeqs: number[];
}

function sameCodexTextAtTime(leftTs: unknown, leftText: unknown, rightTs: unknown, rightText: unknown): boolean {
  const leftNormalizedText = textPart(leftText).trim();
  const rightNormalizedText = textPart(rightText).trim();
  if (!leftNormalizedText || leftNormalizedText !== rightNormalizedText) return false;

  const a = textPart(leftTs).trim();
  const b = textPart(rightTs).trim();
  if (!a || !b) return false;
  if (a === b) return true;

  const aTime = Date.parse(a);
  const bTime = Date.parse(b);
  if (Number.isFinite(aTime) && Number.isFinite(bTime)) return Math.abs(aTime - bTime) <= 1_000;

  const synthetic = /^(.*?)(\d+)(?:\.(\d+))?$/;
  const aMatch = a.match(synthetic);
  const bMatch = b.match(synthetic);
  if (!aMatch || !bMatch || aMatch[1] !== bMatch[1]) return false;
  const aValue = Number(aMatch[2] + "." + (aMatch[3] ?? "0"));
  const bValue = Number(bMatch[2] + "." + (bMatch[3] ?? "0"));
  return Math.abs(aValue - bValue) <= 0.01;
}

/* The meta/command user-record classification is shared with turn-duration
   scanning — one contract decides both the feed's system-row rendering and
   which prompts may open a work window (issue #406). */

/**
 * The stateful line-window parser behind a feed pane. All cross-line effects
 * (tool_result attaching to its call, teammate delivery echoes, compaction
 * summaries, prose/echo dedup) mutate copy-on-write: the affected entry gets
 * a new item object while every other entry keeps its identity — that is what
 * lets memoized feed rows skip markdown re-render on every tail tick.
 */
function createReducerSession(cfg: FeedSessionConfig, history: CodexHistory | null = null, partial = false): FeedSession {
  const { showSvc, lineFilter } = cfg;
  const forItems = cfg.items === true;
  const normalize = <T,>(kind: string, input: unknown, compute: () => T): T => history ? history.normalize(kind, input, compute) : compute();
  const readCodexOutput = (input: unknown) => normalize("output", input, () => toolOutput(input));
  const readCodexUser = (input: unknown) => normalize("user", input, () => normalizeCodexUserContent(input));
  const jsonl = cfg.fmt === "claude" || cfg.fmt === "codex" || cfg.fmt === "openclaw" || cfg.fmt === "copilot" || cfg.fmt === "antigravity" || cfg.fmt === "opencode";

  const entries: StoredEntry[] = [];
  const initialFrontier: {
    conversationCwd: string;
    reasoningBoundary: number;
    reasoningTurnId: string;
    execWindow: { id: string; remaining: string[]; seen: Set<string> } | null;
    pendingExecIds: string[];
    execPairingOverflow: boolean;
    codexAssistantRecord: CodexAssistantRecord | null;
    codexCompacted: { src: number } | null;
    turnStartedAt: number | null;
    turnHasStart: boolean;
    turnStartedSrc: number | null;
    turnOpen: boolean;
    turnResponseSeq: number | null;
    turnFailed: boolean;
    failedResponseSeq: number | null;
    latestTurnTimestamp: number | null;
    unstructuredUsers: CodexUserRefs | null;
  } = {
    conversationCwd: cfg.cwd ?? "", reasoningBoundary: 0, reasoningTurnId: "",
    execWindow: null, pendingExecIds: [], execPairingOverflow: false,
    codexAssistantRecord: null, codexCompacted: null,
    turnStartedAt: null, turnHasStart: false, turnStartedSrc: null, turnOpen: false,
    turnResponseSeq: null, turnFailed: false, failedResponseSeq: null,
    latestTurnTimestamp: null, unstructuredUsers: null,
  };
  const frontier = history?.fields("frontier", initialFrontier, {
    execWindow: value => value && ({ ...value, remaining: value.remaining.slice(), seen: new Set(value.seen) }),
  }) ?? initialFrontier;
  const pendingExecMap = history?.map<true>("pending-exec");
  const pendingExecs = pendingExecMap ? {
    has: (id: string) => pendingExecMap.has(id),
    get size() { return frontier.pendingExecIds.length; },
    add: (id: string) => {
      if (pendingExecMap.has(id)) return;
      pendingExecMap.set(id, true);
      frontier.pendingExecIds = [...frontier.pendingExecIds, id];
    },
    delete: (id: string) => {
      if (!pendingExecMap.has(id)) return false;
      pendingExecMap.delete(id);
      frontier.pendingExecIds = frontier.pendingExecIds.filter(key => key !== id);
      return true;
    },
    clear: () => {
      for (const id of frontier.pendingExecIds) pendingExecMap.delete(id);
      frontier.pendingExecIds = [];
    },
    [Symbol.iterator]: () => frontier.pendingExecIds[Symbol.iterator](),
  } : new Set<string>();
  const execResults = history?.map<true>("exec-result");
  const execChildren = history?.map<true>("exec-child");
  const setExecWindow = (next: typeof initialFrontier.execWindow) => {
    const previous = frontier.execWindow;
    if (previous) {
      execResults?.delete(previous.id);
      for (const id of previous.seen) execChildren?.delete(id);
    }
    frontier.execWindow = next;
    if (next) {
      execResults?.set(next.id, true);
      for (const id of next.seen) execChildren?.set(id, true);
    }
  };
  const isExecResult = (id: string) => execResults ? execResults.has(id) : frontier.execWindow?.id === id;
  const isExecChild = (id: string) => execChildren ? execChildren.has(id) : frontier.execWindow?.seen.has(id) === true;
  const storedRows = history?.map<StoredEntry>("row");
  const emittedThisRecord: number[] = [];
  const nextPushSeq = () => history ? history.rowId() : pushSeq;

  const reasoningSeqs = history?.map<number>("reasoning") ?? new Map<string, number>();
  const calls = history?.map<CallRec>("call", value => value && ({ ...value })) ?? new Map<string, CallRec>();
  // CLI 0.155 emits exec-* concrete operations between a wrapper and its result.
  // No parent ID exists: only one unambiguous interval may claim children.

  const representedExecMap = history?.map<true>("represented");
  const representedExecs = representedExecMap ? {
    has: (id: string) => representedExecMap.has(id),
    add: (id: string) => representedExecMap.set(id, true),
    delete: (id: string) => representedExecMap.delete(id),
    clear: () => representedExecMap.clear(),
    [Symbol.iterator]: () => representedExecMap.keys(),
  } : new Set<string>();
  /* The file a Codex `view_image` call opened, by call id, from its
     `view_image_tool_call` event (#2075). The output's inline picture wins;
     the path is drawn only when the output carried none. */
  const viewedImagePaths = history?.map<string>("image") ?? new Map<string, string>();
  /* Copilot writes a picture's bytes once, as a `session.binary_asset` record
     ahead of the tool completion that references it by id (#2075). Bounded:
     the completion follows its asset within a few records. */
  const copilotAssets = new Map<string, { src: number; block: ToolOutputBlock }>();
  const copilotViewPaths = new Map<string, string>();
  const agentCalls = history?.map<string>("agent") ?? new Map<string, string>();
  // Private tokens intern a raw session for the entire reducer generation.
  // Earlier observations adopt the token already held by retained rows.
  const sessionOwners = new Map<string, SessionOwner>();
  const sessionIdentity = (value: unknown): { label?: string; owner: SessionOwner } | undefined => {
    const raw = rawSessionId(value);
    if (raw === undefined) return undefined;
    let owner = sessionOwners.get(raw);
    if (owner === undefined) {
      owner = {};
      sessionOwners.set(raw, owner);
    }
    return { label: sessionLabel(raw), owner };
  };
  const sessionFromArgs = (args: Record<string, unknown>) => sessionIdentity(args.session_id ?? args.cell_id);
  /* Outgoing teammate messages awaiting their delivery echo, by tool_use id;
     the reverse map exists only so window-slide eviction can prune. */
  const tmsgSeqs = new Map<string, number>();
  const tmsgKeyBySeq = new Map<number, string>();
  /* Hidden service rows are counted, not stored; per-line counts let the
     total shrink when their source lines slide out of the window. */
  const hiddenSvcBySrc = new Map<number, number>();
  const hiddenCodexServices = history?.map<number>("service");
  let hiddenServiceCount = 0;
  let pushSeq = 0;
  let curSrc = 0;
  let nativeRecordKey: string | undefined;
  /** The engine id of the Claude message record being rendered, stamped on
      every row its text and pictures push. */
  let recordDeliveryId: string | undefined;
  /** Absolute index just past the last consumed line; null before first feed. */
  let consumedEnd: number | null = null;
  /** Window start of the previous feed — a start that moved backwards means
      prepended history, which a sequential parser cannot resume across. */
  let lastStart = -Infinity;
  /** The last line consumed, so a rewritten window of equal length is caught. */
  let lastConsumedLine: string | undefined;
  /* Dedup/marker state remembers the source line it came from: when that line
     slides out of the window the state clears, matching what a re-parse of
     the shortened window would know. */

  /* A user turn is recorded as a user response item immediately followed by
     its echo — the legacy user_message event, or since Codex 0.151 the thread
     lifecycle's item_completed UserMessage envelope (#1398). The echo owns the
     logical turn, while this provisional record keeps a live tail visible until
     it arrives and absorbs every further echo of the same message. */
  const pendingUsersById = history?.map<PendingCodexUser>("user", candidate => candidate && ({ ...candidate, entrySeqs: candidate.entrySeqs.slice() }))
    ?? new Map<string, PendingCodexUser>();
  const pendingUserBuckets = history?.map<CodexUserRefs | null>("user-bucket") ?? new Map<string, CodexUserRefs | null>();

  /* The provider·model pair the last real OpenClaw assistant record ran on,
     with the source line it came from. A change emits one service row; the
     first pair a window sees is its baseline and announces nothing. */
  let openclawModel: { pair: string; src: number } | null = null;
  /* For each emitted model-change row, the line that established the pair it
     changed FROM. Once that line slides out of the window, a fresh parse of the
     shortened window would read the new pair as its baseline and emit no row,
     so the window is re-parsed whole instead of keeping a row nothing justifies. */
  let openclawModelBoundaries: number[] = [];
  let plainBlock: { lines: string[]; src: number } | null = null;
  let lastPlainCall: CallRec | null = null;
  /* Every ScheduleWakeup call, in transcript order. The active wakeup is the
     newest non-failed one; all earlier valid wakeups are superseded and failed
     calls stay inactive — recomputed whenever a wakeup is added or a call's
     result marks it failed (issue #161 §2 + review). */
  const wakeupCalls: CallRec[] = [];
  /* Snapshot cache + fold-group identity reuse across re-feeds. */
  let prevGroups = new Map<number, CmdGroupItem>();
  let snapshot: FeedSnapshot | null = null;
  let snapshotLive: boolean | null = null;
  let projectedRevision = -1;

  const entryIndex = (seq: number): number => history ? seq : (entries.length ? seq - entries[0].seq : -1);
  const entryAt = (idx: number): StoredEntry => storedRows ? storedRows.get(String(idx))! : entries[idx];
  const hasEntry = (idx: number) => history ? storedRows!.has(String(idx)) : idx >= 0 && idx < entries.length;

  /* Join points for older history (see `feed`). A line is recorded when the
     session ends it holding no open turn, text block, echo or call; a later
     line that rewrites an entry born at or before a recorded line retires
     every such point from that line on, because the entry would then differ
     from what a parse stopped there produced. Ascending by line. */
  const quiet: QuietPoint[] = [];
  const retireQuietFrom = (line: number) => {
    while (quiet.length && quiet[quiet.length - 1].line >= line) quiet.pop();
  };
  /** Every rewrite of an existing entry goes through here. */
  const setEntry = (idx: number, next: StoredEntry) => {
    if (storedRows) { storedRows.set(String(idx), next); snapshot = null; return; }
    if (curSrc > entries[idx].bornSrc) retireQuietFrom(entries[idx].bornSrc);
    entries[idx] = next;
  };

  /* Context tokens per tool call (docs/design/tool-call-tokens.md): the ledger
     settles each value once, when a result attaches (estimate) or when the next
     response's usage lands (measured / shared), and this patch is the only way
     it reaches a row. A measured or shared value is never replaced by an
     estimate, and an unchanged value changes no identity. */
  const ledger = createContextLedger(feedEngine(cfg.engine), (id, value) => {
    const callRec = calls.get(id);
    if (!callRec) return;
    const held = callRec.event.contextTokens;
    if (held) {
      if (held.basis !== "estimate" && value.basis === "estimate") return;
      if (held.n === value.n && held.basis === value.basis && held.round?.total === value.round?.total && held.round?.calls === value.round?.calls) return;
    }
    const event = retainSessionOwner({ ...callRec.event, contextTokens: value }, sessionOwnership.get(callRec.event));
    callRec.event = event;
    const idx = entryIndex(callRec.seq);
    if (hasEntry(idx) && entryAt(idx).item.kind === "tool") {
      setEntry(idx, { ...entryAt(idx), item: event });
      snapshot = null;
    }
  }, (id) => calls.has(id), history ?? undefined);
  if (history) ledger.reset(partial);

  const push = (item: Item, submissionDedup?: string): number => {
    if (nativeRecordKey && (item.kind === "user" || item.kind === "tmsg")) nativeUserRefs.set(item, nativeRecordKey);
    const seq = nextPushSeq();
    const entry = { seq, bornSrc: curSrc, src: curSrc, reasoningBoundary: frontier.reasoningBoundary, item,
      ...(submissionDedup ? { submissionDedup } : {}), ...(recordDeliveryId ? { deliveryId: recordDeliveryId } : {}) };
    if (storedRows) { storedRows.set(String(seq), entry); history!.emitted(); }
    else { entries.push(entry); pushSeq += 1; }
    emittedThisRecord.push(seq);
    snapshot = null;
    return seq;
  };

  const setResponseDuration = (seq: number, durationMs: number | undefined) => {
    const idx = entryIndex(seq);
    if (!hasEntry(idx)) return;
    const entry = entryAt(idx);
    if (durationMs === undefined) {
      if (entry.responseDurationMs === undefined) return;
      const { responseDurationMs: _removed, ...rest } = entry;
      setEntry(idx, rest);
    } else {
      setEntry(idx, { ...entry, responseDurationMs: durationMs });
    }
    snapshot = null;
  };

  const finishTurn = (failed: boolean) => {
    if (frontier.turnOpen && frontier.turnStartedAt !== null && frontier.turnResponseSeq !== null) {
      const endedAt = Math.max(frontier.latestTurnTimestamp ?? frontier.turnStartedAt, frontier.turnStartedAt);
      setResponseDuration(frontier.turnResponseSeq, endedAt - frontier.turnStartedAt);
      frontier.failedResponseSeq = failed ? frontier.turnResponseSeq : null;
    } else {
      frontier.failedResponseSeq = null;
    }
    frontier.turnOpen = false;
    frontier.turnFailed = failed;
  };

  const beginTurn = (timestampMs: number | null) => {
    if (!frontier.turnOpen || !frontier.turnHasStart) {
      frontier.turnStartedAt = timestampMs;
      frontier.turnHasStart = timestampMs !== null;
      frontier.turnStartedSrc = curSrc;
      frontier.turnResponseSeq = null;
      frontier.turnFailed = false;
      frontier.failedResponseSeq = null;
    }
    frontier.turnOpen = true;
  };

  const recoverFailedTurn = () => {
    if (!frontier.turnFailed) return;
    if (frontier.failedResponseSeq !== null) {
      setResponseDuration(frontier.failedResponseSeq, undefined);
      frontier.turnResponseSeq = frontier.failedResponseSeq;
    }
    frontier.failedResponseSeq = null;
    frontier.turnFailed = false;
    frontier.turnOpen = true;
  };

  const pushBlobIfHuge = (text: string, sourceId?: string): boolean => {
    if (!looksLikeBlob(text)) return false;
    const item: Item = {
      kind: "blob",
      bytes: text.length,
      text: redactSecrets(text).slice(0, BLOB_KEEP),
      ...(sourceId ? { sourceId } : {}),
    };
    // Private matching metadata never becomes the blob's displayed payload.
    if (item.text !== text) assistantEchoTexts.set(item, text);
    push(item);
    return true;
  };
  const pushImage = (block: Record<string, unknown>, fileWrap: Record<string, unknown>, own = false) => {
    const source = rec(block.source);
    const data = textPart(source.data) || textPart(fileWrap.base64);
    if (!data) return;
    const mt = textPart(source.media_type) || textPart(fileWrap.type);
    const media = mt.startsWith("image/") ? mt : "image/png";
    const dims = rec(fileWrap.dimensions);
    push({
      kind: "image",
      media,
      data,
      w: num(dims.originalWidth),
      h: num(dims.originalHeight),
      bytes: num(fileWrap.originalSize),
      ...(own ? { own: true as const } : {}),
    });
  };
  /* Recognises a Codex review verdict/findings block and any <oai-mem-citation>
     block inside `text`, rendering them as structured cards. Runs for both the
     codex feed and quoted review text inside a claude transcript. Non-structured
     segments are handed back through `fallback` so callers keep their own bubble
     style (prose vs user). Returns true when at least one card was produced.
     `emit` defaults to the session store; the pending-plain-block preview passes
     a transient collector instead. */
  const pushStructured = (
    ts: unknown,
    text: string,
    fallback: (segment: string) => void,
    emit: (item: Item) => void = push,
    sourceId?: string,
  ): boolean => {
    const emitOwned = (item: ReviewCardItem | MemCitationItem, fullText: string) => {
      const owned = sourceId ? { ...item, sourceId } : item;
      if (owned.raw !== fullText) assistantEchoTexts.set(owned, fullText);
      emit(owned);
    };
    MEM_CITATION_RE.lastIndex = 0;
    const hasCitation = MEM_CITATION_RE.test(text);
    MEM_CITATION_RE.lastIndex = 0;
    if (!hasCitation) {
      const review = parseReview(text.trim(), ts);
      if (!review) return false;
      emitOwned(review, text.trim());
      return true;
    }
    let handled = false;
    let last = 0;
    const pushTextPart = (part: string) => {
      const trimmed = part.trim();
      if (!trimmed) return;
      const review = parseReview(trimmed, ts);
      if (review) {
        emitOwned(review, trimmed);
        handled = true;
      } else {
        fallback(trimmed);
      }
    };
    for (const match of text.matchAll(MEM_CITATION_RE)) {
      const whole = match[0];
      const index = match.index ?? 0;
      pushTextPart(text.slice(last, index));
      emitOwned(parseMemCitation(whole, match[1] ?? "", match[2] ?? ""), whole);
      handled = true;
      last = index + whole.length;
    }
    pushTextPart(text.slice(last));
    return handled;
  };
  /* Teammate message bodies can quote <oai-mem-citation> XML; keep the card body
     clean and render the citations as their own chips right after it. */
  const splitCitations = (text: string): { cleaned: string; cites: MemCitationItem[] } => {
    const cites: MemCitationItem[] = [];
    MEM_CITATION_RE.lastIndex = 0;
    const cleaned = text
      .replace(MEM_CITATION_RE, (whole, entries: string, ids: string) => {
        cites.push(parseMemCitation(whole, entries, ids));
        return "";
      })
      .trim();
    return { cleaned, cites };
  };
  const addProse = (
    ts: unknown,
    text: string,
    sourceId?: string,
  ): { firstSeq: number; lastSeq: number; entrySeqs: number[] } | null => {
    if (!text.trim()) return null;
    const emittedFrom = emittedThisRecord.length;
    const firstSeq = nextPushSeq();
    const remember = (emitted: { firstSeq: number; lastSeq: number; entrySeqs: number[] }) => {
      if (frontier.turnOpen) frontier.turnResponseSeq = emitted.lastSeq;
      return emitted;
    };
    if (pushBlobIfHuge(text, sourceId)) return remember({ firstSeq, lastSeq: emittedThisRecord.at(-1)!, entrySeqs: emittedThisRecord.slice(emittedFrom) });
    const engine = feedEngine(cfg.engine);
    if (pushStructured(ts, text, (segment) => push({
      kind: "prose",
      ts,
      text: segment,
      engine,
      ...(sourceId ? { sourceId } : {}),
    }), push, sourceId)) {
      return remember({ firstSeq, lastSeq: emittedThisRecord.at(-1)!, entrySeqs: emittedThisRecord.slice(emittedFrom) });
    }
    push({ kind: "prose", ts, text, engine, ...(sourceId ? { sourceId } : {}) });
    return remember({ firstSeq, lastSeq: emittedThisRecord.at(-1)!, entrySeqs: emittedThisRecord.slice(emittedFrom) });
  };
  const addCodexAssistant = (
    shape: CodexAssistantShape,
    ts: unknown,
    text: string,
    sourceId?: string,
  ) => {
    const normalizedText = text.trim();
    const candidate = frontier.codexAssistantRecord;
    const sameSource = Boolean(sourceId && candidate?.sourceId === sourceId);
    const sameSourcePrefix = Boolean(
      sameSource && candidate && (normalizedText.startsWith(candidate.text) || candidate.text.startsWith(normalizedText)),
    );
    if (
      candidate &&
      candidate.shape !== shape &&
      candidate.src === curSrc - 1 &&
      (sameSourcePrefix || (
        candidate.text === normalizedText &&
        sameCodexTextAtTime(candidate.ts, candidate.text, ts, normalizedText)
      ))
    ) {
      const eventTimestamp = shape === "event-agent" ? ts : candidate.shape === "event-agent" ? candidate.ts : ts;
      for (const seq of candidate.entrySeqs) {
        const idx = entryIndex(seq);
        if (!hasEntry(idx)) continue;
        const entry = entryAt(idx);
        const item = entry.item;
        setEntry(idx, {
          ...entry,
          src: curSrc,
          item: item.kind === "prose"
            ? { ...item, ts: eventTimestamp, ...(sourceId ? { sourceId } : {}) }
            : item.kind === "review"
              ? { ...item, ts: eventTimestamp, ...(sourceId ? { sourceId } : {}) }
              : item.kind === "mem-citation" || item.kind === "blob"
                ? { ...item, ...(sourceId ? { sourceId } : {}) }
                : item,
        });
        const fullText = assistantEchoTexts.get(item);
        if (fullText !== undefined) assistantEchoTexts.set(entryAt(idx).item, fullText);
      }
      /* Current envelopes can finish with the visible answer while the adjacent
         response mirror appends a structured citation block under the same id.
         Keep the envelope's chronological slot and add only that suffix. */
      if (sameSource && normalizedText.startsWith(candidate.text)) {
        const suffix = normalizedText.slice(candidate.text.length).trim();
        if (suffix) addProse(ts, suffix, sourceId);
      }
      frontier.codexAssistantRecord = null;
      snapshot = null;
      return;
    }
    const emitted = addProse(ts, text, sourceId);
    frontier.codexAssistantRecord = emitted
      ? { shape, text: normalizedText, ts, src: curSrc, ...(sourceId ? { sourceId } : {}), firstSeq: emitted.firstSeq, lastSeq: emitted.lastSeq, entrySeqs: emitted.entrySeqs }
      : null;
  };
  /* One redaction/cap funnel for every tool event: the summary and chips are
     already redacted by summarizeTool, the diff by diff.ts; the full command is
     redacted and bounded here. No call site may build a ToolEvent by hand. */
  const newToolEvent = (opts: {
    ts: unknown;
    id: string;
    tool: string;
    args?: Record<string, unknown>;
    engine: FeedEngine;
    command?: string;
    diff?: DiffModel;
    lang?: string | null;
    summary?: string;
    wakeup?: WakeupEventInfo;
    mcp?: ViewerMcpCall;
  }): ToolEvent => {
    const args = opts.args ?? {};
    const family = familyOf(opts.tool);
    const diff = opts.diff ?? (family === "edit" || family === "write" ? normalize("edit", [opts.tool, args], () => normalizeEdit(opts.tool, args)) : undefined);
    /* Conversation items are titled from `facts`, so no line is composed here. */
    const s = forItems ? { family: opts.tool === "write_stdin" || opts.tool === "wait" ? "shell" as const : family, icon: "tool" as const, summary: "", chips: NO_CHIPS }
      : normalize("tool-summary", [opts.tool, args, opts.engine, diff], () => summarizeTool(opts.tool, args, opts.engine, diff));
    const body: ToolBody | undefined = diff && diff.files.length ? { type: "diff", files: diff.files, filesTruncated: diff.filesTruncated } : undefined;
    const command = opts.command !== undefined ? normalize("command", opts.command, () => redactSecrets(opts.command!).slice(0, COMMAND_MAX)) : undefined;
    const summary = opts.summary !== undefined && !forItems ? redactSecrets(opts.summary).replace(/\s+/g, " ").trim().slice(0, 160) : s.summary;
    /* A bare poll carries no keystrokes: every `wait`, and a `write_stdin` whose
       `chars` payload is the deliberately empty string (issue #497 / #141). */
    const poll = opts.tool === "wait" || (opts.tool === "write_stdin" && !(typeof args.chars === "string" && args.chars.length > 0));
    const session = s.family === "shell" ? sessionFromArgs(args) : undefined;
    const event: ToolEvent = {
      kind: "tool",
      id: opts.id,
      ts: opts.ts,
      srcCall: curSrc,
      family: s.family,
      tool: opts.tool,
      icon: s.icon,
      summary,
      chips: s.chips,
      body,
      lang: opts.lang,
      command,
      status: "run",
      statusLabel: tr("render.executing"),
      outputPreview: "",
      outputTruncated: false,
      ...(s.family === "shell" ? (() => {
        const cwd = cwdOf(args, command);
        return { ...(cwd && cwd !== frontier.conversationCwd ? { cwd } : {}), ...(session?.label !== undefined ? { session: session.label } : {}) };
      })() : {}),
      ...(poll ? { poll: true } : {}),
      /* An edit/write card opens its structured diff inline by default — a
         compact preview of the first lines, with a toggle for the rest — so the
         change is visible without a click (issue #90). */
      open: Boolean(body),
      ...(opts.wakeup ? { wakeup: opts.wakeup } : {}),
      ...(opts.mcp ? { mcp: {
        ...opts.mcp,
        args: boundedMcpRecord(opts.mcp.args),
        result: opts.mcp.result ? boundedMcpRecord(opts.mcp.result) : null,
      } } : {}),
      ...(forItems ? { facts: (cfg.fmt === "codex" ? codexCall : claudeCall)(opts.tool, args, diff) } : {}),
    };
    return retainSessionOwner(event, session?.owner);
  };
  const registerCall = (event: ToolEvent): CallRec => {
    const seq = push(event);
    const rec: CallRec = { event, seq };
    calls.set(event.id, rec);
    return rec;
  };
  /* Rewrites a wakeup event copy-on-write (same one-row-changes-identity pattern
     as attach): used to update supersede/fail flags and to fill a fire time once
     the tool_result arrives. */
  const patchWakeupEvent = (callRec: CallRec, wakeup: WakeupEventInfo) => {
    const event: ToolEvent = { ...callRec.event, wakeup };
    callRec.event = event;
    const idx = entryIndex(callRec.seq);
    if (hasEntry(idx) && entryAt(idx).item.kind === "tool") {
      /* Supersession is derived from the whole wakeup set, and a joined older
         page recomputes it, so this write does not retire any join point. */
      entries[idx] = { ...entryAt(idx), item: event };
      snapshot = null;
    }
  };
  /* The active wakeup is the newest one whose call did not fail; every earlier
     valid wakeup is superseded, and a failed call is neither active nor a
     supersessor. Recomputed whenever the set changes (a new call, or a result
     that marks a call failed). */
  const recomputeWakeupStates = () => {
    let activeSeq: number | null = null;
    for (let i = wakeupCalls.length - 1; i >= 0; i -= 1) {
      const w = wakeupCalls[i].event.wakeup;
      if (w && !w.failed) { activeSeq = wakeupCalls[i].seq; break; }
    }
    for (const callRec of wakeupCalls) {
      const w = callRec.event.wakeup;
      if (!w) continue;
      const superseded = !w.failed && callRec.seq !== activeSeq;
      if (w.superseded !== superseded) patchWakeupEvent(callRec, { ...w, superseded });
    }
  };
  /* Redacts and bounds a wakeup's reason/prompt at the card boundary, the same
     funnel every other tool field passes through (issue #161 review). */
  const safeWakeup = (info: WakeupInfo): WakeupInfo => ({
    ...info,
    reason: redactSecrets(info.reason).slice(0, WAKEUP_REASON_MAX),
    "prompt": redactSecrets(info.prompt).slice(0, WAKEUP_PROMPT_MAX),
  });
  /* A ScheduleWakeup call → a wakeup event, provisionally active until its
     result attaches. Supersession is recomputed across all wakeups so a later
     failed call cannot bump a still-valid earlier one. */
  const addWakeup = (ts: unknown, id: string, input: Record<string, unknown>): CallRec => {
    const tsMs = typeof ts === "string" || typeof ts === "number" ? Date.parse(String(ts)) : NaN;
    const info = safeWakeup(parseScheduleWakeup(input, Number.isFinite(tsMs) ? tsMs : null));
    const event = newToolEvent({ ts, id, tool: "ScheduleWakeup", args: input, engine: "claude", wakeup: { ...info, superseded: false, failed: false } });
    const rec = registerCall(event);
    wakeupCalls.push(rec);
    recomputeWakeupStates();
    return rec;
  };
  /* A shell command from any engine. `callId` is absent for plain job logs, so
     a synthetic id keeps the row addressable (and the last one attachable). */
  const addShell = (ts: unknown, command: string, callId?: string, tool = "Bash", extraArgs?: Record<string, unknown>): ToolEvent => {
    const id = callId || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
    const engine = feedEngine(cfg.engine);
    const event = newToolEvent({ ts, id, tool, args: { ...extraArgs, command }, engine, command });
    const rec = registerCall(event);
    if (!callId) lastPlainCall = rec;
    return event;
  };
  /* apply_patch (either the function_call or the custom_tool_call shape) → a
     diff tool event. Registered so a later output record can attach. */
  const addPatch = (ts: unknown, patchText: string, callId?: string): ToolEvent => {
    const id = callId || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
    const event = newToolEvent({ ts, id, tool: "apply_patch", args: { input: patchText }, engine: "codex", diff: normalize("patch", patchText, () => diffFromApplyPatch(patchText)) });
    registerCall(event);
    return event;
  };
  /* A Codex custom tool call (both the custom_tool_call and the function_call
     "exec" shapes). Orchestration records (`functions.exec` driving tools.*)
     get their meaningful outer summary and structured nested children. */
  const emitCustomTool = (ts: unknown, name: string, input: string, callId?: string): ToolEvent => {
    const id = callId || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
    const orch = normalize("orchestration", input, () => parseOrchestration(input));
    const methods: string[] = [];
    for (const match of input.slice(0, EXEC_PAIR_SOURCE_MAX).matchAll(new RegExp(ORCH_CALL_RE.source, "g"))) {
      methods.push(match[1]);
      if (methods.length > ORCH_MAX_CALLS) break;
    }
    if (name === "exec" || name === "functions.exec") {
      // A full set disables pairing until a turn boundary; never guess after
      // dropping an unresolved owner just to admit another wrapper.
      if (pendingExecs.size < ORCH_MAX_CALLS) pendingExecs.add(id);
      else frontier.execPairingOverflow = true;
    }
    setExecWindow(!frontier.execPairingOverflow && pendingExecs.size === 1 && pendingExecs.has(id) && methods.length > 0 && methods.length <= ORCH_MAX_CALLS
      && input.length <= EXEC_PAIR_SOURCE_MAX ? { id, remaining: methods, seen: new Set() } : null);
    const direct = orch?.directInteractive;
    const base = newToolEvent({ ts, id, tool: direct?.tool ?? name, args: direct?.args ?? { input }, engine: "codex", diff: orch?.diff });
    const viewedPaths = normalize("viewed-paths", input, () => viewedImagePathsOf(input.slice(0, EXEC_PAIR_SOURCE_MAX)));
    const event = orch
      ? retainSessionOwner({ ...base, ...orch.overlay, ...(orch.body ? { orchestration: orch.body } : {}), ...(viewedPaths.length ? { viewedPaths } : {}) }, sessionOwnership.get(base))
      : base;
    registerCall(event);
    return event;
  };
  /* Attaches a result copy-on-write: the record gets a fresh ToolEvent and the
     owning entry a fresh item, so exactly one row changes identity. */
  const attach = (callRec: CallRec | undefined, output: string, errFlag?: boolean, rawSession?: string, resultTs?: unknown, blocks?: ToolOutputBlock[], measure?: { chars: number; rasters: number }) => {
    if (!callRec) {
      /* A result whose call this window never saw may belong to a call in an
         older page, so no earlier line is a join point. */
      quiet.length = 0;
      return null;
    }
    const code = output.match(/exited with code (\d+)/)?.[1];
    /* Codex interactive-shell wall time, read before the preamble is stripped, so
       an empty `wait` can render a compact "waiting Ns" line (issue #141). Matches
       both `Wall time: 30 seconds` and the bare `Wall time 10.0 seconds` wrapper. */
    const wallSeconds = output.match(/Wall time:?\s*([\d.]+)\s*seconds?/i)?.[1];
    /* Codex wraps custom-tool AND interactive-shell (wait / write_stdin) results
       in a metadata preamble whose lines vary by tool and version:
         Chunk ID: …             Script completed
         Wall time[:] N seconds  Script running with cell ID N
         Original token count: … Process running with session ID N
         Output:                 Process exited with code N
       Strip the contiguous leading block of those lines, decode the payload (real
       newlines, ANSI removed — issue #141), and treat a bare `{}` (a script that
       returned nothing) as no output (issue #90). */
    const body = normalize("clean-output", output, () => cleanOutputText(output, true));
    const isErr = errFlag === true || (code !== undefined && code !== "0");
    const prev = callRec.event;
    const cancelled = forItems && isErr && CALL_CANCELLED_RE.test(body);
    /* An empty codex wait/stdin chunk collapses to "waiting Ns" rather than an
       "ok" with a signal-free block (issue #141 §4). */
    const idleWait = !body && (prev.tool === "wait" || prev.tool === "write_stdin") && wallSeconds !== undefined;
    /* Split an explicitly delimited stderr tail off the stdout head so the two
       streams get their own disclosures (issue #475). No marker → all stdout. */
    let stdoutBody = body;
    let stderrBody = "";
    /* Only a shell exec has a stderr stream; a Read/Edit result is file text, so
       a `stderr:` line inside it must never be mistaken for a delimiter. */
    const mark = prev.family === "shell" ? body.match(STDERR_MARKER) : null;
    if (mark && mark.index !== undefined) {
      stdoutBody = body.slice(0, mark.index).replace(/\n+$/, "");
      stderrBody = body.slice(mark.index + mark[0].length).replace(/^\n+/, "");
    }
    let outputPreview = prev.outputPreview;
    let outputTruncated = prev.outputTruncated;
    if (stdoutBody) {
      const limit = isErr ? OUTPUT_ERR_MAX : OUTPUT_OK_MAX;
      const combined = (prev.outputPreview + "\n" + normalize("stdout", stdoutBody, () => redactSecrets(stdoutBody))).trim();
      outputTruncated = prev.outputTruncated || combined.length > limit;
      outputPreview = combined.slice(-limit);
    }
    /* #1498: a result that carried pictures keeps them as ordered blocks
       beside the flattened preview. Each text block gets the preview's own
       decode, wrapper strip (leading block only), redaction and cap; what
       earlier polls of the same call already showed stays ahead of them. */
    let outputBlocks = prev.outputBlocks;
    if (blocks?.some((block) => block.type === "image")) {
      const limit = isErr ? OUTPUT_ERR_MAX : OUTPUT_OK_MAX;
      const carried: ToolOutputBlock[] = prev.outputBlocks ?? (prev.outputPreview ? [{ type: "text", text: prev.outputPreview }] : []);
      const fresh: ToolOutputBlock[] = [];
      blocks.forEach((block, index) => {
        if (block.type === "image") {
          fresh.push(block);
          return;
        }
        const text = redactSecrets(cleanOutputText(block.text, index === 0)).slice(-limit);
        if (text) fresh.push({ type: "text", text });
      });
      outputBlocks = mergeTextBlocks([...carried, ...fresh]);
    }
    let stderr = prev.stderr;
    let stderrTruncated = prev.stderrTruncated;
    if (stderrBody) {
      const combined = ((prev.stderr ?? "") + "\n" + normalize("stderr", stderrBody, () => redactSecrets(stderrBody))).trim();
      stderrTruncated = (prev.stderrTruncated ?? false) || combined.length > OUTPUT_ERR_MAX;
      stderr = combined.slice(-OUTPUT_ERR_MAX);
    }
    const exitCode = code !== undefined ? Number(code) : prev.exitCode;
    const transcriptDurationMs = elapsedDurationMs(prev.ts, resultTs) ?? undefined;
    const wrapperDurationMs = wallSeconds !== undefined ? Math.round(Number(wallSeconds) * 1000) : undefined;
    const durationMs = transcriptDurationMs ?? wrapperDurationMs ?? prev.durationMs;
    /* The exec that opened the session reports it in its result preamble; a
       follow-up already carries its session from its args, so keep that. */
    const detectedSession = prev.family === "shell" ? sessionIdentity(rawSession ?? output.match(SESSION_RESULT_RE)?.[1]) : undefined;
    const session = prev.session ?? detectedSession?.label;
    const sessionOwner = sessionOwnership.get(prev) ?? detectedSession?.owner;
    const startMs = timestampMilliseconds(prev.ts);
    const resultMs = timestampMilliseconds(resultTs);
    const endTs = resultMs !== null
      ? resultTs
      : durationMs !== undefined && startMs !== null
        ? new Date(startMs + durationMs).toISOString()
        : prev.endTs;
    /* A wakeup's result carries the RESOLVED schedule (issue #161): on success
       refine the fire time from it (it overrides the requested delay); on error
       the call is rejected — mark it failed so it never counts down and never
       keeps the previous valid wakeup superseded (issue #161 review). */
    let wakeup = prev.wakeup;
    const mcpResult = normalize("mcp-result", body, () => jsonRecord(body));
    const mcp = prev.mcp
      ? { ...prev.mcp, result: mcpResult ? boundedMcpRecord(mcpResult) : prev.mcp.result }
      : undefined;
    if (wakeup) {
      if (isErr) {
        wakeup = { ...wakeup, failed: true };
      } else if (body) {
        const tsMs = typeof prev.ts === "string" || typeof prev.ts === "number" ? Date.parse(String(prev.ts)) : NaN;
        const refined = safeWakeup(refineWakeupFromResult(wakeup, Number.isFinite(tsMs) ? tsMs : null, body));
        wakeup = { ...refined, superseded: wakeup.superseded, failed: false };
      }
    }
    const event = retainSessionOwner({
      ...prev,
      status: isErr ? "err" : "ok",
      statusLabel: isErr
        ? (code && code !== "0" ? "exit " + code : tr("render.error"))
        : idleWait
          ? tr("tools.waitingSeconds", { n: Math.round(Number(wallSeconds)) })
          : "ok",
      /* A picture is drawn on the line itself, outside the body (#2075), so a
         result that carried one no longer opens the body to show it. */
      open: prev.open || isErr,
      srcResult: curSrc,
      outputPreview,
      outputTruncated,
      ...(outputBlocks !== undefined ? { outputBlocks } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(endTs !== undefined ? { endTs } : {}),
      ...(stderr !== undefined ? { stderr } : {}),
      ...(stderrTruncated !== undefined ? { stderrTruncated } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(wakeup ? { wakeup } : {}),
      ...(mcp ? { mcp } : {}),
      ...(cancelled ? { cancelled: true as const } : {}),
    }, sessionOwner);
    callRec.event = event;
    const idx = entryIndex(callRec.seq);
    if (hasEntry(idx)) {
      const old = entryAt(idx).item;
      if (old.kind === "tool") {
        setEntry(idx, { ...entryAt(idx), item: event });
        snapshot = null;
      }
    }
    /* A wakeup that just failed no longer supersedes the prior valid one — its
       result changed the active/superseded assignment across the set. */
    if (wakeup && wakeup.failed) recomputeWakeupStates();
    /* An operation the open exec window claimed is sized but shows no estimate
       of its own: the outer exec either stays visible and carries the number,
       or is represented by these rows and splits its value over them (§3.4). */
    if (measure) ledger.result(event.id, measure.chars, measure.rasters, isExecChild(event.id));
    return event;
  };
  /* A batch of Viewer calls the script abandoned part way. Each call it never
     finished becomes a named failed row, the script's error on the first of
     them (the one it stopped on), so the batch reads as its calls and the
     wrapper's raw source is not shown again. A batch with any other operation
     keeps its wrapper row, which is the only place that operation shows.
     Returns the new rows' ids, none when the batch does not qualify. */
  const unfinishedViewerCalls = (callId: string, window: NonNullable<typeof initialFrontier.execWindow>, output: string, ts: unknown): string[] => {
    const orchestration = calls.get(callId)?.event.orchestration;
    if (!orchestration || orchestration.sourceTruncated || !window.remaining.length) return [];
    if (!window.remaining.every((method) => viewerMcpToolUse(method))) return [];
    if (![...window.seen].every((id) => calls.get(id)?.event.mcp)) return [];
    const occurrences: { method: string; args: Record<string, unknown> }[] = [];
    for (const match of orchestration.source.matchAll(new RegExp(ORCH_CALL_RE.source, "g"))) {
      occurrences.push({ method: match[1], args: mcpLiteralArgs(sliceCallArgs(orchestration.source, match.index + match[0].length - 1)) });
    }
    /* A returned call is paired with an occurrence by its arguments, never by
       order: a parallel batch returns its calls in any order. An occurrence
       fits a returned call when each literal argument it names equals the
       one the call returned with. A call is paired once every occurrence it
       fits names the same arguments, so either reads the same; a call that
       fits none, or occurrences that differ, leaves the pairing unproven and
       the batch keeps its wrapper row. */
    const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : item);
    const literal = occurrences.map((call) => {
      const bounded = boundedMcpRecord(call.args);
      return { fields: Object.entries(bounded).map(([key, value]) => [key, canonical(value)] as const), whole: canonical(bounded) };
    });
    const claimed = new Set<number>();
    let unpaired = [...window.seen].map((id) => calls.get(id)!.event);
    while (unpaired.length) {
      const before = unpaired.length;
      unpaired = unpaired.filter((returned) => {
        const args = returned.mcp?.args ?? {};
        const fits = occurrences.flatMap((call, index) => !claimed.has(index) && viewerMcpToolUse(call.method)?.toolName === returned.mcp?.toolName
          && literal[index].fields.every(([key, value]) => key in args && canonical(args[key]) === value) ? [index] : []);
        if (!fits.length || fits.some((index) => literal[index].whole !== literal[fits[0]].whole)) return true;
        claimed.add(fits[0]);
        return false;
      });
      if (unpaired.length === before) return [];
    }
    const pending = occurrences.filter((_call, index) => !claimed.has(index));
    if (pending.length !== window.remaining.length) return [];
    const reason = redactSecrets(cleanOutputText(output, true).replace(/^Script failed\b[^\n]*\n?/i, "").trim()).slice(-OUTPUT_ERR_MAX);
    return pending.map((call, index) => {
      const identity = viewerMcpToolUse(call.method)!;
      const event = newToolEvent({ ts, id: `exec-${callId}-unfinished-${index}`, tool: call.method, args: call.args, engine: "codex",
        mcp: { ...identity, args: call.args, result: null } });
      /* No end time: the call never finished, so it shows no duration. */
      registerCall({ ...event, status: "err", statusLabel: tr("render.error"),
        outputPreview: index === 0 && reason ? reason : tr("mcp.call.notReached") });
      return event.id;
    });
  };
  const schemaLoaderCalls = new Set<string>();
  const addOutput =(callId: string | undefined, output: string, err?: boolean, rawSession?: string, resultTs?: unknown, blocks?: ToolOutputBlock[], rasters?: number) => {
    if (!callId || schemaLoaderCalls.has(callId)) return;
    pendingExecs.delete(callId);
    if (isExecResult(callId)) {
      const window = frontier.execWindow;
      if (window && !window.remaining.length && window.seen.size && !err && !/^\s*(?:Script (?:running|failed)|\w*Error:)/i.test(output)) {
        representedExecs.add(callId);
        ledger.represent(callId, [...window.seen]);
        snapshot = null;
      } else if (window && (err || /^\s*(?:Script failed|\w*Error:)/i.test(output))) {
        const unfinished = unfinishedViewerCalls(callId, window, output, resultTs);
        if (unfinished.length) {
          representedExecs.add(callId);
          ledger.represent(callId, [...window.seen, ...unfinished]);
          snapshot = null;
        }
      }
      setExecWindow(null);
    }
    const tseq = tmsgSeqs.get(callId);
    if (tseq !== undefined) {
      /* The routing echo repeats the whole message body; keep only the delivery state. */
      const idx = entryIndex(tseq);
      if (hasEntry(idx)) {
        const old = entryAt(idx).item;
        if (old.kind === "tmsg") {
          const delivery: "ok" | "err" = err || /"success"\s*:\s*false/.test(output) ? "err" : "ok";
          const msgId = output.match(/"msg_id"\s*:\s*"([^"]+)"/)?.[1];
          setEntry(idx, { ...entryAt(idx), item: { ...old, delivery, msgId } });
          snapshot = null;
        }
      }
      return;
    }
    const viewed = viewedImagePaths.get(callId);
    const pictured = !viewed || err || blocks?.some((block) => block.type === "image")
      ? blocks
      : [...(output ? [{ type: "text" as const, text: output }] : []), { type: "image" as const, path: viewed }];
    const event = attach(calls.get(callId), output, err, rawSession, resultTs, pictured, { chars: output.length, rasters: rasters ?? 0 });
    if (!event && output && showSvc) push({ kind: "svc", text: "output: " + redactSecrets(output).slice(0, 200) });
  };
  /* A `view_image_tool_call` event names the file the call with that id opened
     (#2075). It is not a row of its own: when the output already landed
     without a picture, the path joins it; otherwise the output reads it. */
  const addViewedImagePath = (callId: string, path: string) => {
    const call = calls.get(callId);
    const picture = rasterImagePath(path);
    if (!call || !picture) return;
    viewedImagePaths.set(callId, picture);
    const prev = call.event;
    if (prev.status !== "ok" || hasImageBlock(prev)) return;
    const carried: ToolOutputBlock[] = prev.outputBlocks ?? (prev.outputPreview ? [{ type: "text", text: prev.outputPreview }] : []);
    const event: ToolEvent = { ...prev, outputBlocks: [...carried, { type: "image", path: picture }] };
    call.event = event;
    const idx = entryIndex(call.seq);
    if (idx >= 0 && entryAt(idx)?.item.kind === "tool") {
      setEntry(idx, { ...entryAt(idx), item: event });
      snapshot = null;
    }
  };
  const addSvc = (text: string) => {
    if (showSvc) push({ kind: "svc", text: text.slice(0, 300) });
    else {
      if (history) hiddenCodexServices!.set(String(curSrc), (hiddenCodexServices!.get(String(curSrc)) ?? 0) + 1);
      else {
        hiddenServiceCount += 1;
        hiddenSvcBySrc.set(curSrc, (hiddenSvcBySrc.get(curSrc) ?? 0) + 1);
      }
      snapshot = null;
    }
  };
  const addNote = (text: string, event?: NoteEvent, ts?: unknown) => {
    push({ kind: "note", text, ...(forItems ? { ...(event ? { event } : {}), ts } : {}) });
  };
  const addTurnError = (ts: unknown, failure: Omit<Extract<Item, { kind: "turn-error" }>, "kind" | "ts">) => {
    push({ kind: "turn-error", ts, ...failure });
  };
  const addThink = (text: string, sourceId?: string, ts?: unknown) => {
    const normalized = text.trim();
    const at = forItems ? { ts } : {};
    if (sourceId) {
      const seq = reasoningSeqs.get(sourceId);
      const idx = seq === undefined ? -1 : entryIndex(seq);
      const previous = idx >= 0 ? entryAt(idx) : undefined;
      if (previous?.item.kind === "think") {
        // Track the last echo for window eviction, while bornSrc remains the
        // stable anchor. Sliding across an echo seam reparses the new window.
        setEntry(idx, { ...previous, src: curSrc });
        // Empty completions and mirrors cannot erase exposed text. Enrichment
        // keeps the original source position and React row identity.
        if (normalized && !previous.item.text) {
          setEntry(idx, { ...previous, src: curSrc, item: { ...previous.item, text: normalized, availability: "available" } });
          snapshot = null;
        }
        return true;
      }
      reasoningSeqs.set(sourceId, push({ kind: "think", text: normalized, sourceId, ...at,
        availability: normalized ? "available" : "unavailable" }));
      return true;
    }
    if (!normalized) return false;
    push({ kind: "think", text: normalized, ...at });
    return true;
  };
  const addRecord = (ts: unknown, recordType: string, value: unknown) => {
    const detail = normalize("record-detail", value, () => transcriptRecordBody(value));
    const safeType = redactTranscriptText(recordType).slice(0, ATTACHMENT_TYPE_MAX);
    push({ kind: "record", ts, recordType: safeType || tr("render.record"), summary: transcriptRecordSummary(value, detail.body), ...detail });
  };
  const addThreadItemFallback = (ts: unknown, recordType: string, value: unknown) => {
    const detail = normalize("record-detail", value, () => transcriptRecordBody(value));
    const summary = transcriptRecordSummary(value, detail.body);
    const safeType = redactTranscriptText(recordType).slice(0, ATTACHMENT_TYPE_MAX);
    push({
      kind: "record",
      ts,
      recordType: safeType || tr("render.record"),
      summary,
      body: summary,
      truncated: detail.truncated || detail.body !== summary,
    });
  };
  const codexThreadItemKind = (value: unknown): string => textPart(value).replace(/[_-]/g, "").toLowerCase();
  const codexThreadToolStatus = (item: Record<string, unknown>, lifecycle: string): ToolStatus => {
    const status = codexThreadItemKind(item.status);
    if (["failed", "declined", "interrupted", "error", "errored"].includes(status) || (forItems && ["cancelled", "canceled"].includes(status))
      || item.error !== undefined && item.error !== null
      || item.failure !== undefined && item.failure !== null
      || item.success === false
      || rec(item.result).isError === true
      || (num(item.exitCode ?? item.exit_code) ?? 0) !== 0) return "err";
    if (["inprogress", "running", "pending"].includes(status)) return "run";
    if (["completed", "complete", "success", "succeeded"].includes(status)) return "ok";
    if (lifecycle === "itemcompleted") return "ok";
    return "run";
  };
  /** A declined or stopped operation, which the status alone calls a failure. */
  const codexCancelled = (item: Record<string, unknown>): { cancelled?: true } =>
    forItems && ["declined", "interrupted", "cancelled", "canceled"].includes(codexThreadItemKind(item.status)) ? { cancelled: true } : {};
  const codexThreadStatusLabel = (status: ToolStatus): string => {
    if (status === "ok") return "ok";
    if (status === "err") return tr("render.error");
    return tr("render.executing");
  };
  const upsertCodexThreadTool = (event: ToolEvent): void => {
    const existing = calls.get(event.id);
    if (!existing) return void registerCall(event);
    const next = {
      ...event,
      ts: existing.event.ts,
      ...(event.status !== "run" ? { endTs: event.endTs ?? event.ts } : {}),
      ...(event.contextTokens === undefined && existing.event.contextTokens ? { contextTokens: existing.event.contextTokens } : {}),
    };
    existing.event = next;
    const idx = entryIndex(existing.seq);
    if (idx >= 0 && entryAt(idx)?.item.kind === "tool") {
      setEntry(idx, { ...entryAt(idx), src: curSrc, item: next });
      snapshot = null;
    }
  };
  const codexThreadArgs = (value: unknown): Record<string, unknown> => {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    if (value === undefined || value === null) return {};
    if (typeof value === "string") {
      try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; } catch { /* freeform input */ }
    }
    return { input: typeof value === "string" ? value : JSON.stringify(value) };
  };
  const codexThreadPreview = (value: unknown): string => {
    if (value === undefined || value === null) return "";
    return transcriptRecordBody(value).body.replace(/\s+/g, " ").trim().slice(0, 120);
  };
  type CodexThreadTiming = { ts: unknown; endTs?: unknown; durationMs?: number };
  const codexThreadTimestamp = (value: unknown): string | undefined => {
    const milliseconds = num(value);
    if (milliseconds === undefined) return undefined;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  };
  const codexThreadTiming = (payload: Record<string, unknown>, fallback: unknown): CodexThreadTiming => {
    const startMs = num(payload.started_at_ms);
    const completedMs = num(payload.completed_at_ms);
    const ts = codexThreadTimestamp(startMs) ?? fallback ?? codexThreadTimestamp(completedMs);
    const endTs = codexThreadTimestamp(completedMs);
    const durationMs = startMs !== undefined && completedMs !== undefined && completedMs >= startMs
      ? completedMs - startMs
      : undefined;
    return {
      ts,
      ...(endTs !== undefined ? { endTs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  };
  const codexThreadDurationMs = (item: Record<string, unknown>, timing: CodexThreadTiming): number | undefined => {
    const explicit = num(item.durationMs);
    if (explicit !== undefined) return explicit;
    const duration = rec(item.duration);
    const seconds = num(duration.secs);
    const nanos = num(duration.nanos);
    if (seconds !== undefined || nanos !== undefined) {
      return Math.round((seconds ?? 0) * 1_000 + (nanos ?? 0) / 1_000_000);
    }
    return timing.durationMs;
  };
  const codexCommandOutput = (item: Record<string, unknown>): string => {
    const stdout = toolOutputText(item.stdout).trim();
    const stderr = toolOutputText(item.stderr).trim();
    const aggregate = toolOutputText(item.aggregatedOutput ?? item.aggregated_output ?? item.output).trim();
    const combinedStreams = [stdout, stderr].filter(Boolean).join("\n");
    let stdoutWithAggregate = stdout;
    if (aggregate && aggregate !== stdout && aggregate !== stderr && aggregate !== combinedStreams) {
      stdoutWithAggregate = [stdout, aggregate].filter(Boolean).join("\n");
    } else if (!stdout && !stderr) {
      stdoutWithAggregate = aggregate;
    }
    return stderr
      ? [stdoutWithAggregate, "[stderr]", stderr].filter(Boolean).join("\n")
      : stdoutWithAggregate;
  };
  const emitCodexThreadTool = (opts: {
    item: Record<string, unknown>;
    timing: CodexThreadTiming;
    lifecycle: string;
    tool: string;
    args?: Record<string, unknown>;
    summary?: string;
    output?: unknown;
    blocks?: ToolOutputBlock[];
    mcp?: ViewerMcpCall | null;
  }): void => {
    const id = textPart(opts.item.id) || "plain-" + nextPushSeq() + "-" + String(opts.timing.ts ?? "");
    const status = codexThreadToolStatus(opts.item, opts.lifecycle);
    const base = newToolEvent({
      ts: opts.timing.ts,
      id,
      tool: opts.tool,
      args: opts.args,
      engine: "codex",
      ...(opts.summary ? { summary: opts.summary } : {}),
      ...(opts.mcp ? { mcp: opts.mcp } : {}),
    });
    upsertCodexThreadTool({ ...base, status, statusLabel: codexThreadStatusLabel(status) });
    if (status !== "run") {
      const threadOutput = readCodexOutput(opts.output);
      attach(calls.get(id), threadOutput.text, status === "err", undefined, opts.timing.endTs ?? opts.timing.ts, opts.blocks,
        { chars: threadOutput.text.length, rasters: threadOutput.rasters ?? 0 });
    }
    const current = calls.get(id)?.event;
    if (!current) return;
    const durationMs = codexThreadDurationMs(opts.item, opts.timing);
    upsertCodexThreadTool({
      ...current,
      status,
      statusLabel: codexThreadStatusLabel(status),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(opts.timing.endTs !== undefined ? { endTs: opts.timing.endTs } : {}),
      ...codexCancelled(opts.item),
    });
  };
  const renderCodexThreadItem = (
    item: Record<string, unknown>,
    timing: CodexThreadTiming,
    lifecycle: string,
    assistantShape: CodexAssistantShape,
  ): boolean => {
    const kind = codexThreadItemKind(item.type);
    const id = textPart(item.id) || "plain-" + nextPushSeq() + "-" + String(timing.ts ?? "");
    if (id.startsWith("exec-") && frontier.execWindow && !frontier.execWindow.seen.has(id)) {
      const method = kind === "commandexecution" ? "exec_command" : kind === "filechange" ? "apply_patch"
        : kind === "mcptoolcall" ? `mcp__${textPart(item.server)}__${textPart(item.tool)}`
        : kind === "extension" && textPart(item.kind).startsWith("web.") ? "web__run" : "";
      const index = frontier.execWindow.remaining.indexOf(method);
      if (index >= 0) { frontier.execWindow.remaining.splice(index, 1); frontier.execWindow.seen.add(id); execChildren?.set(id, true); }
      else if (method) setExecWindow(null); // extra operations: preserve the wrapper
    }
    const toolKind = ["functioncalloutput", "commandexecution", "filechange", "mcptoolcall", "dynamictoolcall", "collabagenttoolcall", "websearch", "imageview", "imagegeneration", "extension"].includes(kind);
    // Use the renderer's tool families for every lifecycle/envelope form.
    // A completion can update an earlier slot without appending a tool row.
    if (toolKind) frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    if (lifecycle === "itemdelta" || (lifecycle === "itemstarted" && !toolKind)) {
      addSvc(`${textPart(item.type) || "item"} ${lifecycle}`);
      return true;
    }
    if (kind === "usermessage") {
      addCodexUserRecord(timing.ts, readCodexUser(item.content));
      return true;
    }
    if (kind === "hookprompt") {
      const text = arr(item.fragments).map((fragment) => textPart(fragment.text)).filter(Boolean).join("\n");
      addSysMsg(text || "Hook prompt", "Hook prompt");
      return true;
    }
    if (kind === "agentmessage") {
      const text = readCodexUser(item.content).text || textPart(item.text);
      addCodexAssistant(assistantShape, timing.ts, text, id);
      return true;
    }
    if (kind === "functioncalloutput") {
      const name = [textPart(item.namespace), textPart(item.name)].filter(Boolean).join(" · ") || "function output";
      emitCodexThreadTool({ item, timing, lifecycle, tool: textPart(item.name) || "functionCallOutput", summary: name, output: item.output });
      return true;
    }
    if (kind === "plan") {
      addNote(textPart(item.text) || "Plan updated", "plan", timing.ts);
      return true;
    }
    if (kind === "reasoning") {
      const exposedField = (value: unknown): string => typeof value === "string" ? value
        : Array.isArray(value) ? value.map((part) => typeof part === "string" ? part : textPart(rec(part).text)).filter(Boolean).join("\n") : "";
      const envelopeText = [exposedField(item.summary_text), exposedField(item.raw_content)]
        .filter((part, index, parts) => Boolean(part.trim()) && parts.indexOf(part) === index)
        .join("\n");
      const text = [...arr(item.summary), ...arr(item.content)].map((part) => textPart(part.text)).filter(Boolean).join("\n")
        || [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])]
          .filter((part): part is string => typeof part === "string" && Boolean(part.trim())).join("\n")
        || envelopeText
        || textPart(item.text);
      const sourceId = textPart(item.id) || undefined;
      const settled = addThink(text, sourceId, timing.ts);
      if (!settled) addSvc("reasoning");
      return true;
    }
    if (kind === "mcptoolcall") {
      const server = textPart(item.server) || "mcp";
      const tool = textPart(item.tool) || "tool";
      const args = codexThreadArgs(item.arguments);
      /* A Viewer call carries the same identity as Claude's tool_use, so it
         renders as the same named card with its parsed result. */
      const mcp = viewerMcpInvocation({ server: item.server, tool: item.tool, arguments: args });
      emitCodexThreadTool({ item, timing, lifecycle, tool: `mcp__${server}__${tool}`, args, output: item.error ?? rec(item.result).content ?? item.result, mcp });
      return true;
    }
    if (kind === "extension") {
      const extensionKind = textPart(item.kind);
      const action = textPart(rec(item.action).type) || textPart(item.action);
      const query = textPart(item.query) || textPart(rec(item.action).query);
      const web = extensionKind.startsWith("web.");
      const tool = web ? (action === "search" ? "WebSearch" : "WebFetch") : extensionKind || feedCopy("Extension action", "Дія розширення");
      const results = arr(item.results).slice(0, 40).map(result => [textPart(result.title), textPart(result.url), textPart(result.snippet)].filter(Boolean).join("\n")).filter(Boolean).join("\n\n");
      emitCodexThreadTool({ item, timing, lifecycle, tool,
        args: web ? { query, url: query } : { action, query },
        summary: web ? undefined : [tool, action, query].filter(Boolean).join(" · "),
        output: results || toolOutputText(item.results),
      });
      return true;
    }
    if (kind === "dynamictoolcall") {
      const tool = textPart(item.tool) || "dynamicToolCall";
      const namespace = textPart(item.namespace);
      const args = codexThreadArgs(item.arguments);
      const preview = codexThreadPreview(item.arguments);
      emitCodexThreadTool({
        item,
        timing,
        lifecycle,
        tool,
        args,
        summary: [namespace, tool, preview].filter(Boolean).join(" · "),
        output: item.contentItems ?? (forItems ? item.content_items : undefined),
      });
      return true;
    }
    if (kind === "collabagenttoolcall") {
      const tool = textPart(item.tool) || "spawn_agent";
      const args = { prompt: taskText(item.prompt), target: item.receiverThreadIds ?? item.receiver_thread_ids, model: item.model, ...(forItems ? { action: tool } : {}) };
      emitCodexThreadTool({ item, timing, lifecycle, tool: "spawn_agent", args,
        summary: [tool, taskText(item.prompt), textPart(item.status)].filter(Boolean).join(" · "),
        output: { status: item.status, agents: item.agentsStates ?? item.agents_states } });
      return true;
    }
    if (kind === "subagentactivity") {
      const thread = textPart(item.agent_thread_id) || (forItems ? textPart(item.agentThreadId) : "");
      const agent = textPart(item.agent_path) || (forItems ? textPart(item.agentPath) : "") || thread;
      const activity = textPart(item.kind);
      const label = activity === "completed" ? feedCopy("completed", "завершено")
        : activity === "started" ? feedCopy("started", "запущено")
        : activity === "interacted" ? feedCopy("task sent", "завдання надіслано")
        : activity === "failed" ? feedCopy("failed", "помилка") : activity;
      const paired = calls.get(id) ?? calls.get(agentCalls.get(agent) ?? "");
      if (paired && paired.event.family === "spawn") {
        agentCalls.set(agent, paired.event.id);
        const baseSummary = paired.event.summary.replace(/ · (completed|завершено|started|запущено|task sent|завдання надіслано|failed|помилка)$/, "");
        upsertCodexThreadTool({ ...paired.event,
          summary: redactSecrets(`${baseSummary} · ${label}`).slice(0, 240),
          chips: [{ value: redactSecrets(agent).slice(0, 120) }],
          ...(forItems && thread ? { agentId: thread } : {}),
          ...(["completed", "failed"].includes(activity) ? { status: activity === "failed" ? "err" as const : "ok" as const, statusLabel: label, endTs: timing.endTs ?? timing.ts } : {}),
        });
      } else if (agent) {
        emitCodexThreadTool({ item, timing, lifecycle, tool: "subagent_activity", args: { agent_path: agent, ...(forItems ? { activity } : {}) },
          summary: `${feedCopy("Agent", "Агент")} · ${agent} · ${label}`, output: "" });
        const heard = forItems && thread ? calls.get(id)?.event : undefined;
        if (heard) upsertCodexThreadTool({ ...heard, agentId: thread });
        agentCalls.set(agent, id);
      }
      return true;
    }
    if (kind === "websearch") {
      emitCodexThreadTool({ item, timing, lifecycle, tool: "WebSearch", args: { query: item.query }, output: { results: item.results } });
      return true;
    }
    if (kind === "imageview") {
      /* The item names the file and carries no bytes (#2075): the row draws
         the file through the artifact route instead of printing its path. */
      const path = textPart(item.path);
      const picture = rasterImagePath(path);
      emitCodexThreadTool({ item, timing, lifecycle, tool: "imageView", args: { path }, summary: ["imageView", path].filter(Boolean).join(" · "),
        output: picture ? `[${tr("render.imageOutput")}]` : path, ...(picture ? { blocks: [{ type: "image", path: picture }] } : {}) });
      return true;
    }
    if (kind === "sleep") {
      const durationMs = num(item.durationMs);
      if (forItems) emitCodexThreadTool({ item, timing, lifecycle, tool: "sleep" });
      else addNote(durationMs === undefined ? "Sleep" : `Sleep · ${durationMs} ms`);
      return true;
    }
    if (kind === "imagegeneration") {
      /* Codex 0.164 names the picture by its attachment-store `fileId` instead
         of inline `result` data; rollouts written during that migration carry
         both, with an empty `result`. The file reference wins, as Codex's own
         decoder reads it, and older inline results keep their output. The
         saved file draws through the artifact route, which says when it is
         gone or outside the served folders. */
      const fileId = textPart(item.fileId);
      const preview = textPart(item.revisedPrompt) || (fileId ? "" : textPart(item.result));
      const output = item.failure ?? (fileId ? { fileId, savedPath: item.savedPath } : { result: item.result, savedPath: item.savedPath });
      const picture = item.failure ? null : rasterImagePath(textPart(item.savedPath));
      const text = picture ? toolOutputText(output) : "";
      emitCodexThreadTool({
        item,
        timing,
        lifecycle,
        tool: "imageGeneration",
        args: preview ? { prompt: preview } : {},
        summary: preview ? `imageGeneration · ${preview}` : "imageGeneration",
        output,
        ...(picture ? { blocks: [...(text ? [{ type: "text" as const, text }] : []), { type: "image" as const, path: picture }] } : {}),
      });
      return true;
    }
    if (kind === "enteredreviewmode" || kind === "exitedreviewmode") {
      const label = kind === "enteredreviewmode" ? "Entered review mode" : "Exited review mode";
      if (forItems) addNote(textPart(item.review), kind === "enteredreviewmode" ? "review-started" : "review-ended", timing.ts);
      else addNote([label, textPart(item.review)].filter(Boolean).join(" · "));
      return true;
    }
    if (kind === "contextcompaction") {
      addCompact(timing.ts);
      return true;
    }
    if (kind === "commandexecution") {
      const argv = Array.isArray(item.command) ? item.command.filter((part): part is string => typeof part === "string") : [];
      const command = argv.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(argv[0]) && /^-[a-z]*c$/.test(argv[1])
        ? argv[2] : argv.length ? argv.join(" ") : textPart(item.command);
      const base = newToolEvent({
        ts: timing.ts,
        id,
        tool: "exec_command",
        args: { cmd: command, cwd: item.cwd },
        engine: "codex",
        command,
      });
      const status = codexThreadToolStatus(item, lifecycle);
      upsertCodexThreadTool({ ...base, status, statusLabel: codexThreadStatusLabel(status) });
      if (status !== "run") {
        const commandOutput = codexCommandOutput(item);
        attach(calls.get(id), commandOutput, status === "err", undefined, timing.endTs ?? timing.ts, undefined, { chars: commandOutput.length, rasters: 0 });
      }
      const current = calls.get(id)?.event;
      if (current) {
        const exitCode = num(item.exitCode ?? item.exit_code);
        const durationMs = codexThreadDurationMs(item, timing);
        upsertCodexThreadTool({
          ...current,
          status,
          statusLabel: codexThreadStatusLabel(status),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(timing.endTs !== undefined ? { endTs: timing.endTs } : {}),
          ...codexCancelled(item),
        });
      }
      return true;
    }
    if (kind !== "filechange") return false;
    const base = newToolEvent({
      ts: timing.ts,
      id,
      tool: "apply_patch",
      args: {},
      engine: "codex",
      diff: diffFromCodexFileChange(item.changes),
    });
    const status = codexThreadToolStatus(item, lifecycle);
    const durationMs = forItems ? codexThreadDurationMs(item, timing) : undefined;
    upsertCodexThreadTool({
      ...base,
      status,
      statusLabel: codexThreadStatusLabel(status),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...codexCancelled(item),
      ...(forItems && status === "err" ? { outputPreview: redactSecrets(codexCommandOutput(item)).slice(-OUTPUT_ERR_MAX) } : {}),
    });
    return true;
  };
  /* Inbound teammate traffic arrives as user text wrapped in <teammate-message>;
     idle_notification JSON bodies collapse to a thin service-style row. */
  const addUserText = (ts: unknown, text: string, isHarness = false, deliveredMessage?: { engineMessageId: string | null; ts: unknown; partIndex?: number }) => {
    if (forItems && CLAUDE_INTERRUPTED_RE.test(text)) return addNote("", "interrupted", ts);
    if (isHarness) return void addSysMsg(text, tr("render.system"), deliveredMessage);
    const rest = text.replace(TMSG_RE, (_whole, _tag: string, attrs: string, body: string) => {
      const peer = tmsgAttr(attrs, "teammate_id") || tmsgAttr(attrs, "from") || tr("render.teammate");
      const summary = tmsgAttr(attrs, "summary");
      const trimmed = body.trim();
      if (trimmed.startsWith("{")) {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          if (obj.type === "idle_notification") {
            const at = hhmm(obj.timestamp);
            push({ kind: "tnote", text: tr("render.left", { peer, at: at ? " · " + at : "" }) });
            return "";
          }
        } catch {
          /* render as a regular teammate card */
        }
      }
      const { cleaned, cites } = splitCitations(trimmed);
      /* A body that opens with the verdict IS a review: keep the envelope and
         render the content as a review card. The strict start anchor keeps task
         briefs that merely mention APPROVE/REQUEST_CHANGES as plain text. */
      const review = VERDICT_LINE_RE.test(cleaned) ? parseReview(cleaned, ts) : null;
      push({ kind: "tmsg", ts, dir: "in", peer, summary, text: review ? "" : cleaned });
      if (review) push(review);
      for (const cite of cites) push(cite);
      return "";
    });
    const leftover = rest.replace(/Another Claude session sent a message:\s*/g, "").trim();
    if (!leftover || pushBlobIfHuge(leftover)) return;
    const { cleaned, images } = extractInboxImages(leftover);
    if (cleaned && !pushStructured(ts, cleaned, (segment) => push({ kind: "user", ts, text: segment }))) {
      push({ kind: "user", ts, text: cleaned });
    }
    for (const image of images) push({ kind: "inbox-image", name: image.name, path: image.path });
  };
  /* Codex stores human input and harness context in user-role response rows.
     Known envelope markers identify harness rows. Echoed composer messages
     keep their user classification even when their text starts similarly. */
  const addSysMsg = (text: string, fallbackLabel?: string, deliveredMessage?: { engineMessageId: string | null; ts: unknown; partIndex?: number }) => {
    push({ kind: "sysmsg", label: sysMsgLabel(text, fallbackLabel), text, ...(deliveredMessage ? { deliveredMessage } : {}) });
  };
  /* An agent-origin structured record (#1117) is inter-agent traffic: it
     renders as the internal relay card naming the sender role, never as the
     operator's own bubble. Operator and pre-attribute records keep the bubble. */
  const internalRelayItem = (ts: unknown, text: string, origin: MessageOrigin): Tmsg => ({
    kind: "tmsg",
    ts,
    dir: "in",
    peer: origin.role ?? tr("render.agentPeer"),
    summary: "",
    text,
    internal: true,
    ...(origin.project ? { senderProject: origin.project } : {}),
    ...(origin.conversationId ? { senderConversationId: origin.conversationId } : {}),
  });
  const emitCodexUserContent = (ts: unknown, content: CodexUserContent): PendingCodexUser => {
    const entrySeqs: number[] = [];
    /* Every row this ONE record produces carries the record's own delivery
       identity — the bubble and the attachment cards alike. An image-only
       send produces nothing but attachment rows, and they are the only thing
       that can say which submission the picture arrived for. */
    const emit = (item: Item) => {
      const row = content.metadataRef ? { ...item, structuredUserRef: content.metadataRef } : item;
      if ((row.kind === "user" || row.kind === "tmsg") && content.rawText !== row.text) {
        rawUserTexts.set(row, content.rawText);
      }
      entrySeqs.push(push(row, content.deliveryDedup));
    };
    const { cleaned, images } = extractInboxImages(content.text);
    const voice = cleaned ? parseRealtimeDelegation(cleaned) : null;
    if (voice) emit({ kind: "voice", ts, ...voice });
    else if (cleaned && content.origin?.kind === "agent") emit(internalRelayItem(ts, cleaned, content.origin));
    else if (cleaned) emit({ kind: "user", ts, text: cleaned, ...(content.selectedContext ? { selectedContext: content.selectedContext } : {}) });
    for (const image of images) emit({ kind: "inbox-image", name: image.name, path: image.path });
    /* A picture in the operator's own message is theirs; one an agent relayed
       stays with the relay. */
    for (const attachment of content.attachments) {
      emit(attachment.kind === "image" && content.origin?.kind !== "agent" ? { ...attachment, own: true } : attachment);
    }
    return { src: curSrc, ts, text: content.text, entrySeqs, structured: content.structured,
      ...(content.deliveryDedup ? { dedup: content.deliveryDedup } : {}) };
  };
  const updateCodexPendingSource = (pending: PendingCodexUser, src: number) => {
    for (const seq of pending.entrySeqs) {
      const idx = entryIndex(seq);
      if (hasEntry(idx)) setEntry(idx, { ...entryAt(idx), src });
    }
    pending.src = src;
    snapshot = null;
  };
  const finalizePendingCodexUsers = () => {
    const closing = new Set(userRefIds(frontier.unstructuredUsers));
    const pendingUsers: PendingCodexUser[] = [];
    const buckets = new Set<string>();
    for (const id of closing) {
      const pending = pendingUsersById.get(id);
      if (!pending) continue;
      pendingUsers.push(pending);
      pendingUsersById.delete(id);
      for (const key of pending.bucketKeys ?? []) buckets.add(key);
    }
    for (const key of buckets) {
      let kept: CodexUserRefs | null = null;
      for (const id of userRefIds(pendingUserBuckets.get(key) ?? null)) if (!closing.has(id)) kept = appendUserRef(kept, id);
      pendingUserBuckets.set(key, kept);
    }
    frontier.unstructuredUsers = null;
    for (const pending of pendingUsers) {
      /* App-server structured input may persist without an echo. Its
         transcript marker preserves the declared user role while later
         records arrive, and an echoed row is a real message whatever its text
         looks like (#1398). Recognized harness envelopes that nothing echoed
         move to the system lane. */
      if (pending.structured || pending.echoed) continue;
      if (!isCodexHarnessUserText(pending.text)) continue;
      let converted = false;
      for (const seq of pending.entrySeqs) {
        const idx = entryIndex(seq);
        if (!hasEntry(idx)) continue;
        if (entryAt(idx).item.kind === "user") {
          setEntry(idx, { ...entryAt(idx), item: { kind: "sysmsg", label: sysMsgLabel(pending.text), text: pending.text } });
          snapshot = null;
          converted = true;
          break;
        }
      }
      if (!converted && pending.text) {
        const source = curSrc;
        curSrc = pending.src;
        addSysMsg(pending.text);
        curSrc = source;
      }
    }
  };
  /* One user message can reach the rollout as several records (#1398): the
     persisted user item, the legacy user_message event, and since Codex 0.151
     the thread lifecycle's item_completed UserMessage envelope — the last two
     carry the same text within milliseconds of the first. The first sighting
     renders the row; every later record of the same text at the same instant
     is its ECHO and replaces that row LIKE FOR LIKE: an internal relay stays
     the relay card (with the echo's timestamp), a user text stays the bubble —
     the echo must never re-author the message, and never opens a second row. */
  /* One message can reach the rollout as several records, and only some of
     them carry the marker: the identity the first sighting recorded stands
     for the whole row group. */
  const pendingDedup = (pending: PendingCodexUser): string | undefined => {
    for (const seq of pending.entrySeqs) {
      const idx = entryIndex(seq);
      const dedup = idx >= 0 ? entryAt(idx)?.submissionDedup : undefined;
      if (dedup) return dedup;
    }
    return undefined;
  };
  const reconcileCodexUserEcho = (pending: PendingCodexUser, ts: unknown, decoded: CodexUserContent) => {
    const { cleaned, images } = extractInboxImages(decoded.text);
    if (cleaned) {
      const previous = pending.entrySeqs.map((seq) => entryAt(entryIndex(seq))?.item)
        .find((item) => item?.kind === "user" || item?.kind === "tmsg");
      const internal = decoded.origin?.kind === "agent" || (!decoded.origin && previous?.kind === "tmsg" && previous.internal);
      const echoItem: Item = internal
        ? internalRelayItem(ts, cleaned, decoded.origin ?? { kind: "agent", ...(previous?.kind === "tmsg" ? { role: previous.peer } : {}) })
        : { kind: "user", ts, text: cleaned };
      const nativeRef = previous ? nativeUserRefs.get(previous) : nativeRecordKey;
      if (nativeRef) nativeUserRefs.set(echoItem, nativeRef);
      const rawText = decoded.rawText !== echoItem.text ? decoded.rawText : previous ? rawUserTextFor(previous) : undefined;
      if (rawText) rawUserTexts.set(echoItem, rawText);
      const metadataRef = decoded.metadataRef ?? previous?.structuredUserRef;
      if (metadataRef) echoItem.structuredUserRef = metadataRef;
      const matchSeq = pending.entrySeqs.find((seq) => {
        const idx = entryIndex(seq);
        const kind = idx >= 0 ? entryAt(idx)?.item.kind : undefined;
        return internal ? kind === "tmsg" : kind === "user";
      });
      if (matchSeq !== undefined) {
        const idx = entryIndex(matchSeq);
        setEntry(idx, { ...entryAt(idx), item: echoItem,
          ...(decoded.deliveryDedup ? { submissionDedup: decoded.deliveryDedup } : {}) });
      } else {
        pending.entrySeqs.push(push(echoItem, decoded.deliveryDedup ?? pendingDedup(pending)));
      }
    }
    /* The provisional row already showed the message's inbox images; an echo
       repeats the same references and must not paint them again. */
    const illustrated = pending.entrySeqs.some((seq) => {
      const idx = entryIndex(seq);
      return idx >= 0 && entryAt(idx)?.item.kind === "inbox-image";
    });
    if (!illustrated) {
      const dedup = decoded.deliveryDedup ?? pendingDedup(pending);
      for (const image of images) pending.entrySeqs.push(push({ kind: "inbox-image", name: image.name, path: image.path }, dedup));
    }
    updateCodexPendingSource(pending, curSrc);
    pending.echoed = true;
  };
  const addCodexUserRecord = (ts: unknown, content: CodexUserContent) => {
    /* Same words at the same instant used to be the whole test for "this is
       the same message arriving again". It is not, once two sends of one text
       can land a second apart: the delivery identity says which is which, and
       where both records carry one and they disagree these are two messages
       and each keeps its own row. Where either record carries none, nothing
       has been said and the old test stands. */
    const keys = normalize("user-buckets", [content.text, ts], () => codexUserBucketKeys(content.text, ts));
    const candidates = new Set<string>();
    for (const key of keys.read) for (const id of userRefIds(pendingUserBuckets.get(key) ?? null)) candidates.add(id);
    for (const id of [...candidates].sort((a, b) => Number(a) - Number(b))) {
      const candidate = pendingUsersById.get(id);
      if (candidate && !(candidate.dedup && content.deliveryDedup && candidate.dedup !== content.deliveryDedup)
        && sameCodexTextAtTime(candidate.ts, candidate.text, ts, content.text)) return reconcileCodexUserEcho(candidate, ts, content);
    }
    const emitted = emitCodexUserContent(ts, content);
    if (!emitted.entrySeqs.length && !emitted.text) addSvc("message user");
    emitted.bucketKeys = keys.write;
    const id = String(curSrc);
    pendingUsersById.set(id, emitted);
    for (const key of keys.write) pendingUserBuckets.set(key, appendUserRef(pendingUserBuckets.get(key) ?? null, id));
    if (!emitted.structured) frontier.unstructuredUsers = appendUserRef(frontier.unstructuredUsers, id);
  };
  const addCodexResponseUser = (ts: unknown, content: unknown) => addCodexUserRecord(ts, readCodexUser(content));
  const addCodexEventUser = (ts: unknown, text: string) =>
    addCodexUserRecord(ts, { ...decodeCodexStructuredUserText(text), rawText: text, attachments: [] });
  const addCompact = (ts: unknown, meta?: { trigger?: string; preTokens?: number }) => {
    ledger.contaminate();
    push({ kind: "compact", ts, trigger: meta?.trigger, preTokens: meta?.preTokens });
  };
  /* The Claude compact summary follows its boundary record; attach it there,
     skipping the service rows that may sit between them. */
  const attachCompactSummary = (ts: unknown, summary: string) => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const it = entries[i].item;
      if (it.kind === "compact") {
        setEntry(i, { ...entries[i], item: { ...it, summary } });
        snapshot = null;
        return;
      }
      if (it.kind !== "svc" && it.kind !== "note") break;
    }
    /* No boundary in this window: it may sit in an older page. */
    quiet.length = 0;
    push({ kind: "compact", ts, summary });
  };
  const renderCodex = (obj: Record<string, unknown>) => {
    const p = rec(obj.payload);
    const ts = obj.timestamp;
    if ((obj.type === "session_meta" || obj.type === "turn_context") && textPart(p.cwd)) frontier.conversationCwd = redactSecrets(textPart(p.cwd));
    if (obj.type === "turn_context" || ["task_started", "task_complete", "turn_aborted"].includes(textPart(p.type))) {
      setExecWindow(null);
      pendingExecs.clear();
      frontier.execPairingOverflow = false;
    }
    if (["function_call", "custom_tool_call"].includes(textPart(p.type))) setExecWindow(null);
    // Hidden lifecycle records must still separate adjacent reasoning runs.
    const turnId = textPart(p.turn_id) || textPart(p.turnId);
    if (turnId && frontier.reasoningTurnId && turnId !== frontier.reasoningTurnId) frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    if (turnId) frontier.reasoningTurnId = turnId;
    const boundaryType = codexThreadItemKind(p.type);
    if (obj.type === "turn_context" || obj.type === "compacted") frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    const semanticKind = codexThreadItemKind(rec(p.item).type) || boundaryType;
    // Messages and legacy Responses tools can reconcile into earlier rows.
    // Thread-item tool boundaries are handled by renderCodexThreadItem itself.
    if (["message", "usermessage", "agentmessage", "functioncall", "functioncalloutput", "customtoolcall",
      "customtoolcalloutput"].includes(semanticKind)) frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    // These event records describe tool activity even when their display is
    // service-only. Bookkeeping such as token_count does not split a run.
    if (obj.type === "event_msg" && ["mcptoolcallbegin", "mcptoolcallend", "websearchend", "patchapplyend",
      "commandexecutionoutputdelta", "filechangeoutputdelta", "filechangepatchupdated"].includes(boundaryType)) frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    if (["taskstarted", "taskcomplete", "turnstarted", "turncompleted", "turnaborted", "contextcompacted"].includes(boundaryType)) {
      frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
    }
    if (obj.type === "event_msg") {
      if (p.type === "user_message" && p.message) {
        ledger.contaminate();
        return addCodexEventUser(ts, textPart(p.message));
      }
      const lifecycle = codexThreadItemKind(p.type);
      const threadItem = rec(p.item);
      /* The thread lifecycle's own records of a user message (#1398) are
         handled like the user_message event — before the provisional rows are
         finalized — so the completed envelope reconciles with the row already
         on screen and opens no second one. */
      if (codexThreadItemKind(threadItem.type) === "usermessage" && (lifecycle === "itemcompleted" || lifecycle === "itemstarted")) {
        if (lifecycle === "itemstarted") return addSvc(`${textPart(threadItem.type)} ${lifecycle}`);
        ledger.contaminate();
        return addCodexUserRecord(codexThreadTiming(p, ts).ts, readCodexUser(threadItem.content));
      }
      finalizePendingCodexUsers();
      if (["itemstarted", "itemcompleted", "itemdelta"].includes(lifecycle) && textPart(threadItem.type)) {
        const timing = codexThreadTiming(p, ts);
        if (renderCodexThreadItem(threadItem, timing, lifecycle, "event-agent")) return;
        if (lifecycle !== "itemcompleted") return addSvc(`${textPart(threadItem.type)} ${lifecycle}`);
        return addThreadItemFallback(timing.ts, textPart(threadItem.type), threadItem);
      }
      if (p.type === "agent_message" && p.message) {
        return addCodexAssistant("event-agent", ts, textPart(p.message));
      }
      if (p.type === "task_started") return addSvc(textPart(p.type));
      if (p.type === "task_complete") {
        /* A turn that died on the provider says so here and nowhere else: the
           record that closed it is the only evidence in the transcript. */
        const failure = codexTurnFailure(p);
        if (failure) return addTurnError(ts, failure);
        if (forItems) return addSvc("task_complete");
        return addNote(tr("render.taskComplete") + (ts ? " · " + hhmm(ts) : ""));
      }
      if (p.type === "context_compacted") {
        ledger.contaminate();
        if (frontier.codexCompacted) return void (frontier.codexCompacted = null);
        return addCompact(ts);
      }
      if (p.type === "mcp_tool_call_begin") {
        const mcp = viewerMcpInvocation(p.invocation);
        if (!mcp) return addSvc("mcp_tool_call_begin");
        const id = textPart(p.call_id) || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
        /* The direct function_call already made this call's row. */
        if (calls.has(id)) return;
        return void registerCall(newToolEvent({ ts, id, tool: `mcp__${mcp.serverName}__${mcp.toolName}`, args: mcp.args, engine: "codex", mcp }));
      }
      if (p.type === "mcp_tool_call_end") {
        const id = textPart(p.call_id) || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
        const existing = calls.get(id);
        const mcp = viewerMcpInvocation(p.invocation) ?? existing?.event.mcp ?? null;
        if (!mcp) return addSvc("mcp_tool_call_end");
        const parsed = codexMcpResult(p.result);
        const call = existing ?? registerCall(newToolEvent({ ts, id, tool: `mcp__${mcp.serverName}__${mcp.toolName}`, args: mcp.args, engine: "codex", mcp }));
        attach(call, parsed.output, parsed.error, undefined, ts, undefined, { chars: parsed.output.length, rasters: 0 });
        if (call.event.mcp && parsed.result) {
          const event = { ...call.event, mcp: { ...call.event.mcp, result: boundedMcpRecord(parsed.result) } };
          call.event = event;
          const idx = entryIndex(call.seq);
          if (idx >= 0 && entryAt(idx)?.item.kind === "tool") setEntry(idx, { ...entryAt(idx), item: event });
          snapshot = null;
        }
        return;
      }
      if (p.type === "token_count") {
        const last = rec(rec(p.info).last_token_usage);
        const prompt = num(last.input_tokens);
        if (prompt !== undefined) ledger.codexUsage(prompt, num(last.output_tokens) ?? 0, num(rec(rec(p.info).total_token_usage).total_tokens));
      }
      if (forItems) {
        if (p.type === "turn_aborted") return addNote("", "interrupted", ts);
        if (p.type === "agent_reasoning" || p.type === "agent_reasoning_raw_content") return void addThink(textPart(p.text), undefined, ts);
        if (isCodexBookkeeping(textPart(p.type))) return addSvc(textPart(p.type));
      }
      if (p.type === "view_image_tool_call") {
        addViewedImagePath(textPart(p.call_id), textPart(p.path));
        return addSvc("view_image_tool_call");
      }
      if ([
        "patch_apply_end",
        "sub_agent_activity",
        "thread_settings_applied",
        "token_count",
        "turn_aborted",
        "web_search_end",
        "command_execution_output_delta",
        "file_change_output_delta",
        "file_change_patch_updated",
      ].includes(textPart(p.type))) {
        return addSvc(textPart(p.type));
      }
      return addRecord(ts, textPart(p.type) || "event", p);
    }
    if (obj.type === "response_item") {
      const nestedThreadItem = rec(p.item);
      if (textPart(nestedThreadItem.type)) {
        finalizePendingCodexUsers();
        const timing = codexThreadTiming(p, ts);
        if (renderCodexThreadItem(nestedThreadItem, timing, "itemcompleted", "response-assistant")) return;
        return addThreadItemFallback(timing.ts, textPart(nestedThreadItem.type), nestedThreadItem);
      }
      const directItemType = textPart(p.type);
      if (!directItemType.includes("_") && renderCodexThreadItem(p, codexThreadTiming(p, ts), "itemcompleted", "response-assistant")) return;
      if (p.type === "message") {
        if (p.role !== "assistant") ledger.contaminate();
        if (p.role === "user") return addCodexResponseUser(ts, p.content);
        finalizePendingCodexUsers();
        const text = readCodexUser(p.content).text;
        if (!text) return addSvc("message " + textPart(p.role));
        if (p.role === "assistant") {
          return addCodexAssistant("response-assistant", ts, text, textPart(p.id) || undefined);
        }
        /* developer/system turns (<permissions instructions>, collaboration
           mode, …) are harness-injected, never something the user typed. */
        return addSysMsg(text, textPart(p.role));
      }
      finalizePendingCodexUsers();
      if (p.type === "function_call" && textPart(p.call_id)) ledger.member(textPart(p.call_id));
      if (p.type === "function_call") {
        let args: Record<string, unknown> = {};
        try {
          args = normalize("arguments", p.arguments, () => JSON.parse(textPart(p.arguments) || "{}"));
        } catch {
          args = {};
        }
        /* A direct MCP call names its server in `namespace` (`mcp__viewer`,
           sometimes with a trailing `__`) and the tool in `name`. */
        const namespace = textPart(p.namespace);
        const name = namespace.startsWith("mcp__")
          ? `${namespace.replace(/_+$/, "")}__${textPart(p.name)}`
          : textPart(p.name);
        if (name === "exec_command" || name === "shell") {
          const cmd = String(args.cmd ?? args.command ?? "").replace(/^\/usr\/bin\/zsh -lc /, "");
          return void addShell(ts, cmd, textPart(p.call_id), name, args);
        }
        if (name === "apply_patch") {
          return void addPatch(ts, String(args.input ?? ""), textPart(p.call_id));
        }
        /* write_stdin / wait fall through to the generic tool path so they render
           as real cards — the keys sent and the decoded output — instead of an
           opaque "session_id" service line (issue #141). summarizeTool owns their
           summary; attach() decodes and collapses their output. */
        if (name === "exec" || name === "functions.exec") return void emitCustomTool(ts, name, textPart(args.input), textPart(p.call_id));
        const mcpIdentity = viewerMcpToolUse(name);
        const mcp = mcpIdentity ? { ...mcpIdentity, args, result: null } : undefined;
        const event = newToolEvent({ ts, id: textPart(p.call_id) || "plain-" + nextPushSeq() + "-" + String(ts ?? ""), tool: name, args, engine: "codex", mcp });
        if (event.family === "spawn") {
          const task = redactSecrets(taskText(args.message ?? args.prompt));
          event.outputPreview = task.slice(0, COMMAND_MAX);
          event.outputTruncated = task.length > COMMAND_MAX;
        }
        return void registerCall(event);
      }
      if (p.type === "function_call_output") {
        const rawSession = normalize("output-session", p.output, () => toolOutputSession(p.output));
        const { text: output, blocks, rasters } = readCodexOutput(p.output);
        return addOutput(textPart(p.call_id), output, toolOutputFailed(output), rawSession, ts, blocks, rasters);
      }
      /* Fresh rollouts wrap apply_patch as a "custom_tool_call": `input` is the
         raw patch text directly (unlike function_call, whose `arguments` is a
         JSON-encoded string), so no JSON.parse step is needed here. */
      if (p.type === "custom_tool_call" && (textPart(p.call_id) || textPart(p.id))) ledger.member(textPart(p.call_id) || textPart(p.id));
      if (p.type === "custom_tool_call" && textPart(p.name) === "apply_patch") {
        return void addPatch(ts, textPart(p.input), textPart(p.call_id) || textPart(p.id));
      }
      if (p.type === "custom_tool_call") {
        const name = textPart(p.name) || "tool";
        const input = textPart(p.input) || textPart(p.arguments);
        const id = textPart(p.call_id) || textPart(p.id);
        return void emitCustomTool(ts, name, input, id);
      }
      if (p.type === "custom_tool_call_output") {
        const rawSession = normalize("output-session", p.output, () => toolOutputSession(p.output));
        const { text: output, blocks, rasters } = readCodexOutput(p.output);
        return addOutput(textPart(p.call_id), output, toolOutputFailed(output), rawSession, ts, blocks, rasters);
      }
      if (p.type === "reasoning" || p.type === "agent_message") return addSvc(textPart(p.type));
      /* Calls the feed draws no card for still cost context: a member without a
         result keeps its round from crediting the visible calls beside it. */
      if (p.type === "local_shell_call" || p.type === "web_search_call") {
        /* A hosted search bills its results inside the response that ran it, so
           that response's prompt growth is not the previous round's alone. */
        ledger.member(textPart(p.call_id) || textPart(p.id) || "hidden-" + curSrc, p.type === "web_search_call");
      }
      /* Calls the engine ran itself: the record is the call and its outcome. */
      if (forItems && (p.type === "local_shell_call" || p.type === "web_search_call" || p.type === "image_generation_call")) {
        const action = rec(p.action);
        const id = textPart(p.call_id) || textPart(p.id) || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
        const tool = p.type === "local_shell_call" ? "local_shell" : p.type === "image_generation_call" ? "imageGeneration"
          : textPart(action.url) ? "WebFetch" : "WebSearch";
        const command = Array.isArray(action.command) ? action.command.filter((part): part is string => typeof part === "string") : [];
        const args = tool === "local_shell" ? { cmd: command.length === 3 && /^-[a-z]*c$/.test(command[1]!) ? command[2] : command.join(" "), cwd: action.working_directory }
          : tool === "imageGeneration" ? { prompt: p.revised_prompt } : { query: action.query ?? action.pattern, url: action.url };
        const event = newToolEvent({ ts, id, tool, args, engine: "codex", ...(tool === "local_shell" ? { command: textPart(args.cmd) } : {}) });
        const settled = p.type !== "local_shell_call" || p.status === "completed";
        return void registerCall(settled ? { ...event, status: p.status === "failed" ? "err" : "ok", statusLabel: "ok" } : event);
      }
      if (forItems && isCodexBookkeeping(textPart(p.type))) return addSvc(textPart(p.type));
      return addRecord(ts, textPart(p.type) || "item", p);
    }
    finalizePendingCodexUsers();
    if (obj.type === "session_meta") {
      if (forItems) return addSvc("session_meta");
      return addNote([tr("render.codexSessionCreated"), textPart(p.model), textPart(p.cwd)].filter(Boolean).join(" · "));
    }
    if (obj.type === "compacted") {
      ledger.contaminate();
      frontier.codexCompacted = { src: curSrc };
      return addCompact(ts);
    }
    // Retain the diagnostic payload when shown; count hidden usage as service bookkeeping.
    if (obj.type === "token_usage_record" && !showSvc) return addSvc(textPart(obj.type));
    if (forItems && isCodexBookkeeping(textPart(obj.type))) return addSvc(textPart(obj.type));
    if (obj.type === "turn_context" || obj.type === "world_state" || obj.type === "inter_agent_communication_metadata") {
      return addSvc(textPart(obj.type));
    }
    addRecord(ts, textPart(obj.type) || tr("render.record"), obj);
  };
  /** The agent a native `Agent` call started, as its result names it. */
  const nameStartedAgent = (callId: string, agentId: string) => {
    const call = calls.get(callId);
    if (!call) return;
    call.event = { ...call.event, agentId };
    const idx = entryIndex(call.seq);
    if (!hasEntry(idx) || entryAt(idx).item.kind !== "tool") return;
    setEntry(idx, { ...entryAt(idx), item: call.event });
    snapshot = null;
  };
  /* The call whose picture result the last record carried: Claude Code writes
     the picture's dimension note as an isMeta user record right after it. */
  let imageResultId: string | null = null;
  const renderClaude = (record: Record<string, unknown>) => {
    const ts = record.timestamp;
    const followsImage = imageResultId;
    imageResultId = null;
    /* A subagent's own records belong to a different conversation's context. */
    const sidechain = record.isSidechain === true;
    if (record.type === "attachment" && !sidechain && CONTEXT_ATTACHMENT_TYPES.has(textPart(rec(record.attachment).type))) ledger.contaminate();
    /* A message delivered while a turn runs is journaled as a `queued_command`
       attachment rather than a user record. Its context cost stays the
       attachment's (above); its row is the user record it stands for, with
       the same provenance and ledger join an idle delivery gets. */
    const obj = claudeQueuedPromptUser(record) ?? record;
    if (obj.type === "user" && obj.message) {
      const content = rec(obj.message).content;
      const fileWrap = rec(rec(obj.toolUseResult).file);
      /* The harness's own companion to a picture result is part of that result. */
      const imageNote = followsImage && obj.isMeta === true && typeof content === "string" && IMAGE_NOTE_RE.test(content);
      if (imageNote) ledger.result(followsImage, content.length, 0, true);
      if (!sidechain && !imageNote && (obj.isCompactSummary === true || !Array.isArray(content)
        || content.some((part) => !part || typeof part !== "object" || (part as Record<string, unknown>).type !== "tool_result"))) {
        ledger.contaminate();
      }
      /* The post-compaction summary is injected as a user record, but it is
         the compactor talking — fold it into the boundary marker instead of
         rendering a giant bubble the user never wrote. */
      if (obj.isCompactSummary === true) {
        const text =
          typeof content === "string"
            ? content
            : arr(content).filter((part) => part.type === "text").map((part) => textPart(part.text)).join(" ");
        if (text.trim()) attachCompactSummary(ts, text.trim());
        return;
      }
      const isHarness = isClaudeProtocolUser(obj);
      /* #1117: an SDK-delivered REAL message renders as a system row only for
         lack of evidence — its engine uuid joins the delivery ledger, so the
         renderer can resolve the row into the operator's bubble or an internal
         relay card. Scaffold rows carry no join identity and stay system. */
      const deliveredMessage = isClaudeSdkDeliveredUser(obj)
        ? { engineMessageId: textPart(obj.uuid) || null, ts }
        : undefined;
      /* Every row the message itself pushes names the record's engine id, so
         a delivery journaled twice (a mid-turn `queued_command` and a user
         record) collapses to one whatever kind its rows render as. */
      /* A picture in a record the operator typed is theirs. One delivered
         through the SDK carries no author of its own: the delivery ledger
         names it, as it does the row's words (`splitInboxBatchFeed`). */
      const ownPictures = !isHarness;
      const asDelivery = (render: () => void) => {
        recordDeliveryId = textPart(obj.uuid) || undefined;
        try {
          render();
        } finally {
          recordDeliveryId = undefined;
        }
      };
      if (typeof content === "string") asDelivery(() => addUserText(ts, content, isHarness, deliveredMessage));
      else {
        const startedAgent = forItems ? textPart(rec(obj.toolUseResult).agentId) : "";
        for (const part of arr(content)) {
          if (part.type === "text") asDelivery(() => addUserText(ts, textPart(part.text), isHarness, deliveredMessage));
          else if (part.type === "image") asDelivery(() => pushImage(part, fileWrap, ownPictures));
          else if (part.type === "tool_result") {
            if (typeof part.content === "string") {
              addOutput(textPart(part.tool_use_id), part.content, part.is_error === true, undefined, ts);
              if (startedAgent) nameStartedAgent(textPart(part.tool_use_id), startedAgent);
              continue;
            }
            /* #1498: a picture in the result — a Read of a raster — belongs to
               the tool's card, not to a standalone row pushed beside it. The
               text keeps its shape; the file wrapper describes the one raster a
               Read returned, so its dimensions label a lone picture only. */
            const inner = arr(part.content);
            const pictures = inner.filter((block) => block.type === "image").length;
            const output = pictures
              ? toolOutputFromBlocks(inner, (image) => (pictures === 1 ? withFileDimensions(image, fileWrap) : image))
              : { text: inner.map((x) => textPart(x.text)).join(" ") };
            addOutput(textPart(part.tool_use_id), output.text, part.is_error === true, undefined, ts, output.blocks,
              output.rasters ?? pictures);
            if (startedAgent) nameStartedAgent(textPart(part.tool_use_id), startedAgent);
            if (pictures) imageResultId = textPart(part.tool_use_id) || null;
          } else if (forItems) addRecord(ts, textPart(part.type), part);
        }
      }
      return;
    }
    if (obj.type === "assistant" && obj.message) {
      const message = rec(obj.message);
      const counted = !sidechain && textPart(message.model) !== "<synthetic>";
      if (counted) {
        const usage = rec(message.usage);
        const input = num(usage.input_tokens);
        const read = num(usage.cache_read_input_tokens);
        const created = num(usage.cache_creation_input_tokens);
        const measured = input !== undefined || read !== undefined || created !== undefined;
        ledger.claudeResponse(textPart(message.id) || textPart(obj.requestId) || null,
          measured ? (input ?? 0) + (read ?? 0) + (created ?? 0) : null, num(usage.output_tokens) ?? 0);
      }
      if (forItems && obj.isApiErrorMessage === true) {
        const text = arr(message.content).map((part) => textPart(part.text)).filter(Boolean).join("\n").trim();
        const code = turnErrorCodeKey(textPart(obj.error));
        return addTurnError(ts, { reason: AUTH_TURN_ERROR_CODES.has(code) ? "auth" : "other", code: code || null, withheld: false,
          ...(text ? { text: redactTranscriptText(text).slice(0, OUTPUT_OK_MAX) } : {}) });
      }
      for (const part of arr(message.content)) {
        if (counted && part.type === "tool_use" && textPart(part.id)) ledger.member(textPart(part.id));
        if (part.type === "text" && textPart(part.text).trim()) {
          addProse(ts, textPart(part.text), textPart(obj.id) || textPart(obj.uuid) || textPart(message.id) || undefined);
        }
        else if (forItems && part.type === "thinking") {
          if (!addThink(textPart(part.thinking), undefined, ts)) addSvc("thinking");
        } else if (part.type === "thinking" && textPart(part.thinking).trim()) {
          push({ kind: "think", text: textPart(part.thinking).replace(/\s+/g, " ").trim() });
        } else if (part.type === "tool_use" && textPart(part.name) === "SendMessage" && !forItems) {
          const input = rec(part.input);
          const message = input.message;
          if (typeof message === "string") {
            const { cleaned, cites } = splitCitations(message);
            const review = VERDICT_LINE_RE.test(cleaned) ? parseReview(cleaned, ts) : null;
            const item: Tmsg = {
              kind: "tmsg",
              ts,
              dir: "out",
              peer: String(input.to ?? ""),
              summary: String(input.summary ?? ""),
              text: review ? "" : cleaned,
            };
            const seq = push(item);
            if (review) push(review);
            for (const cite of cites) push(cite);
            const key = textPart(part.id);
            if (key) {
              tmsgSeqs.set(key, seq);
              tmsgKeyBySeq.set(seq, key);
            }
          } else {
            addSvc(`SendMessage → ${String(input.to ?? "")} · ${textPart(rec(message).type) || tr("render.protocol")}`);
          }
        } else if (part.type === "tool_use" || (forItems && part.type === "server_tool_use")) {
          const name = textPart(part.name) || "tool";
          const input = rec(part.input);
          const id = textPart(part.id) || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
          if (name === "ScheduleWakeup") {
            addWakeup(ts, id, input);
          } else if (isToolSchemaLoader(name)) {
            schemaLoaderCalls.add(id);
          } else {
            const command = familyOf(name) === "shell" ? textPart(input.command) : undefined;
            const lang = familyOf(name) === "read" ? extLang(textPart(input.file_path)) : undefined;
            /* A card's identity is the call's own `mcp__<server>__<tool>` name
             * and nothing else (issue #650). Claude stamps whole assistant
             * records with `attributionMcpServer`/`attributionMcpTool` — the
             * MCP tool that supplied the turn's context — and every sibling
             * tool_use inherits that stamp, so honouring it renders a Bash
             * command or an agent-browser call as "MCP · viewer · Updating
             * pipeline" with the wrong tool's payload underneath. */
            const mcpIdentity = viewerMcpToolUse(name);
            const mcp = mcpIdentity
              ? { ...mcpIdentity, args: input, result: null }
              : undefined;
            registerCall(newToolEvent({ ts, id, tool: name, args: input, engine: "claude", command, lang, mcp }));
          }
        } else if (forItems && calls.has(textPart(part.tool_use_id))) {
          /* The result of a call the provider ran itself. */
          const output = toolOutput(part.content);
          addOutput(textPart(part.tool_use_id), output.text, Boolean(rec(part.content).error_code), undefined, ts, output.blocks, output.rasters);
        } else if (forItems && part.type === "redacted_thinking") addSvc("redacted_thinking");
        else if (forItems && part.type !== "text") addRecord(ts, textPart(part.type), part);
      }
      return;
    }
    if (obj.type === "system" && obj.subtype === "compact_boundary") {
      if (!sidechain) ledger.contaminate();
      const meta = rec(obj.compactMetadata);
      return addCompact(ts, { trigger: textPart(meta.trigger) || undefined, preTokens: num(meta.preTokens) });
    }
    if (forItems && !isClaudeBookkeeping(obj)) {
      if (obj.subtype === "api_error") return addNote([num(obj.retryAttempt), num(obj.maxRetries)].filter((n) => n !== undefined).join("/"), "retry", ts);
      if (obj.type === "system" && textPart(obj.content).trim()) return addNote(redactTranscriptText(textPart(obj.content)).slice(0, RECORD_FIELD_MAX), undefined, ts);
      const body = Object.fromEntries(Object.entries(obj).filter(([key]) => !["uuid", "parentUuid", "sessionId"].includes(key)));
      return addRecord(ts, [textPart(obj.type), textPart(obj.subtype)].filter(Boolean).join(" · "), body);
    }
    addSvc(textPart(obj.type) || tr("render.record"));
  };
  /* OpenClaw needs its own renderer rather than a translation into Claude's
     shape: it stores a tool result as a TOP-LEVEL record with its own
     `toolResult` role, where Claude nests one as a `tool_result` content block
     inside a "user" record. Translating would synthesize user records the
     operator never sent, so this arm calls `addOutput` directly. */
  const renderOpenclaw = (obj: Record<string, unknown>) => {
    const ts = obj.timestamp;
    if (obj.type !== "message") {
      if (obj.type === "model_change") {
        const label = [textPart(obj.provider), textPart(obj.modelId)].filter(Boolean).join(" · ");
        return addSvc(label || "model_change");
      }
      if (obj.type === "thinking_level_change") {
        return addSvc(`thinking · ${textPart(obj.thinkingLevel) || tr("render.record")}`);
      }
      if (obj.type === "custom") return addSvc(textPart(obj.customType) || "custom");
      return addSvc(textPart(obj.type) || tr("render.record"));
    }
    const message = rec(obj.message);
    const content = message.content;
    const role = textPart(message.role);
    if (role === "user") {
      if (typeof content === "string") return addUserText(ts, content);
      for (const part of arr(content)) {
        if (part.type === "text") addUserText(ts, textPart(part.text));
      }
      return;
    }
    if (role === "toolResult") {
      /* The record itself owns the call id; the blocks carry camelCase and
         snake_case aliases of it, which are copies rather than a second id. */
      const callId = textPart(message.toolCallId);
      const isError = message.isError === true;
      const text = arr(content)
        .map((part) => (part.type === "toolResult" ? textPart(part.content) || textPart(part.text) : textPart(part.text)))
        .filter(Boolean)
        .join("\n");
      return addOutput(callId, text, isError, undefined, ts);
    }
    if (role !== "assistant") return void addSvc(role || tr("render.record"));
    /* A record a real provider served may announce a model switch; the
       synthetic ones OpenClaw writes for itself carry labels no provider ran,
       so they never move the displayed pair. */
    if (textPart(message.provider) !== OPENCLAW_SYNTHETIC_PROVIDER) {
      const pair = `${textPart(message.provider)} · ${textPart(message.model)}`;
      if (pair !== openclawModel?.pair) {
        if (openclawModel !== null) {
          openclawModelBoundaries.push(openclawModel.src);
          addSvc(pair);
        }
        openclawModel = { pair, src: curSrc };
      }
    }
    const sourceId = textPart(obj.id) || undefined;
    for (const part of arr(content)) {
      if (part.type === "text" && textPart(part.text).trim()) {
        addProse(ts, textPart(part.text), sourceId);
      } else if (part.type === "thinking" && textPart(part.thinking).trim()) {
        push({ kind: "think", text: textPart(part.thinking).replace(/\s+/g, " ").trim() });
      } else if (part.type === "toolCall") {
        const name = textPart(part.name) || "tool";
        const args = rec(part.arguments ?? part.input);
        const id = textPart(part.id) || "plain-" + nextPushSeq() + "-" + String(ts ?? "");
        const command = familyOf(name) === "shell" ? textPart(args.command ?? args.cmd) : undefined;
        const lang = familyOf(name) === "read" ? extLang(textPart(args.file_path ?? args.path)) : undefined;
        registerCall(newToolEvent({ ts, id, tool: name, args, engine: "openclaw", command, lang }));
      }
    }
  };
  /* GitHub Copilot CLI `events.jsonl` (docs/design/copilot-engine.md 3.2):
     `{type, data, id, timestamp}` records. The schema is unpublished and moves
     between CLI releases, so an unknown type renders nothing and a missing
     field degrades one row. `system.message` is the system prompt and turn
     boundaries are bookkeeping; neither is a row. */
  const registerCopilotCall = (ts: unknown, callId: string, name: string, rawArgs: unknown) => {
    if (!callId || calls.has(callId)) return;
    const tool = copilotFeedToolName(name || "tool");
    const args = copilotToolArgs(name, rec(rawArgs));
    const family = familyOf(tool);
    const command = family === "shell" ? textPart(args.command) || undefined : undefined;
    const lang = family === "read" ? extLang(textPart(args.file_path)) : undefined;
    const mcpIdentity = viewerMcpToolUse(tool);
    const mcp = mcpIdentity ? { ...mcpIdentity, args, result: null } : undefined;
    registerCall(newToolEvent({ ts, id: callId, tool, args, engine: "copilot", command, lang, mcp }));
    const viewed = name === "view" ? rasterImagePath(textPart(args.file_path)) : null;
    if (viewed) copilotViewPaths.set(callId, viewed);
  };
  /* The pictures a Copilot completion handed the model (#2075): each
     `binaryResultsForLlm` entry references a `session.binary_asset` by id. An
     asset that slid out of the loaded window falls back to the file the `view`
     call opened, drawn from disk. */
  const copilotResultImages = (callId: string, result: Record<string, unknown>): ToolOutputBlock[] => {
    const images: ToolOutputBlock[] = [];
    for (const entry of arr(result.binaryResultsForLlm)) {
      const asset = copilotAssets.get(textPart(entry.assetId));
      if (asset) {
        images.push(asset.block);
        continue;
      }
      const inline = toolImageBlock({ source: { media_type: textPart(entry.mimeType), data: textPart(entry.data) } });
      if (inline) images.push(inline);
      else if (textPart(entry.type) === "image" || textPart(entry.mimeType).startsWith("image/")) {
        const path = copilotViewPaths.get(callId);
        if (path && !images.some((image) => image.type === "image" && image.path === path)) images.push({ type: "image", path });
      }
    }
    return images;
  };
  const renderCopilot = (obj: Record<string, unknown>) => {
    const ts = obj.timestamp;
    const data = rec(obj.data);
    const type = textPart(obj.type);
    if (type === "user.message") {
      /* `content` is what was sent; `transformedContent` adds the CLI's own
         datetime preamble and is not shown. */
      return addUserText(ts, textPart(data.content));
    }
    if (type === "assistant.message") {
      const content = textPart(data.content);
      if (content.trim()) addProse(ts, content, textPart(data.messageId) || textPart(obj.id) || undefined);
      for (const request of arr(data.toolRequests)) {
        registerCopilotCall(ts, textPart(request.toolCallId), textPart(request.name), request.arguments);
      }
      return;
    }
    if (type === "tool.execution_start") {
      return registerCopilotCall(ts, textPart(data.toolCallId), textPart(data.toolName), data.arguments);
    }
    if (type === "tool.execution_complete") {
      const result = rec(data.result);
      const exitCode = num(rec(data.shellExecution).exitCode);
      const failed = data.success === false || (exitCode !== undefined && exitCode !== 0);
      const text = textPart(result.content) || textPart(result.detailedContent) || textPart(data.error);
      const images = failed ? [] : copilotResultImages(textPart(data.toolCallId), result);
      const blocks: ToolOutputBlock[] | undefined = images.length ? [...(text ? [{ type: "text" as const, text }] : []), ...images] : undefined;
      return addOutput(textPart(data.toolCallId), text, failed, undefined, ts, blocks);
    }
    if (type === "session.binary_asset") {
      const assetId = textPart(data.assetId);
      if (!assetId || textPart(data.type) !== "image") return;
      const block = toolImageBlock({ source: { media_type: textPart(data.mimeType), data: textPart(data.data) } });
      if (!block) return;
      copilotAssets.delete(assetId);
      copilotAssets.set(assetId, { src: curSrc, block });
      while (copilotAssets.size > COPILOT_ASSET_LIMIT) {
        const oldest = copilotAssets.keys().next().value;
        if (oldest === undefined) break;
        copilotAssets.delete(oldest);
      }
      return;
    }
    if (type === "abort") return addNote(tr("render.turnInterrupted"), "interrupted", ts);
    if (type === "session.model_change") {
      const label = [textPart(data.newModel), textPart(data.reasoningEffort)].filter(Boolean).join(" · ");
      return addSvc(label ? `model · ${label}` : "model_change");
    }
    if (type === "session.start" || type === "session.resume") {
      const label = [textPart(data.selectedModel), textPart(data.reasoningEffort)].filter(Boolean).join(" · ");
      return addSvc(`${type === "session.start" ? "Copilot session" : "Copilot resumed"}${label ? ` · ${label}` : ""}`);
    }
  };
  /* Antigravity CLI (`agy acp`) host-written `events.jsonl`
     (docs/design/antigravity-engine.md §3.2 & §3.5): `{type, data, timestamp}`
     records with normalized Viewer MCP names and explicit stop-reason notes. */
  const registerAntigravityCall = (ts: unknown, callId: string, name: string, rawArgs: unknown) => {
    if (!callId || calls.has(callId)) return;
    const tool = antigravityFeedToolName(name || "tool");
    const args = antigravityToolArgs(rec(rawArgs));
    const family = familyOf(tool);
    const command = family === "shell" ? textPart(args.command) || undefined : undefined;
    const lang = family === "read" ? extLang(textPart(args.file_path)) : undefined;
    const mcpIdentity = viewerMcpToolUse(tool);
    const mcp = mcpIdentity ? { ...mcpIdentity, args, result: null } : undefined;
    registerCall(newToolEvent({ ts, id: callId, tool, args, engine: "antigravity", command, lang, mcp }));
  };
  const renderAntigravity = (obj: Record<string, unknown>) => {
    const ts = obj.timestamp;
    const data = rec(obj.data);
    const type = textPart(obj.type);
    if (type === "user.message") {
      return addUserText(ts, textPart(data.content));
    }
    if (type === "assistant.message") {
      const content = textPart(data.content);
      if (content.trim()) addProse(ts, content, textPart(data.messageId) || textPart(obj.id) || undefined);
      for (const request of arr(data.toolRequests)) {
        registerAntigravityCall(ts, textPart(request.toolCallId), textPart(request.name), request.arguments);
      }
      return;
    }
    if (type === "tool.execution_start") {
      return registerAntigravityCall(ts, textPart(data.toolCallId), textPart(data.toolName) || textPart(data.kind), data.arguments);
    }
    if (type === "tool.execution_complete") {
      const result = rec(data.result);
      const exitCode = num(data.exitCode) ?? num(rec(data.shellExecution).exitCode);
      const failed = data.isError === true || data.status === "failed" || data.success === false || (exitCode !== undefined && exitCode !== 0);
      const text = textPart(data.output) || textPart(result.content) || textPart(result.detailedContent) || textPart(data.error);
      return addOutput(textPart(data.toolCallId), text, failed, undefined, ts);
    }
    if (type === "abort") return addNote(tr("render.turnInterrupted"), "interrupted", ts);
    if (type === "session.quota_exhausted") {
      const message = redactTranscriptText(textPart(data.message)) || "Antigravity quota reached";
      const resetsAt = typeof data.resetsAt === "number" && Number.isFinite(data.resetsAt)
        ? new Date(data.resetsAt * 1000).toISOString()
        : "";
      return void push({ kind: "note", text: resetsAt ? `${message} (resets at ${resetsAt})` : message });
    }
    if (type === "session.error") {
      const message = redactTranscriptText(textPart(data.message) || textPart(data.error)) || "Antigravity turn error";
      return void push({ kind: "note", text: message });
    }
    if (type === "session.model_change") {
      const label = [textPart(data.model) || textPart(data.newModel) || textPart(data.baseModel), textPart(data.effort) || textPart(data.reasoningEffort)].filter(Boolean).join(" · ");
      return addSvc(label ? `model · ${label}` : "model_change");
    }
    if (type === "session.start" || type === "session.resume") {
      const label = [textPart(data.model) || textPart(data.baseModel) || textPart(data.selectedModel), textPart(data.effort) || textPart(data.reasoningEffort)].filter(Boolean).join(" · ");
      return addSvc(`${type === "session.start" ? "Antigravity session" : "Antigravity resumed"}${label ? ` · ${label}` : ""}`);
    }
  };
  /* Job .output logs echo the final review/citation block as bare lines after the
     [codex] stream ends; collect that run so it renders as one structured card
     instead of per-line raw rows. Falls back to the old raw rows when the block
     turns out not to be structured. A block still open at the window end is
     previewed transiently by the snapshot (pendingPlainItems) and committed
     only when its terminator arrives — an incremental feed must not consume
     state it may need for the block's continuation. */
  const rawLinesInto = (emit: (item: Item) => void) => (segment: string) => {
    for (const raw of segment.split("\n")) {
      if (raw.trim()) emit({ kind: "raw", text: redactSecrets(raw), err: /error|failed|traceback|exception/i.test(raw) });
    }
  };
  const flushPlainBlock = () => {
    if (!plainBlock) return;
    const text = plainBlock.lines.join("\n").trim();
    plainBlock = null;
    if (!text) return;
    const pushRawLines = rawLinesInto(push);
    if (!pushStructured(null, text, pushRawLines)) pushRawLines(text);
  };
  const pendingPlainItems = (): Item[] => {
    if (!plainBlock) return [];
    const text = plainBlock.lines.join("\n").trim();
    if (!text) return [];
    const out: Item[] = [];
    const emit = (item: Item) => out.push(item);
    const fallback = rawLinesInto(emit);
    if (!pushStructured(null, text, fallback, emit)) fallback(text);
    return out;
  };
  const renderPlain = (rawLine: string) => {
    // Shell .output files carry terminal ANSI/OSC escapes; strip them for display.
    const line = rawLine.replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    if (plainBlock) {
      if (/^\[codex\]/.test(line)) flushPlainBlock();
      else {
        plainBlock.lines.push(line);
        snapshot = null;
        return;
      }
    }
    if (/Assistant message$/.test(line)) return;
    const m = line.match(/^\[([^\]]+)\]\s*(.*)$/);
    const ts = m?.[1] ?? null;
    const rest = m?.[2] ?? line;
    if (!rest || /^Assistant message captured/.test(rest)) return;
    if (!m && (VERDICT_LINE_RE.test(line) || line.startsWith("<oai-mem-citation>"))) {
      plainBlock = { lines: [line], src: curSrc };
      snapshot = null;
      return;
    }
    if (/^Running command: /.test(rest)) return void addShell(ts, rest.replace(/^Running command: /, "").replace(/^\/usr\/bin\/zsh -lc /, ""));
    if (/^Command (completed|failed)/.test(rest)) {
      /* A job log carries no stdout: attach only the status line. The absent
         output surfaces as the compact "no output captured" chip in the card,
         replacing the old apology paragraph (issue #9 §6). */
      if (lastPlainCall) attach(lastPlainCall, rest, /^Command failed/.test(rest), undefined, ts);
      return;
    }
    if (/^Applying \d+ file/.test(rest)) {
      /* A job log only announces the patch — no output record ever carries this
         id. Emit it already-complete (like a statically-parsed nested call) and
         skip registerCall, so it never sits spinning "executing…" forever. */
      const event = newToolEvent({ ts, id: "plain-" + nextPushSeq() + "-" + String(ts ?? ""), tool: "apply_patch", engine: "codex", summary: rest });
      return void push({ ...event, status: "ok", statusLabel: "ok" });
    }
    if (m && !/^(Running|Command|Applying)/.test(rest)) return addProse(ts, rest);
    if (pushBlobIfHuge(line)) return;
    push({ kind: "raw", text: redactSecrets(line), err: /error|failed|traceback|exception/i.test(line) });
  };
  const consume = (line: string, decoded?: { obj: unknown; native: string; malformed?: boolean }) => {
    emittedThisRecord.length = 0;
    nativeRecordKey = decoded?.native ?? (cfg.fmt === "claude" || cfg.fmt === "codex" ? `native:${messageTextDigest(line)}` : undefined);
    if (lineFilter && !line.toLowerCase().includes(lineFilter)) {
      frontier.reasoningBoundary = history ? curSrc + 0.5 : frontier.reasoningBoundary + 1;
      return;
    }
    if (jsonl) {
      let obj: unknown;
      try {
        if (decoded?.malformed) { addRecord(null, "malformed_record", { source: line }); return; }
        obj = decoded ? decoded.obj : JSON.parse(line);
      } catch {
        addRecord(null, "malformed_record", { source: line });
        return;
      }
      try {
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          const record = obj as Record<string, unknown>;
          const tracksTurns = cfg.fmt === "claude" || cfg.fmt === "codex";
          const facts = tracksTurns ? normalize("turn", record, () => classifyTurnRecord(record, cfg.fmt === "codex")) : null;
          if (facts) {
            if (facts.timestampMs !== null) frontier.latestTurnTimestamp = facts.timestampMs;
            if (facts.starts) beginTurn(facts.timestampMs);
            else if (facts.assistantRecord && !facts.fails && frontier.turnFailed) recoverFailedTurn();
          }
          if (cfg.fmt === "claude") renderClaude(record);
          else if (cfg.fmt === "openclaw") renderOpenclaw(record);
          else if (cfg.fmt === "copilot") renderCopilot(record);
          else if (cfg.fmt === "antigravity") renderAntigravity(record);
          else if (cfg.fmt === "opencode") {
            const text = textPart(record.text);
            if (record.role === "user" && text.trim()) push({ kind: "user", ts: record.timestamp, text });
            else if (record.role === "assistant") addProse(record.timestamp, text, textPart(record.id) || undefined);
          }
          else renderCodex(record);
          if (facts?.fails) finishTurn(true);
          else if (facts?.closes) finishTurn(false);
        } else addRecord(null, "malformed_record", { value: obj });
      } catch (error) {
        const recordType = redactTranscriptText(textPart(rec(obj).type)).slice(0, 120) || "unknown";
        const message = redactTranscriptText(error instanceof Error ? error.message : String(error)).slice(0, 1000);
        // The window index is no line of the transcript: it starts mid-file,
        // moves as the cap trims and is negative for prepended history.
        const processingError = { recordType, message };
        // Do not call translation or tool-card code again in its failure path.
        // The raw fallback also stays readable outside the conversation surface.
        push({ kind: "raw", err: true, processingError,
          text: `Record processing failed (${recordType}): ${message}` });
      }
    } else renderPlain(line);
  };

  const reset = (start: number) => {
    ledger.reset(start > 0);
    entries.length = 0;
    quiet.length = 0;
    frontier.conversationCwd = cfg.cwd ?? "";
    frontier.reasoningBoundary = 0;
    frontier.reasoningTurnId = "";
    reasoningSeqs.clear();
    calls.clear();
    setExecWindow(null);
    pendingExecs.clear();
    frontier.execPairingOverflow = false;
    representedExecs.clear();
    viewedImagePaths.clear();
    copilotAssets.clear();
    copilotViewPaths.clear();
    agentCalls.clear();
    sessionOwners.clear();
    tmsgSeqs.clear();
    tmsgKeyBySeq.clear();
    hiddenSvcBySrc.clear();
    hiddenServiceCount = 0;
    frontier.codexAssistantRecord = null;
    pendingUserBuckets.clear();
    pendingUsersById.clear();
    frontier.unstructuredUsers = null;
    frontier.codexCompacted = null;
    openclawModel = null;
    openclawModelBoundaries = [];
    plainBlock = null;
    lastPlainCall = null;
    wakeupCalls.length = 0;
    prevGroups = new Map();
    frontier.turnStartedAt = null;
    frontier.turnHasStart = false;
    frontier.turnStartedSrc = null;
    frontier.turnOpen = false;
    frontier.turnResponseSeq = null;
    frontier.turnFailed = false;
    frontier.failedResponseSeq = null;
    frontier.latestTurnTimestamp = null;
    snapshot = null;
    /* The sequential parser keeps counting across resets for fallback IDs. */
  };

  /** The quiet-point join remains the path for other formats. Codex hands
      its active state over through source-ordered journal dependencies. */
  const quietSignature = (): string | null => {
    if (!jsonl || frontier.turnOpen || frontier.failedResponseSeq !== null || plainBlock || lastPlainCall
      || frontier.codexAssistantRecord || frontier.codexCompacted || frontier.execWindow || pendingExecs.size || frontier.execPairingOverflow
      || openclawModel || copilotAssets.size) return null;
    const held = ledger.signature();
    if (held === null) return null;
    return [frontier.conversationCwd, frontier.reasoningTurnId, frontier.turnFailed ? 1 : 0, frontier.latestTurnTimestamp ?? "", imageResultId ?? "", held].join("\u0001");
  };
  const recordQuiet = () => {
    const sig = quietSignature();
    if (sig !== null) quiet.push({ line: curSrc, sig, boundary: frontier.reasoningBoundary });
  };

  /** True when no call or outgoing message born before `from` still waits for
      its result: one that does would be answered by a line the older page
      alone cannot see. */
  const settledSince = (from: number): boolean => {
    for (const rec of calls.values()) {
      if (rec.event.status !== "run") continue;
      const entry = entries[entryIndex(rec.seq)];
      if (!entry || entry.bornSrc < from) return false;
    }
    for (const seq of tmsgSeqs.values()) {
      const entry = entries[entryIndex(seq)];
      if (entry && entry.bornSrc < from && entry.item.kind === "tmsg" && entry.item.delivery === undefined) return false;
    }
    return true;
  };

  const parseHead = (lines: string[], start: number, from: number, limit: number, budget: number, stops: readonly QuietPoint[], seqBase: number): HeadState | null => {
    reset(start);
    lastStart = start;
    /* Row numbers also seed the ids of events a record gave none, so this
       session counts from past every number the one it joins has used. */
    pushSeq = seqBase;
    let next = 0;
    let overlap = 0;
    for (let i = 0; i < lines.length && start + i < limit; i += 1) {
      curSrc = start + i;
      consume(lines[i]!);
      recordQuiet();
      if (curSrc >= from) {
        overlap += lines[i]!.length;
        if (overlap > budget) return null;
      }
      while (next < stops.length && stops[next]!.line < curSrc) next += 1;
      if (next >= stops.length) return null;
      const stop = stops[next]!;
      const mine = quiet[quiet.length - 1];
      if (stop.line === curSrc && mine?.line === curSrc && mine.sig === stop.sig && settledSince(from)) {
        return { line: curSrc, entries: entries.slice(), quiet: quiet.slice(), calls, wakeupCalls: wakeupCalls.slice(), reasoningSeqs, tmsgSeqs,
          tmsgKeyBySeq, agentCalls, sessionOwners, viewedImagePaths, copilotViewPaths, representedExecs: new Set(representedExecs), schemaLoaderCalls, hiddenSvcBySrc };
      }
    }
    return null;
  };

  /** Replaces what lines up to `head.line` produced with the rows and lookups
      of a session that parsed them from an earlier start. Everything this
      session holds past that line is kept as it is, identity included. */
  const adoptHead = (head: HeadState): boolean => {
    const join = quiet.find((point) => point.line === head.line);
    if (!join || !head.entries.length) return false;
    let dropped = 0;
    while (dropped < entries.length && entries[dropped]!.bornSrc <= head.line) {
      if (entries[dropped]!.src > head.line) return false;
      dropped += 1;
    }
    const keptSeq = entries.length ? entries[0]!.seq + dropped : pushSeq;
    const shift = keptSeq - head.entries.length - head.entries[0]!.seq;
    const boundaryShift = join.boundary - head.quiet[head.quiet.length - 1]!.boundary;
    const lifted = head.entries.map((entry) => ({ ...entry, seq: entry.seq + shift, reasoningBoundary: entry.reasoningBoundary + boundaryShift }));
    const shiftedRecs = new Set<CallRec>([...head.calls.values(), ...head.wakeupCalls]);
    for (const rec of shiftedRecs) rec.seq += shift;

    const merged = lifted.concat(entries.slice(dropped));
    entries.length = 0;
    for (const entry of merged) entries.push(entry);

    const mergedQuiet = head.quiet.map((point) => ({ ...point, boundary: point.boundary + boundaryShift }));
    for (const point of quiet) if (point.line > head.line) mergedQuiet.push(point);
    quiet.length = 0;
    for (const point of mergedQuiet) quiet.push(point);

    for (const [id, rec] of calls) if (rec.seq < keptSeq && !head.calls.has(id)) calls.delete(id);
    for (const [id, rec] of head.calls) calls.set(id, rec);
    for (const [id, seq] of reasoningSeqs) if (seq < keptSeq && !head.reasoningSeqs.has(id)) reasoningSeqs.delete(id);
    for (const [id, seq] of head.reasoningSeqs) reasoningSeqs.set(id, seq + shift);
    for (const [key, seq] of tmsgSeqs) if (seq < keptSeq) { tmsgSeqs.delete(key); tmsgKeyBySeq.delete(seq); }
    for (const [key, seq] of head.tmsgSeqs) { tmsgSeqs.set(key, seq + shift); tmsgKeyBySeq.set(seq + shift, key); }
    for (const [agent, id] of agentCalls) if (!calls.has(id)) agentCalls.delete(agent);
    for (const [agent, id] of head.agentCalls) if (!agentCalls.has(agent) && calls.has(id)) agentCalls.set(agent, id);
    for (const [raw, owner] of head.sessionOwners) {
      const held = sessionOwners.get(raw);
      if (held === undefined) { sessionOwners.set(raw, owner); continue; }
      /* One session, one private token: the older page's rows adopt this one. */
      for (const rec of shiftedRecs) if (sessionOwnership.get(rec.event) === owner) sessionOwnership.set(rec.event, held);
      for (const entry of lifted) if (entry.item.kind === "tool" && sessionOwnership.get(entry.item) === owner) sessionOwnership.set(entry.item, held);
    }
    for (const [id, path] of head.viewedImagePaths) if (!viewedImagePaths.has(id)) viewedImagePaths.set(id, path);
    for (const [id, path] of head.copilotViewPaths) if (!copilotViewPaths.has(id)) copilotViewPaths.set(id, path);
    for (const id of head.representedExecs) representedExecs.add(id);
    for (const id of head.schemaLoaderCalls) schemaLoaderCalls.add(id);
    for (const id of viewedImagePaths.keys()) if (!calls.has(id)) viewedImagePaths.delete(id);
    for (const id of copilotViewPaths.keys()) if (!calls.has(id)) copilotViewPaths.delete(id);

    const hidden = new Map(head.hiddenSvcBySrc);
    for (const [src, count] of hiddenSvcBySrc) if (src > head.line) hidden.set(src, count);
    hiddenSvcBySrc.clear();
    hiddenServiceCount = 0;
    for (const [src, count] of hidden) { hiddenSvcBySrc.set(src, count); hiddenServiceCount += count; }

    const wakeups = head.wakeupCalls.concat(wakeupCalls.filter((rec) => rec.seq >= keptSeq));
    wakeupCalls.length = 0;
    for (const rec of wakeups) wakeupCalls.push(rec);
    recomputeWakeupStates();
    snapshot = null;
    return true;
  };

  /** Tries to take an older page without parsing the window again: a session
      parses the page and the lines after it up to the first clean point this
      session also reached, and only the rows before that point are replaced. */
  const joinStats = { joined: 0, rebuilt: 0, joinedLines: 0 };
  const joinOlder = (lines: string[], start: number, seen: number): boolean => {
    const from = lastStart;
    const stops = quiet.filter((point) => point.line >= from + JOIN_SEAM_LINES);
    if (!stops.length) return false;
    let pageChars = 0;
    for (let i = 0; i < from - start; i += 1) pageChars += lines[i]!.length;
    const head = createFeedSession(cfg);
    const found = sessionInternals.get(head)!.parseHead(lines, start, from, seen, Math.max(JOIN_OVERLAP_MIN_CHARS, pageChars), stops, pushSeq);
    if (found === null || !adoptHead(found)) return false;
    joinStats.joined += 1;
    joinStats.joinedLines += found.line + 1 - start;
    return true;
  };

  /** Evicts entries and state owned by lines that left the window. Returns
      true when a pending plain block lost its opening line — sequential state
      that cannot be resumed, so the caller re-parses the window whole. */
  const dropBefore = (start: number): boolean => {
    const crossedEchoSeam = entries.some((entry) => entry.bornSrc < start && entry.src >= start);
    const crossedOpenTurn = frontier.turnOpen && frontier.turnStartedSrc !== null && frontier.turnStartedSrc < start;
    const orphaned: string[] = [];
    let staleQuiet = 0;
    while (staleQuiet < quiet.length && quiet[staleQuiet].line < start) staleQuiet += 1;
    if (staleQuiet) quiet.splice(0, staleQuiet);
    while (entries.length && entries[0].src < start) {
      const gone = entries.shift()!;
      snapshot = null;
      if (gone.item.kind === "think" && gone.item.sourceId) reasoningSeqs.delete(gone.item.sourceId);
      if (gone.item.kind === "tool") {
        const callRec = calls.get(gone.item.id);
        /* A later tool_result for an evicted call now falls back to the svc
           row, exactly like a full re-parse of the shortened window would. */
        if (callRec && callRec.seq === gone.seq) {
          calls.delete(gone.item.id);
          orphaned.push(...ledger.forget(gone.item.id));
        }
      }
      const tkey = tmsgKeyBySeq.get(gone.seq);
      if (tkey !== undefined) {
        tmsgKeyBySeq.delete(gone.seq);
        if (tmsgSeqs.get(tkey) === gone.seq) tmsgSeqs.delete(tkey);
      }
    }
    /* Rows a now-evicted code-mode exec stood for fall back to the estimate of
       their own result, as a re-parse of the shortened window would show: it has
       no exec to take a share from. */
    for (const id of orphaned) {
      const callRec = calls.get(id);
      if (!callRec?.event.contextTokens) continue;
      const { contextTokens: _stale, ...rest } = callRec.event;
      const event = retainSessionOwner(rest, sessionOwnership.get(callRec.event));
      callRec.event = event;
      const idx = entryIndex(callRec.seq);
      if (idx >= 0 && idx < entries.length && entries[idx].item.kind === "tool") {
        entries[idx] = { ...entries[idx], item: event };
        snapshot = null;
      }
      ledger.estimate(id);
    }
    for (const [src, count] of hiddenSvcBySrc) {
      if (src >= start) break;
      hiddenServiceCount -= count;
      hiddenSvcBySrc.delete(src);
      snapshot = null;
    }
    if (frontier.codexAssistantRecord && frontier.codexAssistantRecord.src < start) frontier.codexAssistantRecord = null;

    if (frontier.codexCompacted && frontier.codexCompacted.src < start) frontier.codexCompacted = null;
    if (openclawModel && openclawModel.src < start) openclawModel = null;
    const openclawBoundaryEvicted = openclawModelBoundaries.some((src) => src < start);
    openclawModelBoundaries = openclawModelBoundaries.filter((src) => src >= start);
    if (lastPlainCall && entryIndex(lastPlainCall.seq) < 0) lastPlainCall = null;
    for (const id of pendingExecs) if (!calls.has(id)) pendingExecs.delete(id);
    for (const id of representedExecs) if (!calls.has(id)) representedExecs.delete(id);
    for (const id of viewedImagePaths.keys()) if (!calls.has(id)) viewedImagePaths.delete(id);
    for (const id of copilotViewPaths.keys()) if (!calls.has(id)) copilotViewPaths.delete(id);
    for (const [assetId, asset] of copilotAssets) if (asset.src < start) copilotAssets.delete(assetId);
    for (const [agent, id] of agentCalls) if (!calls.has(id)) agentCalls.delete(agent);
    if (frontier.execWindow && !calls.has(frontier.execWindow.id)) setExecWindow(null);
    /* Drop wakeup calls whose entry slid out of the window; recompute so the
       active/superseded assignment matches a fresh parse of the shortened
       window. */
    let wakeupsEvicted = false;
    for (let i = wakeupCalls.length - 1; i >= 0; i -= 1) {
      if (entryIndex(wakeupCalls[i].seq) < 0) { wakeupCalls.splice(i, 1); wakeupsEvicted = true; }
    }
    if (wakeupsEvicted) recomputeWakeupStates();
    return crossedEchoSeam || crossedOpenTurn || openclawBoundaryEvicted || (plainBlock !== null && plainBlock.src < start);
  };

  /* Collapses a run of >=2 consecutive foldable tool entries into one cmd-group
     item so a long unbroken tool series reads as a single summary line. Every
     tool event folds (Read/Bash/Edit/diff-bodied/orchestration alike). A durable,
     source-identified reasoning row breaks the run so its chronological position
     remains visible when a live turn settles; legacy anonymous thinking keeps
     its established absorbed behavior. Every other non-tool row breaks the run.
     The live trailing run folds whole — the in-flight (`run`) calls included —
     into one aggregate marked `active`, which the card renders expanded so every
     command and output shows immediately (issue #475). An interior or settled
     run folds the same way but with `active: false`. A group whose members'
     events are all identity-equal to the previous snapshot's — and whose active
     lifecycle matches — is reused as-is, keeping its card memoized. */
  const buildSnapshot = (isLive: boolean): FeedSnapshot => {
    /* One delivery, one row: an input Claude journaled both as a mid-turn
       `queued_command` attachment and as a user record names the same engine
       id on each, so only the first record in the window that names it keeps
       its rows, whether they render as the operator's bubble or a system row.
       Every row of one record shares that id, so it is compared per source
       line. */
    const deliveredBy = new Map<string, number>();
    const repeatedDeliveries = new Set<number>();
    for (const entry of entries) {
      const id = entry.deliveryId;
      if (!id) continue;
      const first = deliveredBy.get(id);
      if (first === undefined) deliveredBy.set(id, entry.bornSrc);
      else if (first !== entry.bornSrc) repeatedDeliveries.add(entry.bornSrc);
    }
    const visibleEntries = entries.filter(entry => !(entry.item.kind === "tool" && representedExecs.has(entry.item.id))
      && !repeatedDeliveries.has(entry.bornSrc));
    const out: FeedEntry[] = [];
    const nextGroups = new Map<number, CmdGroupItem>();
    const anchorOrdinals = new Map<string, number>();
    const anchorKey = (entry: StoredEntry, prefix: "row" | "group") => {
      const source = `${prefix}:${entry.src}`;
      const ordinal = anchorOrdinals.get(source) ?? 0;
      anchorOrdinals.set(source, ordinal + 1);
      return `${source}:${ordinal}`;
    };
    /* The React key names the transcript line that created the row, so a
       re-parse of the same lines (an older page prepended, a reset) hands every
       surviving row the key it had and React keeps its DOM. The internal row
       number keeps counting across resets and cannot serve: it would remount
       the whole feed on every prepend. */
    const keyOrdinals = new Map<string, number>();
    const rowKey = (entry: StoredEntry, prefix: "r" | "g") => {
      const source = `${prefix}:${entry.bornSrc}`;
      const ordinal = keyOrdinals.get(source) ?? 0;
      keyOrdinals.set(source, ordinal + 1);
      return `${source}:${ordinal}`;
    };
    let i = 0;
    while (i < visibleEntries.length) {
      const head = visibleEntries[i];
      if (!forItems && head.item.kind === "think" && head.item.sourceId) {
        const members: ReasoningMember[] = [];
        let j = i;
        while (j < visibleEntries.length) {
          const cur = visibleEntries[j];
          if (cur.item.kind !== "think" || !cur.item.sourceId || cur.reasoningBoundary !== head.reasoningBoundary) break;
          members.push({ sourceId: cur.item.sourceId, anchorKey: anchorKey({ ...cur, src: cur.bornSrc }, "row"), text: cur.item.text,
            availability: cur.item.text ? "available" : "unavailable" });
          j += 1;
        }
        const text = members.map((member) => member.text).filter(Boolean).join("\n\n");
        out.push({ anchorKey: members[0].anchorKey, key: rowKey(head, "r"),
          item: { ...head.item, text, members, availability: text ? "available" : "unavailable" } });
        i = j;
        continue;
      }
      if (forItems || !foldableTool(head.item)) {
        out.push({
          anchorKey: anchorKey(head, "row"),
          key: rowKey(head, "r"),
          item: head.item,
          ...(head.responseDurationMs !== undefined ? { responseDurationMs: head.responseDurationMs } : {}),
          ...(head.submissionDedup ? { submissionDedup: head.submissionDedup } : {}),
          ...(head.deliveryId && head.item.kind === "image" ? { deliveryId: head.deliveryId } : {}),
          ...(forItems ? { src: head.bornSrc } : {}),
        });
        i += 1;
        continue;
      }
      let j = i;
      const toolEntries: { idx: number; seq: number; item: ToolEvent }[] = [];
      while (j < visibleEntries.length) {
        const cur = visibleEntries[j];
        if (foldableTool(cur.item)) toolEntries.push({ idx: j, seq: cur.seq, item: cur.item });
        else if (cur.item.kind !== "think" || cur.item.sourceId) break;
        j += 1;
      }
      /* The whole run folds into one aggregate. When it is the live trailing
         run it is marked active — the card renders it expanded with every
         command and output shown at once (issue #475); an interior or settled
         run folds the same way but inactive, so the card auto-collapses it to
         the compact summary. */
      const isLiveTail = isLive && j === visibleEntries.length;
      const foldCount = toolEntries.length;
      if (foldCount >= CMD_GROUP_MIN) {
        const grouped = toolEntries.slice(0, foldCount);
        const groupEnd = grouped[grouped.length - 1].idx + 1;
        const gkey = grouped[0].seq;
        const prev = prevGroups.get(gkey);
        let group: CmdGroupItem;
        if (prev && prev.active === isLiveTail && prev.calls.length === grouped.length && grouped.every((entry, k) => prev.calls[k] === entry.item)) {
          group = prev;
        } else {
          const byTool: Record<string, number> = {};
          let okCount = 0;
          let errCount = 0;
          const contextTokens = sumContextTokens(grouped.map((entry) => entry.item));
          let groupEndedAt = grouped.at(-1)?.item.endTs ?? grouped.at(-1)?.item.ts;
          let groupEndedAtMs = timestampMilliseconds(groupEndedAt);
          for (const entry of grouped) {
            const tool = toolBucket(entry.item);
            byTool[tool] = (byTool[tool] ?? 0) + 1;
            if (entry.item.status === "ok") okCount += 1;
            else if (entry.item.status === "err") errCount += 1;
            const candidate = entry.item.endTs ?? entry.item.ts;
            const candidateMs = timestampMilliseconds(candidate);
            if (candidateMs !== null && (groupEndedAtMs === null || candidateMs > groupEndedAtMs)) {
              groupEndedAt = candidate;
              groupEndedAtMs = candidateMs;
            }
          }
          group = {
            kind: "cmd-group",
            ids: grouped.map((entry) => entry.item.id),
            calls: grouped.map((entry) => entry.item),
            t0: grouped[0]?.item.ts,
            t1: groupEndedAt,
            byTool,
            okCount,
            errCount,
            hasErr: errCount > 0,
            ...(contextTokens ? { contextTokens } : {}),
            active: isLiveTail,
          };
        }
        nextGroups.set(gkey, group);
        out.push({ anchorKey: anchorKey(head, "group"), key: rowKey(head, "g"), item: group });
        i = groupEnd;
      } else {
        out.push({ anchorKey: anchorKey(head, "row"), key: rowKey(head, "r"), item: head.item });
        i += 1;
      }
    }
    prevGroups = nextGroups;
    pendingPlainItems().forEach((item, idx) => out.push({ anchorKey: null, key: "pb" + idx, item }));
    return { items: out, hiddenServiceCount };
  };

  const feed = (lines: string[], start: number, isLive: boolean): FeedSnapshot => {
    const end = start + lines.length;
    if (history) {
      const ingest = (from: number, to: number) => {
        for (let source = from; source < to; source += 1) {
          const line = lines[source - start];
          const began = performance.now();
          let obj: unknown;
          let malformed = false;
          // Malformed lines use the same diagnostic row as a one-shot parse.
          try { obj = JSON.parse(line); } catch { malformed = true; }
          // Real IDs in the legacy generated namespace can collide with the
          // counter of a different window. Preserve the one-shot semantics.
          const payload = rec(rec(obj).payload);
          if ([payload.call_id, payload.id, rec(payload.item).id].some(id => /^plain-\d+-/.test(textPart(id)))) throw new CodexHistoryReservedId();
          const decoded = { obj, native: `native:${messageTextDigest(line)}`, malformed };
          history.record(source, () => { curSrc = source; consume(line, decoded); });
          history.stats.rawLines += 1;
          history.stats.rawBytes += new TextEncoder().encode(line).length;
          history.stats.decodeMs += performance.now() - began;
        }
      };
      if (consumedEnd === null) ingest(start, end);
      else {
        ingest(start, Math.min(lastStart, end));
        history.settle();
        ingest(consumedEnd, end);
      }
      history.settle();
      consumedEnd = end;
      lastStart = start;
      const began = performance.now();
      if (!snapshot || snapshotLive !== isLive || projectedRevision !== history.revision) {
        entries.length = 0;
        for (const entry of history.rows<StoredEntry>()) entries.push(entry);
        hiddenServiceCount = 0;
        for (const count of hiddenCodexServices!.values()) hiddenServiceCount += count;
        snapshot = buildSnapshot(isLive);
        snapshotLive = isLive;
        projectedRevision = history.revision;
      }
      history.stats.projectionMs += performance.now() - began;
      return snapshot;
    }
    /* Older history prepended to the window this session already parsed: only
       the page and the seam up to a clean point are parsed again. Anything the
       join cannot vouch for falls through to the whole-window parse below. */
    const seen = consumedEnd;
    const joined = seen !== null && start < lastStart && end >= seen
      && lines[seen - start - 1] === lastConsumedLine && joinOlder(lines, start, seen);
    /* A window that moved backwards (prepended history, truncation reset) or
       past unseen lines cannot be resumed — re-parse it whole. */
    if (consumedEnd === null || (!joined && (end < consumedEnd || start > consumedEnd || start < lastStart))) {
      if (consumedEnd !== null && start < lastStart && end >= consumedEnd) joinStats.rebuilt += 1;
      reset(start);
      consumedEnd = start;
    }
    /* Same window, different bytes: a session that outlives its pane (#1432,
       `feed/sessionPool`) can meet a transcript rewritten in place at the same
       line count. The last consumed line is the cheapest witness; when it no
       longer matches, nothing consumed can be trusted. */
    if (consumedEnd > start && lines[consumedEnd - start - 1] !== lastConsumedLine) {
      reset(start);
      consumedEnd = start;
    }
    lastStart = start;
    if (dropBefore(start)) {
      reset(start);
      consumedEnd = start;
    }
    for (let i = consumedEnd - start; i < lines.length; i += 1) {
      curSrc = start + i;
      consume(lines[i]);
      recordQuiet();
    }
    if (lines.length) lastConsumedLine = lines[lines.length - 1]!;
    consumedEnd = end;
    if (!snapshot || snapshotLive !== isLive) {
      snapshot = buildSnapshot(isLive);
      snapshotLive = isLive;
    }
    return snapshot;
  };

  const session: FeedSession = { feed };
  sessionInternals.set(session, { parseHead, stats: () => ({ ...joinStats, points: quiet.length }) });
  return session;
}

/** One-shot parse of a whole window — a fresh session fed once. */
export function buildFeed(file: FileEntry, lines: string[], showSvc: boolean, lineFilter: string) {
  const session = createFeedSession({ engine: file.engine, fmt: file.fmt, cwd: file.cwd, showSvc, lineFilter });
  const snap = session.feed(lines, 0, file.activity === "live");
  return { items: snap.items.map((entry) => entry.item), hiddenServiceCount: snap.hiddenServiceCount };
}


/** Whether delivery evidence draws a message as the operator's own bubble:
 * the reading `resolveDeliveredItem` gives the message's words. */
function deliveredAsOperator(provenance: import("@/lib/runtime/messageOrigin").DeliveredMessageProvenance): boolean {
  return provenance.origin === "operator" && !provenance.mandate && provenance.channel !== "voice-delegatus";
}

function pictureOwnedBy(entry: FeedEntry, own: boolean): FeedEntry {
  if (entry.item.kind !== "image" || (entry.item.own === true) === own) return entry;
  const { own: _own, ...picture } = entry.item;
  return { ...entry, item: own ? { ...picture, own: true } : picture };
}

/** A batch is split only by the server's ledger evidence. Literal header-shaped
 * input cannot manufacture another author's bubble or hide a transcript row.
 * The same evidence says whose side a delivered picture sits on: a picture
 * goes with the message (or the batch part) its ledger entry names. */
export function splitInboxBatchFeed(
  feed: FeedSnapshot,
  messageFor: (engineMessageId: string) => import("@/lib/runtime/messageOrigin").DeliveredMessageProvenance | undefined,
): FeedSnapshot {
  const seen = new Set<string>();
  const items: FeedEntry[] = [];
  let changed = false;
  // Keep the original image items and source identities; only the recorded
  // image ranges choose which message they accompany.
  const images = new Map<string, FeedEntry[]>();
  for (const e of feed.items) {
    const id = e.deliveryId;
    if (id && e.item.kind === "image") {
      const list = images.get(id) ?? []; list.push(e); images.set(id, list);
    }
  }
  for (const e of feed.items) {
    const id = e.item.kind === "sysmsg" ? e.item.deliveredMessage?.engineMessageId
      : e.deliveryId;
    const message = id ? messageFor(id) : undefined;
    const parts = message?.parts;
    if (!id || !parts?.length) {
      const entry = message ? pictureOwnedBy(e, deliveredAsOperator(message)) : e;
      if (entry !== e) changed = true;
      items.push(entry);
      continue;
    }
    changed = true;
    if (seen.has(id)) continue;
    seen.add(id);
    const ts = e.item.kind === "sysmsg" ? e.item.deliveredMessage!.ts : null;
    for (const [i, part] of parts.entries()) {
      const key = `${e.key}:inbox:${part.operationId}`;
      const own = deliveredAsOperator(part.provenance);
      items.push({ ...e, key, anchorKey: `${e.anchorKey ?? e.key}:inbox:${part.operationId}`,
        item: { kind: "sysmsg", label: "", text: part.text, deliveredMessage: { engineMessageId: id, ts, partIndex: i } } });
      items.push(...(images.get(id) ?? []).slice(part.imageStart, part.imageEnd)
        .map((image, n) => ({ ...pictureOwnedBy(image, own), key: `${key}:image:${n}`, anchorKey: `${key}:image:${n}` })));
    }
  }
  return changed ? { ...feed, items } : feed;
}
