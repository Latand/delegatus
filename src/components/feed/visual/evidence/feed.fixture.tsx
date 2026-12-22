"use client";

/*
 * Evidence: visual components in the conversation feed
 * (docs/investigations/intelligent-ui.md, section 6). The production
 * conversation pane (BranchPane and, on a phone, MobileShell around it) over
 * an invented transcript whose assistant answers hold `chart`, `mermaid`,
 * `timeline`, `metrics` and `compare` fences and pipe tables. Nothing here
 * draws a component: the feed's own Markdown renderer does.
 *
 * The query string picks what is shown:
 *   ?view=1..13|twelve|bench&lang=uk|en&theme=light|dark&engine=claude|codex&by=text|tool&phase=live&caption=…
 * `by=tool` shows an example's figures with `show_visual` calls; `phase=live`
 * opens it in the running turn, and `llvVisual.settle()` puts its transcript
 * in the turn's place.
 * `window.llvVisual` lets the driver replace the transcript, feed live
 * deltas through the real live-turn reducer and read the diagram host's trace.
 * See docs/design/intelligent-ui/README.md.
 */

import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { setLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import type { LogTailState } from "@/hooks/useLogTail";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import { setRuntimeBusForTests, setRuntimeUiEnabledForTests, type RuntimeBusState } from "@/hooks/runtimeBus";
import { useIsMobile } from "@/hooks/useIsMobile";
import { BranchPane } from "@/components/BranchPane";
import { ConversationRoleScope } from "@/components/brand/RoleAvatar";
import { MobileBarTitle, MobileShell } from "@/components/mobile/MobileShell";
import { capabilitiesFor } from "@/components/agentCapabilities";
import { setLogFeedDependenciesForTests } from "@/components/logFeedDependencies";
import { setConversationComposerRuntimeDependenciesForTests } from "@/components/conversationComposerRuntime";
import { emptyStore } from "@/components/runtime/runtimeModel";
import { resetOutboxForTests } from "@/components/conversation/outbox";
import { clearDiagramCacheForTests, diagramActivity, diagramTrace } from "@/components/feed/visual/diagramHost";
import { appendRuntimeLiveTurnDelta, completeRuntimeLiveTurnItem, projectRuntimeLiveTurnItem, type RuntimeLiveTurn } from "@/lib/runtime/liveTurn";

import { examples, REAL_TEXT, shownByTool, twelveDiagrams, type Lang, type ShownPart } from "./examples";

const params = new URLSearchParams(location.search);
const LANG: Lang = params.get("lang") === "en" ? "en" : "uk";
const THEME = params.get("theme") === "dark" ? "dark" : "light";
const VIEW = params.get("view") ?? "1";
const ENGINE = params.get("engine") === "codex" ? "codex" : "claude";
const BY_TOOL = params.get("by") === "tool";
const L = (en: string, uk: string) => (LANG === "uk" ? uk : en);

document.documentElement.dataset.theme = THEME;
document.documentElement.lang = LANG;
try { localStorage.setItem("llv_lang", LANG); } catch { /* opaque origin */ }
setLocale(LANG);

/* ---------- the transcript ---------- */

interface Turn { ask: string; answer: string | null }
const partsOf = (answer: string): ShownPart[] => BY_TOOL ? shownByTool(answer) : [{ text: answer }];

const CARD = "conversation_intelligent_ui_prototype";
const TURN = "turn-intelligent-ui";
/* The text part the live deltas name: a Claude message id with its content-block index, a Codex item id. */
const PART = "msg_live:0";
const START = Date.parse("2026-11-30T16:40:00.000Z");
const stamp = (n: number) => new Date(START + n * 20_000).toISOString();
const USAGE = { input_tokens: 120, cache_read_input_tokens: 30000, cache_creation_input_tokens: 0, output_tokens: 90 };

/** A `show_visual` call and its answer, as each engine records them. */
function callRecords(call: Extract<ShownPart, { call: unknown }>["call"], id: string, at: string, message: string): object[] {
  const answered = [{ type: "text", text: "Shown." }];
  if (ENGINE === "codex") return [{ type: "event_msg", timestamp: at, payload: { type: "item_completed", started_at_ms: Date.parse(at), completed_at_ms: Date.parse(at),
    item: { type: "McpToolCall", id, server: "viewer", tool: "show_visual", arguments: call, status: "completed", result: { content: answered } } } }];
  return [
    { type: "assistant", uuid: `a-${id}`, timestamp: at, message: { id: message, role: "assistant", usage: USAGE, content: [{ type: "tool_use", id, name: "mcp__viewer__show_visual", input: call }] } },
    { type: "user", uuid: `r-${id}`, timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: answered }] } },
  ];
}

function transcript(turns: Turn[]): string[] {
  const lines: string[] = [];
  turns.forEach((turn, i) => {
    const at = stamp(i * 2 + 1);
    lines.push(JSON.stringify(ENGINE === "codex"
      ? { type: "event_msg", timestamp: stamp(i * 2), payload: { type: "user_message", message: turn.ask } }
      : { type: "user", uuid: `u-${i}`, timestamp: stamp(i * 2), message: { role: "user", content: turn.ask } }));
    if (ENGINE === "codex") lines.push(JSON.stringify({ type: "event_msg", timestamp: stamp(i * 2), payload: { type: "task_started", turn_id: `turn-${i}` } }));
    const parts = turn.answer === null ? [] : partsOf(turn.answer);
    parts.forEach((part, n) => {
      const last = n === parts.length - 1;
      if ("call" in part) { lines.push(...callRecords(part.call, `call-${i}-${n}`, at, `msg_${i}-${n}`).map((record) => JSON.stringify(record))); return; }
      lines.push(JSON.stringify(ENGINE === "codex"
        ? { type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: part.text }] } }
        : { type: "assistant", uuid: `a-${i}-${n}`, timestamp: at, requestId: `req_${i}`, message: { id: `msg_${i}-${n}`, role: "assistant", stop_reason: last ? "end_turn" : "tool_use", usage: USAGE, content: [{ type: "text", text: part.text }] } }));
    });
    /* Claude answers a tool's result before its turn ends, with no words when there is nothing to add. */
    if (ENGINE === "claude" && parts.length && "call" in parts.at(-1)!) lines.push(JSON.stringify({ type: "assistant", uuid: `a-${i}-end`, timestamp: at,
      message: { id: `msg_${i}-end`, role: "assistant", stop_reason: "end_turn", usage: USAGE, content: [] } }));
    if (ENGINE === "codex" && turn.answer !== null) lines.push(JSON.stringify({ type: "event_msg", timestamp: at, payload: { type: "task_complete", turn_id: `turn-${i}` } }));
  });
  return lines;
}

/** The same answer while its turn runs, through the production live-turn reducer. */
function liveAnswer(answer: string): RuntimeLiveTurn | null {
  return partsOf(answer).reduce<RuntimeLiveTurn | null>((turn, part, n) => {
    if ("text" in part) return appendRuntimeLiveTurnDelta(turn, TURN, part.text, stamp(1), `msg_live-${n}:0`);
    const id = `call-0-${n}`;
    const steps: [object, "started" | "completed"][] = ENGINE === "codex"
      ? [[{ type: "mcpToolCall", id, server: "viewer", tool: "show_visual", arguments: part.call, status: "inProgress" }, "started"], [{ type: "mcpToolCall", id, server: "viewer", tool: "show_visual", arguments: part.call, status: "completed" }, "completed"]]
      : [[{ type: "assistant", uuid: `a-${id}`, message: { id: `msg_0-${n}`, role: "assistant", content: [{ type: "tool_use", id, name: "mcp__viewer__show_visual", input: part.call }] } }, "completed"],
        [{ type: "user", uuid: `r-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Shown." }] } }, "completed"]];
    return steps.reduce((now, [item, phase]) => projectRuntimeLiveTurnItem(now, TURN, item, phase, stamp(1)), turn);
  }, null);
}

const all = examples(LANG, ENGINE);
const example = all.find((entry) => String(entry.number) === VIEW) ?? null;
const PHASE_LIVE = params.get("phase") === "live";
const live = example?.mode === "live-open" || PHASE_LIVE;

/* A real turn streamed: the question, then the answer the driver feeds as live deltas. */
const STREAM = VIEW === "stream";
const STREAM_ASK = L("Answer the eight questions with charts, diagrams, a table and cards.", "Дай відповідь на вісім питань графіками, діаграмами, таблицею й картками.");
let lines: string[] = VIEW === "twelve" ? transcript(twelveDiagrams(LANG))
  : STREAM ? transcript([{ ask: STREAM_ASK, answer: null }])
  : example ? transcript([{ ask: example.ask, answer: live ? null : example.answer }])
    : [];
/** When the live row began, on the turns' own clock. */
let liveAt = 1;
let liveTurn: RuntimeLiveTurn | null = !live || !example ? null
  : PHASE_LIVE ? liveAnswer(example.answer) : appendRuntimeLiveTurnDelta(null, TURN, example.answer, stamp(1), PART);

const listeners = new Set<() => void>();
let revision = 0;
let snapshot: LogTailState | null = null;
const announce = () => { revision += 1; snapshot = null; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const read = (): LogTailState => snapshot ??= {
  lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false,
  setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
};

/* ---------- the conversation's host, as the feed and the composer read it ---------- */

const FILE = {
  path: `/intelligent-ui-${ENGINE}.jsonl`,
  root: ENGINE === "codex" ? "codex-sessions" : "claude-projects",
  name: `intelligent-ui-${ENGINE}.jsonl`,
  project: "orbit",
  engine: ENGINE,
  kind: "session",
  fmt: ENGINE,
  parent: null,
  proc: "running",
  pid: 4242,
  conversationId: CARD,
  generation: 1,
  title: L("Orchestrator · orbit", "Оркестратор · orbit"),
  model: ENGINE === "codex" ? "gpt-6.2-sol" : "claude-opus-5-5",
  userAuthored: true,
  size: 1,
} as unknown as FileEntry;

const session = () => ({
  conversationId: CARD,
  sessionKey: { engine: ENGINE, sessionId: `${ENGINE}-session-intelligent-ui` },
  hostKind: ENGINE === "claude" ? "claude-broker" : "codex-app-server",
  host: "attached",
  turn: liveTurn ? "running" : "idle",
  provenance: "structured",
  revision: 1 + revision,
  attentionIds: [],
  recentReceipts: [],
  accountId: null,
  parentConversationId: null,
  flowId: null,
  workflowId: null,
  cwd: "orbit",
  artifactPath: FILE.path,
  capabilities: { steer: false, structuredAttention: false, imageInput: { supported: true }, runtimeSettings: { perTurnEffort: true, perTurnModel: false } },
  activeTurnId: liveTurn ? TURN : null,
  liveTurn,
});

const view = () => ({ session: session(), uiState: {}, attentions: [], receipts: [], legacy: false, structuredControlsEnabled: true }) as unknown as RuntimeSessionView;

function installSeams(): void {
  setRuntimeUiEnabledForTests(live || STREAM || VIEW === "bench");
  setLogFeedDependenciesForTests({ useLogTail: () => useSyncExternalStore(subscribe, read, read) });
  setConversationComposerRuntimeDependenciesForTests({
    useAgentCapabilities: (candidate) => {
      const current = view();
      return { caps: capabilitiesFor(candidate, current, { runtimeEnabled: true }), runtime: current, structuredSession: current, runtimeEnabled: true };
    },
    useRuntimeReceiptsForArtifact: () => [],
    refreshRuntime: async () => true,
  });
  let state: RuntimeBusState | null = null;
  let stateRevision = -1;
  setRuntimeBusForTests({
    getState: () => {
      if (!state || stateRevision !== revision) {
        const store = emptyStore();
        store.sessions[CARD] = session() as unknown as (typeof store.sessions)[string];
        state = { store, connection: "live", resyncedAt: null, lastEventAt: null, enabled: true, structuredHostsEnabled: true };
        stateRevision = revision;
      }
      return state;
    },
    subscribe,
    subscribeFilesRevision: () => () => undefined,
    start: () => undefined,
    stop: () => undefined,
    refresh: async () => true,
  });
  /* Every API read the pane makes is answered locally and emptily: the
     prototype is about what the feed draws from the transcript text. */
  const transport = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.startsWith("/api/")) return transport(input, init);
    if (url.startsWith("/api/log/provenance")) return Response.json({ messages: {}, occurrences: [], submissions: {} });
    return Response.json({});
  }) as typeof fetch;
  try { sessionStorage.clear(); } catch { /* opaque origin */ }
  resetOutboxForTests();
}

/* ---------- what the driver may do ---------- */

Object.assign(window, {
  llvVisual: {
    /** Replace the conversation with these turns (an answer of null leaves the turn open). */
    show(turns: Turn[]) { lines = transcript(turns); liveAt = turns.length * 2 - 1; announce(); },
    /** One live text delta, through the production live-turn reducer; `at` puts its row among the turns shown. */
    delta(fragment: string, partKey: string | null = PART, at = liveAt) { liveTurn = appendRuntimeLiveTurnDelta(liveTurn, TURN, fragment, stamp(at), partKey); announce(); },
    /** The turn's assistant item completed with this text. */
    complete(text: string) {
      liveTurn = completeRuntimeLiveTurnItem(liveTurn, TURN, { type: "agentMessage", id: "item-1", text }, stamp(2));
      announce();
    },
    endLive() { liveTurn = null; announce(); },
    /** The running example ended: its transcript stands in the live turn's place, as after a reload. */
    settle() { liveTurn = null; lines = transcript([{ ask: example!.ask, answer: example!.answer }]); announce(); },
    /** The whole answer the real turn of this page's engine wrote in this page's language. */
    realText: () => REAL_TEXT[ENGINE][LANG],
    /** The streamed turn settled: the live row goes and the transcript row of the same text lands, as after a reload. */
    settleStream(text: string) { liveTurn = null; lines = transcript([{ ask: STREAM_ASK, answer: text }]); announce(); },
    trace: () => diagramTrace.slice(),
    /** When the view last scrolled or took input, on the trace's clock. */
    lastActivity: () => diagramActivity.at,
    clearDiagrams() { clearDiagramCacheForTests(); diagramTrace.length = 0; },
  },
});

/* ---------- the page ---------- */

const noop = () => undefined;

function Pane() {
  const phone = useIsMobile();
  useSyncExternalStore(subscribe, () => revision, () => revision);
  const file = { ...FILE, activity: liveTurn ? "live" : "idle", mtime: Math.floor(START / 1000) } as FileEntry;
  if (phone) {
    return (
      <div data-testid="mobile-chat-shell" className="relative flex min-h-0 min-w-0 max-w-[100dvw] flex-1 flex-col overflow-hidden overflow-x-clip bg-canvas text-primary">
        <MobileShell
          screen="chat"
          screenId={CARD}
          title={<MobileBarTitle meta={<span className="truncate text-label text-muted">{liveTurn ? L("working", "працює") : L("idle", "очікує")}</span>}>{file.title}</MobileBarTitle>}
          back
          renderSheet={() => null}
        >
          <ConversationRoleScope value="orchestrator"><BranchPane file={file} tasks={[]} isRoot chromeInMenu onClose={noop} /></ConversationRoleScope>
        </MobileShell>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas p-3 text-primary">
      <ConversationRoleScope value="orchestrator"><BranchPane file={file} tasks={[]} isRoot onClose={noop} onToggleExpand={noop} /></ConversationRoleScope>
    </div>
  );
}

function Page() {
  const caption = VIEW === "twelve" ? L("14 · Reopened conversation with twelve diagrams", "14 · Знову відкрита розмова з дванадцятьма діаграмами")
    : STREAM ? L("16 · A real turn, streamed and then reloaded", "16 · Справжній хід: потік, потім перезавантаження")
    : example ? `${example.number} · ${example.name}`
      /* A state the driver builds on the bench names itself. */
      : params.get("caption") ?? L("Bench", "Стенд");
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
      {/* The variant's number and name, printed on the frame. */}
      <div data-proto-caption className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-sunken px-3 text-label font-semibold text-secondary">
        <span className="min-w-0 truncate">{caption}</span>
        <span className="ml-auto shrink-0 font-normal tabular-nums text-muted">{`${window.innerWidth} px · ${THEME} · ${LANG} · ${ENGINE}${BY_TOOL ? " · show_visual" : ""}`}</span>
      </div>
      <Pane />
    </div>
  );
}

installSeams();
createRoot(document.getElementById("root")!).render(<Page />);
/* The driver waits for this before it measures. */
requestAnimationFrame(() => requestAnimationFrame(() => { document.body.dataset.protoReady = "1"; }));
