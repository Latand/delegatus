import { createMediaTextStream } from "@/lib/externalRelay/mediaTextStream";
import { redactMediaProjection, redactMediaText } from "@/lib/externalRelay/mediaPrivacy";
import { isNonblockingCodexQuestion } from "./codexAttention";
import { projectCodexAttentionActions } from "./codexAttentionActions";
import { codexAnswerBinding } from "./answerBinding";
import { codexRequestDigest } from "./codexRequestReceipt";
import { codexServerRequestKind } from "./codexServerRequests";
import { RUNTIME_EVENT_PAYLOAD_LIMIT_BYTES, runtimeHostKindForEngine, type RuntimeAttentionKind, type RuntimeAttentionRequest, type RuntimeEngine, type RuntimeEventInput } from "./contracts";
import type { RuntimeEvent } from "./engineHost";
import { visualArgs } from "@/lib/visual/tool";
import { boundedToolArgs } from "./liveTurn";
import { isPermissionRequest, permissionCommandExcerpt } from "./permissionRequests";
import { streamingVoiceDelivery, terminalVoiceResponse } from "./voiceDelivery";

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function text(...values: unknown[]): string | null {
  return values.find((value) => typeof value === "string" && value.trim()) as string | undefined ?? null;
}

function clipped(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  return bytes.byteLength <= maxBytes ? value : `${bytes.subarray(0, maxBytes).toString("utf8")}…`;
}

function boundedValue(value: unknown, maxBytes = 8 * 1024): unknown {
  let serialized: string;
  try { serialized = JSON.stringify(value); } catch { return { truncated: true }; }
  if (Buffer.byteLength(serialized) <= maxBytes) return value;
  const source = record(value);
  return {
    truncated: true,
    ...(text(source.id) ? { id: text(source.id) } : {}),
    ...(text(source.type) ? { type: text(source.type) } : {}),
    ...(text(source.name) ? { name: text(source.name) } : {}),
  };
}

const TRUNCATED_ITEM_STRING_LIMIT = 256;

/** A bounded string form of a terminal-outcome field (a Codex `error` /
    `failure` may be a string or an object): enough to keep the discriminant
    the live turn reads, never the payload. */
function boundedOutcome(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return clipped(value, TRUNCATED_ITEM_STRING_LIMIT);
  try {
    const serialized = JSON.stringify(value);
    return serialized ? clipped(serialized, TRUNCATED_ITEM_STRING_LIMIT) : undefined;
  } catch {
    return undefined;
  }
}

/** The bounded form of one Claude content block: a tool call keeps its identity
    and (by default) a bounded argument projection; a tool result keeps its call
    id and outcome; prose carries nothing the live turn needs (the streamed
    deltas already hold the text). */
function reducedToolBlock(block: JsonObject, keepArgs: boolean): JsonObject | null {
  const type = text(block.type);
  if (type === "tool_use") {
    return {
      type,
      ...(text(block.id) ? { id: text(block.id) } : {}),
      ...(text(block.name) ? { name: text(block.name) } : {}),
      ...(keepArgs ? { input: boundedToolArgs(block.input, text(block.name) ?? "") } : { input: {}, inputOmitted: true }),
    };
  }
  if (type === "tool_result") {
    return {
      type,
      ...(text(block.tool_use_id) ? { tool_use_id: text(block.tool_use_id) } : {}),
      ...(block.is_error === true ? { is_error: true } : {}),
    };
  }
  return null;
}

function projectionBytes(value: JsonObject): number {
  try { return Buffer.byteLength(JSON.stringify(value)); } catch { return Number.POSITIVE_INFINITY; }
}

/**
 * The bounded replacement for an oversized item keeps what the live turn
 * projects (issue #1100): the response identity and EVERY tool call's id and
 * name, so a large `Write`/`Edit` input, a long shell heredoc, or a message of
 * many parallel calls still shows each call as a tool row. Arguments are the
 * first thing to go: a projection that does not fit with bounded arguments is
 * retried with identity-only calls (`inputOmitted`, which the live row reports
 * as omitted arguments); only when even the identities do not fit are the
 * trailing calls dropped, and then the message says how many: `omittedToolCalls`,
 * which the live turn renders as an explicit omission descriptor, and
 * `omittedToolResults`, which settles that many still-running rows as
 * `unknown` (finished, outcome not retained) instead of leaving them spinning.
 * Prose bodies are dropped on purpose: the streamed deltas already carry the
 * text, and a clipped authoritative body would otherwise overwrite them. Codex
 * tool items keep their terminal outcome discriminants (`status`, `exitCode`,
 * `error`, `success`, `failure`) so a failed oversized call never projects as a
 * successful row.
 */
function truncatedItemProjection(source: JsonObject, maxBytes: number): JsonObject {
  const message = record(source.message);
  const blocks = Array.isArray(message.content) ? message.content : Array.isArray(source.content) ? source.content : null;
  const reducedStrings: JsonObject = {};
  for (const key of ["status", "command", "cwd", "tool", "server", "query", "path", "model"]) {
    const candidate = text(source[key]);
    if (candidate) reducedStrings[key] = clipped(candidate, TRUNCATED_ITEM_STRING_LIMIT);
  }
  const outcome: JsonObject = {};
  for (const key of ["error", "success", "failure"]) {
    const bounded = boundedOutcome(source[key]);
    if (bounded !== undefined) outcome[key] = bounded;
  }
  const base: JsonObject = {
    truncated: true,
    ...(text(source.id) ? { id: text(source.id) } : {}),
    ...(text(source.uuid) ? { uuid: text(source.uuid) } : {}),
    ...(text(source.type) ? { type: text(source.type) } : {}),
    ...(text(source.name) ? { name: text(source.name) } : {}),
    ...(typeof source.exitCode === "number" ? { exitCode: source.exitCode } : {}),
    ...reducedStrings,
    ...outcome,
    ...(record(source.arguments) && Object.keys(record(source.arguments)).length
      ? { arguments: boundedToolArgs(source.arguments, text(source.tool) ?? "") }
      : {}),
  };
  if (!blocks) return base;
  const envelope = (content: JsonObject[], omitted: { calls: number; results: number }): JsonObject => ({
    ...base,
    message: {
      ...(text(message.id) ? { id: text(message.id) } : {}),
      ...(text(message.role) ? { role: text(message.role) } : {}),
      content,
      ...(omitted.calls ? { omittedToolCalls: omitted.calls } : {}),
      ...(omitted.results ? { omittedToolResults: omitted.results } : {}),
    },
  });
  const toolBlocks = blocks.map(record).filter((block) => {
    const type = text(block.type);
    return type === "tool_use" || type === "tool_result";
  });
  /* Rung 1: every call with bounded arguments. Rung 2: every call, identity only. */
  for (const keepArgs of [true, false]) {
    const content = toolBlocks.flatMap((block) => {
      const reduced = reducedToolBlock(block, keepArgs);
      return reduced ? [reduced] : [];
    });
    const candidate = envelope(content, { calls: 0, results: 0 });
    if (projectionBytes(candidate) <= maxBytes) return candidate;
  }
  /* Rung 3: the leading identities that fit, with the dropped tail counted.
     A byte estimate picks the cut in one pass; the exact serialization then
     confirms it (and trims the odd block the estimate missed). */
  const identities = toolBlocks.flatMap((block) => {
    const reduced = reducedToolBlock(block, false);
    return reduced ? [reduced] : [];
  });
  const omittedPast = (kept: number) => {
    const dropped = identities.slice(kept);
    return {
      calls: dropped.filter((block) => block.type === "tool_use").length,
      results: dropped.filter((block) => block.type === "tool_result").length,
    };
  };
  let used = projectionBytes(envelope([], omittedPast(0)));
  let kept = 0;
  for (const block of identities) {
    const bytes = projectionBytes(block) + 1;
    if (used + bytes > maxBytes) break;
    used += bytes;
    kept += 1;
  }
  for (;;) {
    const candidate = envelope(identities.slice(0, kept), omittedPast(kept));
    if (projectionBytes(candidate) <= maxBytes || kept === 0) return candidate;
    kept -= 1;
  }
}

/** Room for the figures an item shows, on top of what every item has. Their
    arguments are bounded by their own tool, in characters, and a figure drawn
    live needs them whole. */
const FIGURE_BYTES_MAX = 32 * 1024;
function figureBytes(source: JsonObject): number {
  const message = record(source.message);
  const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
  const figures = [
    visualArgs(text(source.tool) ?? "", source.arguments),
    ...blocks.map((block) => block.type === "tool_use" ? visualArgs(text(block.name) ?? "", block.input) : null),
  ].flatMap((figure) => figure ? [projectionBytes(figure)] : []);
  return Math.min(FIGURE_BYTES_MAX, figures.reduce((total, bytes) => total + bytes, 0));
}

/** An item payload bounded for the journal: small items pass through, an
    oversized one is reduced to its live-turn projection, and a projection that
    is still too large falls back to bare identity. */
function boundedItem(value: unknown, itemBytes = 8 * 1024): unknown {
  value = redactMediaProjection(value);
  const maxBytes = itemBytes + figureBytes(record(value));
  let serialized: string;
  try { serialized = JSON.stringify(value); } catch { return { truncated: true }; }
  if (Buffer.byteLength(serialized) <= maxBytes) return value;
  const projection = truncatedItemProjection(record(value), maxBytes);
  try {
    if (Buffer.byteLength(JSON.stringify(projection)) <= maxBytes) return projection;
  } catch { /* fall through to the bare identity below */ }
  return boundedValue(value, 0);
}

function questionFrom(value: unknown): RuntimeAttentionRequest["question"] | null {
  const source = record(value);
  const prompt = text(source.question, source.prompt);
  if (!prompt) return null;
  const options = Array.isArray(source.options)
    ? source.options.map(record).flatMap((option) => {
      const label = text(option.label);
      return label ? [{ label: clipped(label, 256), ...(text(option.description) ? { description: clipped(text(option.description)!, 256) } : {}) }] : [];
    })
    : undefined;
  return {
    ...(text(source.header) ? { header: clipped(text(source.header)!, 256) } : {}),
    "prompt": clipped(prompt, 512),
    ...(options?.length ? { options } : {}),
    ...(typeof source.multiSelect === "boolean" ? { multiSelect: source.multiSelect } : {}),
    ...(typeof source.isOther === "boolean" ? { isOther: source.isOther } : {}),
    ...(source.isSecret === true ? { isSecret: true } : source.isSecret === false ? { isSecret: false } : {}),
  };
}

/** Host keys are `sessionKeyId`s: `<engine>:<session id>`. */
function engineForHostKey(hostKey: string): RuntimeEngine {
  if (hostKey.startsWith("antigravity:")) return "antigravity";
  return hostKey.startsWith("codex:") ? "codex" : hostKey.startsWith("copilot:") ? "copilot" : "claude";
}

function attentionProjection(engine: RuntimeEngine, event: Extract<RuntimeEvent, { kind: "attention" }>): {
  kind: RuntimeAttentionKind;
  request: RuntimeAttentionRequest;
  turnId: string | null;
  autoResolutionMs?: number;
  isBlocking: boolean;
} {
  const source = record(event.attention);
  const input = record(source.input);
  const questions = Array.isArray(source.questions)
    ? source.questions
    : Array.isArray(input.questions) ? input.questions : [];
  const tool = text(source.tool, source.tool_name, source.toolName);
  const method = event.method;
  const codexKind = engine === "codex" ? codexServerRequestKind(method) : null;
  const kind: RuntimeAttentionKind = codexKind !== null
    ? codexKind === "command" || codexKind === "patch" ? "approval" : codexKind === "question" ? "question" : "permission"
    : method.includes("requestApproval")
    ? "approval"
    : method.includes("requestUserInput") || tool === "AskUserQuestion" || questions.length > 0
      ? "question"
      : "permission";
  const request: RuntimeAttentionRequest = {};
  /* A Claude permission request names its command inside the tool input, and
     says why it asked in `decision_reason` (#2215). */
  const claudePermission = engine === "claude" && isPermissionRequest(source);
  const command = text(source.command, record(source.item).command)
    ?? (claudePermission ? permissionCommandExcerpt(input) : null);
  if (command) request.command = clipped(command, 4 * 1024);
  if (tool) request.tool = clipped(tool, 256);
  const projectedQuestions = questions
    .map(questionFrom)
    .filter((question): question is NonNullable<RuntimeAttentionRequest["question"]> => question !== null);
  const question = projectedQuestions[0] ?? questionFrom(source);
  if (question) request.question = question;
  if (projectedQuestions.length > 0) request.questions = projectedQuestions;
  const title = text(source.title);
  if (title) request.title = clipped(title, 256);
  const detail = text(source.detail, source.message, claudePermission ? source.decision_reason : null);
  if (detail) request.detail = clipped(detail, 2 * 1024);
  if (event.codexReceipt?.protocolError) request.detail = event.codexReceipt.protocolError;
  else if (event.codexReceipt?.recovery) request.detail = event.codexReceipt.recovery.outcome === "callback-unavailable"
    ? "Codex lost this callback when its process ended. This request can no longer receive an answer."
    : "The answer was dispatched, but Codex has not confirmed its resolution. It will not be delivered again.";
  const firstQuestion = record(questions[0]);
  const questionIds = questions.map((candidate) => text(record(candidate).id)).filter((id): id is string => id !== null);
  const protocolInput = tool === "AskUserQuestion"
    && Object.keys(input).length > 0
    && Buffer.byteLength(JSON.stringify(input)) <= 4 * 1024
    ? input
    : null;
  request.protocol = {
    engine,
    method,
    ...(engine !== "codex" && text(firstQuestion.id) ? { questionId: text(firstQuestion.id)! } : {}),
    ...(engine !== "codex" && questionIds.length > 0 ? { questionIds } : {}),
    ...(engine === "codex" ? { responseRef: event.codexReceipt?.requestDigest ?? codexRequestDigest(source) } : {}),
    ...(protocolInput ? { input: protocolInput } : {}),
    ...(event.codexReceipt && !event.codexReceipt.protocolError ? { actions: projectCodexAttentionActions(method, source, event.codexReceipt.requestDigest) } : {}),
  };
  return {
    kind,
    request,
    turnId: text(source.turnId, record(source.turn).id),
    isBlocking: !(engine === "codex" && isNonblockingCodexQuestion(method, source)),
    ...(typeof source.autoResolutionMs === "number" ? { autoResolutionMs: source.autoResolutionMs } : {}),
  };
}

const DELTA_TEXT_LIMIT_BYTES = 8 * 1024;

/**
 * The event pump answers one socket round trip per journal append. A Codex
 * answer streams a delta every few characters, so a 60 000-character final
 * answer was about 6 000 appends; under a loaded Viewer each took 80–200 ms and
 * the journal finished replaying the answer seven minutes after the turn ended.
 * Meanwhile the card kept streaming text and every idle retirement fence was
 * overtaken by those late deltas.
 *
 * Deltas the host has already produced are folded into one delta under the
 * last folded sequence, which is the producer cursor the journal keeps. Only
 * deltas of the same turn under consecutive sequences fold, up to the
 * projection's text bound, and only while the next event is ready, so a live
 * stream is never held back. A folded delta names the text length of each
 * delta it joined, so the journal can drop the ones another writer already
 * recorded under the same cursor.
 *
 * The journal bounds the serialized payload, and JSON doubles a backslash, a
 * quote or a newline, so a fold also ends before its projected payload would
 * pass that budget. The pump retries a refused append with the same event
 * forever, so one oversized fold would hold back the rest of the turn and its
 * end. A delta that ends a fold opens the next one with its own sequence.
 */
export type CoalescedEngineEvent = RuntimeEvent | (Extract<RuntimeEvent, { kind: "delta" }> & { foldedTextLengths: number[] });

export function coalesceReadyEngineDeltas(
  events: AsyncIterator<RuntimeEvent>,
  conversationId = "",
  maxTextBytes = DELTA_TEXT_LIMIT_BYTES,
  maxPayloadBytes = RUNTIME_EVENT_PAYLOAD_LIMIT_BYTES,
): AsyncIterator<CoalescedEngineEvent> {
  // Summed per delta, which is exact for whole text and an upper bound when a
  // surrogate pair is split across two deltas.
  const serializedTextBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
  type Read = { result: IteratorResult<RuntimeEvent> } | { error: unknown };
  let pending: Promise<Read> | null = null;
  let carried: Read | null = null;
  const pull = () => (pending ??= events.next().then((result) => ({ result }), (error: unknown) => ({ error })));
  const settle = (read: Read): IteratorResult<RuntimeEvent> => {
    if ("error" in read) throw read.error;
    return read.result;
  };
  return {
    async next() {
      const first = carried ?? await pull();
      carried = null;
      pending = null;
      const head = settle(first);
      if (head.done || head.value.kind !== "delta") return head;
      let merged = head.value;
      let bytes = Buffer.byteLength(merged.text);
      let payloadBytes = Buffer.byteLength(JSON.stringify({ conversationId, turnId: merged.turnId, text: "" }))
        + serializedTextBytes(merged.text);
      const lengths = [merged.text.length];
      while (true) {
        const ready = await Promise.race([pull(), new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);
        if (!ready) break;
        pending = null;
        const value = "result" in ready && !ready.result.done ? ready.result.value : null;
        /* A fold never joins two text parts: the part key has to survive it. */
        const added = value?.kind === "delta" && value.turnId === merged.turnId && value.seq === merged.seq + 1
          && value.partKey === merged.partKey
          ? Buffer.byteLength(value.text)
          : null;
        const addedPayload = value?.kind === "delta" ? serializedTextBytes(value.text) : 0;
        if (value?.kind !== "delta" || added === null || bytes + added > maxTextBytes
          || payloadBytes + addedPayload > maxPayloadBytes) {
          carried = ready;
          break;
        }
        merged = { ...value, text: merged.text + value.text };
        bytes += added;
        payloadBytes += addedPayload;
        lengths.push(value.text.length);
      }
      return { done: false, value: lengths.length > 1 ? { ...merged, foldedTextLengths: lengths } : merged };
    },
    async return(value?: unknown) {
      carried = null;
      pending = null;
      return await events.return?.(value) ?? { done: true, value: undefined };
    },
  };
}

/** A cursor-only live companion for a durable suffix. The live window
 * already delivered the original text, including any voice response. */
export function clearEngineHostText(event: RuntimeEvent): RuntimeEvent {
  if (event.kind === "delta") return { ...event, text: "" };
  if (event.kind === "item" || event.kind === "voice-chunk") return { kind: "item", turnId: event.turnId, seq: event.seq, phase: "completed", item: {} };
  return event;
}

type LedgerProjection = ((event: RuntimeEvent) => RuntimeEvent) & {
  flushPendingText(turnId?: string | null, kind?: string): string;
  flushPendingEvents(turnId: string | null): RuntimeEvent[];
};

/** Make the durable host-ledger copy safe before its first append. The live
 * event remains untouched in the host window and native engine context. */
export function createEngineHostLedgerProjection(): LedgerProjection {
  const streams = new Map<string, { turnId: string | null; kind: string; text: ReturnType<typeof createMediaTextStream>; tail: (text: string) => RuntimeEvent }>();
  // Refuse excess streams for this projector’s lifetime. Evicting a private
  // context would let its next payload fragment pass as ordinary text.
  let saturated = false;
  const projectText = (turnId: string | null, kind: string, identity: string, source: string, tail: (text: string) => RuntimeEvent) => {
    const key = JSON.stringify([turnId, kind, identity]);
    let stream = streams.get(key);
    if (!stream) {
      if (saturated || streams.size >= 256) { saturated = true; return "[private relay media omitted]"; }
      stream = { turnId, kind, text: createMediaTextStream(), tail };
    }
    const result = stream.text.write(source);
    if (stream.text.pending) { stream.tail = tail; streams.set(key, stream); }
    else streams.delete(key);
    return result;
  };
  const project = ((event: RuntimeEvent) => {
    const projected = redactMediaProjection(event) as RuntimeEvent;
    if (event.kind === "delta") {
      const { turnId, seq, partKey } = event;
      const folded = (event as CoalescedEngineEvent & { foldedTextLengths?: number[] }).foldedTextLengths;
      let offset = 0;
      // Credit belongs to each source delta even when privacy lookbehind moves
      // text into a later part. The journal uses these safe lengths to remove
      // parts a predecessor already committed under the same host cursor.
      const pieces = (folded ?? [event.text.length]).map(length => {
        const source = event.text.slice(offset, offset + length);
        offset += length;
        /* One privacy stream per text part, so a suffix held back for
           lookbehind is released under its own part and never into the next. */
        return projectText(turnId, "delta", partKey ?? "", source, text => ({ kind: "delta", turnId, seq, text, ...(partKey ? { partKey } : {}) }));
      });
      return { ...projected, text: pieces.join(""), ...(folded ? { foldedTextLengths: pieces.map(piece => piece.length) } : {}) };
    }
    if (event.kind === "item" && event.voiceResponse) {
      const { responseId, text } = event.voiceResponse;
      const { turnId, seq, phase } = event;
      return { ...projected, voiceResponse: { responseId, text: projectText(turnId, "voice", responseId, text,
        text => ({ kind: "item", turnId, seq, phase, item: {}, voiceResponse: { responseId: `${responseId}:projection-tail`, text } })) } };
    }
    if (event.kind === "voice-chunk") {
      const { turnId, seq } = event;
      // Response ids change at each speech chunk. The privacy context follows
      // the source turn across those chunks, rather than each delivery id.
      const delivery = { ...event.delivery, responses: [] };
      return { ...projected, delivery: { ...event.delivery, responses: event.delivery.responses.map(({ responseId, text }) => ({
        responseId, text: projectText(turnId, "voice-chunk", "", text,
          text => ({ kind: "voice-chunk", turnId, seq, delivery: streamingVoiceDelivery({ sourceTurnId: turnId, chunkIndex: delivery.streamChunk?.index ?? 0, startOffset: delivery.streamChunk?.endOffset ?? 0, endOffset: (delivery.streamChunk?.endOffset ?? 0) + text.length, text }) })),
      })) } };
    }
    return projected;
  }) as LedgerProjection;
  const drain = (turnId?: string | null, kind?: string): RuntimeEvent[] => {
    const tails: RuntimeEvent[] = [];
    for (const [key, stream] of streams) {
      if ((turnId === undefined || stream.turnId === turnId) && (!kind || stream.kind === kind)) {
        const text = stream.text.finish();
        if (text) tails.push(stream.tail(text));
        streams.delete(key);
      }
    }
    return tails;
  };
  project.flushPendingEvents = turnId => drain(turnId);
  project.flushPendingText = (turnId, kind) => drain(turnId, kind).map(event => event.kind === "delta" ? event.text
    : event.kind === "item" ? event.voiceResponse?.text ?? "" : event.kind === "voice-chunk" ? event.delivery.responses.map(response => response.text).join("") : "").join("");
  return project;
}

export function projectEngineHostEvent(
  conversationId: string,
  hostKey: string,
  event: CoalescedEngineEvent,
): RuntimeEventInput | null {
  const engine = engineForHostKey(hostKey);
  const base = {
    scope: { type: "session" as const, id: conversationId },
    producer: { kind: runtimeHostKindForEngine(engine), eventKey: `engine-host:${hostKey}:${event.seq}` },
  };
  if (event.kind === "turn-started") {
    return { ...base, kind: "turn-started", payload: { conversationId, turnId: event.turnId } };
  }
  if (event.kind === "delta") {
    const text = redactMediaText(clipped(event.text, 8 * 1024));
    const folded = "foldedTextLengths" in event && text === event.text ? { foldedTextLengths: event.foldedTextLengths } : {};
    return { ...base, kind: "delta", payload: { conversationId, turnId: event.turnId, text, ...(event.partKey ? { partKey: event.partKey } : {}) }, ...folded };
  }
  if (event.kind === "voice-transcript") {
    return {
      ...base,
      kind: "voice-transcript",
      payload: {
        conversationId,
        realtimeSessionId: event.realtimeSessionId,
        segmentId: event.segmentId,
        role: event.role,
        text: redactMediaText(clipped(event.text, 16 * 1024)),
        final: event.final,
      },
    };
  }
  if (event.kind === "voice-chunk") {
    return {
      ...base,
      kind: "voice-chunk",
      payload: {
        conversationId,
        turnId: event.turnId,
        voiceDelivery: redactMediaProjection(event.delivery),
      },
    };
  }
  if (event.kind === "item") {
    const voiceResponse = "voiceResponse" in event
      ? event.voiceResponse
      : engine === "codex" && event.phase === "completed"
        ? terminalVoiceResponse(event.item, `engine-host:${hostKey}:${event.seq}`)
        : null;
    const safeVoiceResponse = voiceResponse ? redactMediaProjection(voiceResponse) : null;
    return {
      ...base,
      kind: "item",
      payload: {
        conversationId,
        turnId: event.turnId,
        item: boundedItem(event.item),
        phase: event.phase,
        ...(safeVoiceResponse ? { voiceResponse: safeVoiceResponse } : {}),
      },
    };
  }
  if (event.kind === "turn-ended") {
    return { ...base, kind: "turn-ended", payload: { conversationId, turnId: event.turnId, outcome: event.status } };
  }
  if (event.kind === "native-queue-changed") {
    return { ...base, kind: "native-queue-changed", payload: { conversationId, threadId: event.threadId } };
  }
  /* A recorded check wait is the host's own automatic callback: nobody can
     answer it, and Codex never confirms its reply. Its receipt stays in the
     host's ledger for handover recovery and never becomes operator attention,
     which would hold the session's attention set and block idle work. */
  if ((event.kind === "attention" || event.kind === "attention-resolved") && event.codexReceipt?.gateWait) return null;
  if (event.kind === "attention") {
    if (event.answerDispatch) return null;
    const projected = attentionProjection(engine, event);
    const requestBinding = engine === "codex" ? codexAnswerBinding(event.codexReceipt)
      : event.requestBinding;
    const payload = {
      ...(requestBinding ? { requestBinding } : {}),
      id: event.id,
      conversationId,
      kind: projected.kind,
      state: event.codexReceipt?.dispatch && !event.codexReceipt.recovery ? "resolving" : "open",
      unowned: event.ambiguous === true || record(event.attention).unowned === true || !!event.codexReceipt?.recovery || !!event.codexReceipt?.protocolError,
      createdAt: event.codexReceipt?.receivedAt ?? new Date().toISOString(),
      ...(event.codexReceipt ? { codexReceipt: event.codexReceipt } : {}),
      request: projected.request,
      turnId: projected.turnId,
      isBlocking: projected.isBlocking,
      ...(projected.autoResolutionMs !== undefined ? { autoResolutionMs: projected.autoResolutionMs } : {}),
    };
    // Many questions or policy choices can overflow even after text clipping.
    // Withhold incomplete answer controls; retain the full callback in its ledger.
    if (engine === "codex" && Buffer.byteLength(JSON.stringify(payload)) > RUNTIME_EVENT_PAYLOAD_LIMIT_BYTES) {
      payload.request = { detail: "Codex request exceeds the display budget. Its callback remains pending; answer controls are unavailable." };
      payload.unowned = true;
    }
    return { ...base, kind: "attention", payload };
  }
  if (event.kind === "attention-resolved") {
    /* `attentionId` is the field every reducer keys on (the journal's own
       answer path writes it; the client store reads it). Emitting only `id`
       here meant an engine-originated resolution — a CLI cancellation, an
       answer typed in the terminal, a turn ending past the question — never
       retired the card anywhere (#765). `id` stays for older readers. */
    return {
      ...base,
      kind: "attention-resolved",
      payload: {
        id: event.id,
        attentionId: event.id,
        conversationId,
        state: event.resolution === "turn-ended" ? "cancelled" : "resolved",
        resolution: event.resolution,
        ...(event.answerDigest ? { answerDigest: event.answerDigest } : {}),
        ...(event.requestBinding || event.codexReceipt ? { requestBinding: event.requestBinding ?? codexAnswerBinding(event.codexReceipt) } : {}),
        ...(event.codexReceipt ? { codexReceipt: event.codexReceipt } : {}),
      },
    };
  }
  if (event.kind === "limits") {
    return { ...base, kind: "limits", payload: { conversationId, snapshot: boundedValue(event.snapshot) } };
  }
  if (event.kind === "realtime-delivery-progress") {
    return {
      ...base,
      kind: "voice-delivery-progress",
      payload: {
        conversationId,
        deliveryId: event.deliveryId,
        digest: event.digest,
        responseIndex: event.responseIndex,
        offset: event.offset,
      },
    };
  }
  if (event.kind === "realtime-delivery-acknowledged") {
    return {
      ...base,
      kind: "voice-delivery-acknowledged",
      payload: { conversationId, deliveryId: event.deliveryId, digest: event.digest },
    };
  }
  return null;
}
