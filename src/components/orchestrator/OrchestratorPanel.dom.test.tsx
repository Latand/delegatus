import { soloReader } from "@/test-helpers/soloReader";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { launchReadClock } from "@/components/draft/launchReads.fixture";
import { diffTextLines } from "@/components/feed/diff";
import { emptyStore } from "@/components/runtime/runtimeModel";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import { FILES_CHANGED_EVENT } from "@/lib/filesEvents";
import { setLocale, translate } from "@/lib/i18n";
import { ORCHESTRATOR_PROMPT_VERSION, ORCHESTRATOR_SYSTEM_PROMPT } from "@/lib/orchestrator/prompt";
import { messageTextDigest } from "@/lib/runtime/messageTextDigest";
import type { FileEntry } from "@/lib/types";

/*
 * The per-project orchestrator panel end to end (issues #977 and #978):
 * the draft creates through the SEAT route on either engine, a double-click or
 * a retry cannot designate twice, and every state in the map renders — with the
 * stored terminal error always visible and always retryable.
 *
 * Slice B adds the incumbent: the header that names who holds the seat and how
 * full their context window is, the rotation recommendation the server has been
 * making invisibly, and rotation itself — which happens ONLY when confirmed, and
 * exactly once per confirmation no matter how the reply goes.
 */

soloReader();
const dom = new HappyWindow();
/* Observers stay silent unless a test hands one a size (`resizePanel`). */
const resizeObservers = new Set<TestResizeObserver>();
class TestResizeObserver {
  targets: unknown[] = [];
  constructor(readonly callback: (entries: unknown[]) => void) {}
  observe(target: unknown) { this.targets.push(target); resizeObservers.add(this); }
  unobserve() {}
  disconnect() { resizeObservers.delete(this); }
}
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  HTMLSelectElement: dom.HTMLSelectElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  ResizeObserver: TestResizeObserver,
  IntersectionObserver: undefined,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
/* Desktop: the dock is a desktop surface (the phone is slice C). */
(dom as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
});

const actualRuntimeHooks = { ...await import("@/hooks/useRuntime") };
const { setLogFeedDependenciesForTests } = await import("../logFeedDependencies");
/** Whether the runtime plane is AUTHORITATIVE for this test. Off (the default
    everywhere else here) makes `file.proc` the authority, so a transcript in the
    catalog classifies on its own; on, with no session to resolve, is the plane
    holding a running conversation at `unresolved` — the half of «opening…» that
    is not the catalog's (#1182). */
let runtimePlaneOn: boolean;
/** The host the plane resolves for the seat's transcript right now — null is the
    plane holding it at `unresolved`. */
let runtimeSession: RuntimeSessionView | null;
/** What the plane would answer if someone ASKED it: `refreshRuntime()` is the
    only thing that moves it, so a panel that never calls that seam sees
    `runtimeSession` stay exactly where it was (#1182). */
let runtimeAnswer: RuntimeSessionView | null;
let runtimeRefreshes: number;
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ enabled: false, connection: "off", resyncedAt: null, lastEventAt: null, store: emptyStore() }),
  useRuntime: () => ({ enabled: false, connection: "off", resyncedAt: null, store: emptyStore() }),
  useRuntimeEnabled: () => runtimePlaneOn,
  useRuntimeSession: () => runtimeSession,
  useRuntimeSessionFact: ((_id, read) => read(runtimeSession, runtimePlaneOn)) as typeof actualRuntimeHooks.useRuntimeSessionFact,
  useRuntimeSessionForConversation: () => null,
  useRuntimeSessionByArtifact: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
  refreshRuntime: () => {
    runtimeRefreshes += 1;
    runtimeSession = runtimeAnswer;
    return Promise.resolve(runtimeAnswer !== null);
  },
}));
/** What the feed already holds for a path. The real hook keeps exactly this —
    a browser-wide per-path snapshot of the tail (`useLogTail`'s own cache),
    read synchronously on mount — which is why a re-seated conversation view
    repaints a transcript this tab has already read (#1149). */
const tailLines = new Map<string, string[]>();
const feedDependencies = {
  useLogTail: (file: FileEntry | null) => ({
    lines: (file && tailLines.get(file.path)) ?? [], linesStart: 0, size: 0, loading: false, error: null, tickTime: null,
    paused: false, setPaused: () => undefined, clear: () => undefined,
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }),
};

const { OrchestratorPanel, REPORT_LOG_CHAT_MIN_WIDTH, REPORT_LOG_MIN_WIDTH, REPORT_LOG_SPLIT_WIDTH, UNBOUND_STATUS_RETRY_MS } = await import("./OrchestratorPanel");
const { requestLegatusNeeds, resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");
const { requestSeatTickPanel, resetPendingSeatTickPanel } = await import("./openSeatTick");
const { SEAT_TRANSCRIPT_TIMEOUT_MS } = await import("./useSeatFile");
const { SEAT_CONFIRM_TTL_MS, requestOrchestratorDraft } = await import("./draftPrefill");
const { SEAT_BIND_TIMEOUT_MS } = await import("./seatState");
const { resetMessageProvenanceCacheForTests } = await import("../feed/messageProvenance");
const { SEAT_POLL_MS, resetOrchestratorSeatCacheForTests } = await import("./useOrchestratorSeat");
const { resetOrchestratorIncumbentCacheForTests } = await import("./useOrchestratorIncumbent");

let catalogDown: boolean;
let policyReads = 0;
let catalogReads = 0;
let policyDown = false;
let allowed: string[] | null;
const accounts = {
  claude: { active: "primary", accounts: [{ id: "primary", label: "primary", authPresent: true }, { id: "spare", label: "spare", authPresent: true }] },
  codex: { active: "codex-primary", accounts: [{ id: "codex-primary", label: "codex-primary", authPresent: true }] },
};

interface SeatFile {
  seat: Record<string, unknown> | null;
  pending: Record<string, unknown> | null;
  exists: boolean;
  viewerMcpRegistered?: boolean;
  deputies?: unknown[];
  lastFailure?: Record<string, unknown> | null;
  recoveryAlarm?: Record<string, unknown> | null;
  pendingBlocker?: Record<string, unknown> | null;
}

let seatStatus: SeatFile;
let seatPosts: Record<string, unknown>[];
let rotatePosts: Record<string, unknown>[];
let spawnPosts: number;
/** `GET /api/log/provenance`, the feed's delivery evidence (#1117, #1166). */
let provenanceOccurrences: Record<string, unknown>[];
/** Queued answers for the confirm POST, oldest first; the last one repeats. */
let seatResponses: { status: number; body: Record<string, unknown> | null; throws?: boolean }[];
let rotateResponses: { status: number; body: Record<string, unknown> | null; throws?: boolean }[];
/** `GET /api/orchestrator/seat/status`, the incumbent read (#978). */
let incumbentStatus: Record<string, unknown> | null;
/** How many times that read has been answered — Re-bind is only a re-bind if it
    actually re-runs resolution (#1182). */
let incumbentReads: number;
/** The status read is DOWN: every attempt answers 503, which is what a panel
    reopened against a viewer that has not finished coming back sees (#1182). */
let incumbentReadDown: boolean;
/** While set, the seat read waits for it: the durable read that has not landed
    yet after a Confirm (#2006). */
let seatReadGate: Promise<void> | null;
let transcriptRead: (signal: AbortSignal | null | undefined) => Promise<Response>;
const realFetch = globalThis.fetch;

function answer(queue: { status: number; body: Record<string, unknown> | null; throws?: boolean }[]): Response {
  const next = queue.length > 1 ? queue.shift()! : queue[0]!;
  if (next.throws) throw new Error("network dropped");
  return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body } as Response;
}

function installFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/orchestrator/seat" && init?.method === "POST") {
      seatPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return answer(seatResponses);
    }
    if (url === "/api/orchestrator/rotate" && init?.method === "POST") {
      rotatePosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return answer(rotateResponses);
    }
    /* Both reads are per-project, and only atlas has an orchestrator here, so
       a switch away genuinely lands on another project's own answer. */
    if (url.startsWith("/api/orchestrator/seat/status")) {
      incumbentReads += 1;
      if (incumbentReadDown) return { ok: false, status: 503, json: async () => ({}) } as Response;
      const target = new URL(url, "http://localhost").searchParams.get("project");
      return { ok: true, status: 200, json: async () => (target === "atlas" || target === incumbentStatus?.project ? incumbentStatus : { project: target, designated: false, rotation: null, context: null }) } as Response;
    }
    if (url.startsWith("/api/orchestrator/seat/transcript?")) return transcriptRead(init?.signal);
    if (url.startsWith("/api/orchestrator/seat?")) {
      if (seatReadGate) await seatReadGate;
      const target = new URL(url, "http://localhost").searchParams.get("project");
      return Response.json(target === "atlas" ? seatStatus : { seat: null, pending: null, exists: true });
    }
    if (url.startsWith("/api/account-project-bindings?")) {
      policyReads++;
      if (policyDown) return new Response(null, { status: 503 });
      const policy = { restricted: allowed !== null, allowed: (allowed ?? []).map(accountId => ({ accountId })) };
      return Response.json({ engines: { claude: policy, codex: policy } });
    }
    if (url === "/api/accounts") catalogReads++;
    if (url === "/api/accounts" && catalogDown) return new Response(null, { status: 500 });
    if (url === "/api/accounts") return { ok: true, status: 200, json: async () => accounts } as Response;
    /* The seat's report log (#2146): an empty page. */
    if (url.startsWith("/api/orchestrator/reports")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, project: "atlas", bridgeReports: true, github: null, revision: "r0", entries: [], nextBefore: null }) } as Response;
    }
    /* Delivery evidence for the dock's own feed (#1166): what the server
       projected for this transcript, mandate fact included. */
    if (url.startsWith("/api/log/provenance")) {
      return { ok: true, status: 200, json: async () => ({ messages: {}, occurrences: provenanceOccurrences }) } as Response;
    }
    /* No voice backend in a DOM test, so a transcript's speak control renders
       nothing rather than reading a shape the catch-all below cannot supply. */
    if (url.startsWith("/api/tts/")) return { ok: false, status: 404, json: async () => ({}) } as Response;
    if (url.startsWith("/api/spawn")) {
      spawnPosts += 1;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as Response;
  }) as typeof fetch;
}

/** The status route's answer for a live incumbent, as the panel parses it. */
function incumbent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: "atlas",
    designated: true,
    conversationId: "conversation_orch",
    predecessorConversationId: null,
    engine: "claude",
    model: "opus",
    effort: "high",
    accountId: "spare",
    cwd: "/repos/atlas/worktrees/board",
    transcriptFacts: { bytes: 2_100_000, messageCount: 812, toolCount: 1_930, compactionCount: 0 },
    context: { tokens: 240_000, limit: 1_000_000, percent: 24, estimated: false, basis: "provider-reported usage from the transcript's newest turn", policy: "claude-opus-1m" },
    rotation: { recommended: false, level: "none", advisory: null, reasons: [], threshold: null, thresholdUnknown: false },
    ...overrides,
  };
}

function activeSeat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: "atlas",
    seatEpoch: 2,
    conversationId: "conversation_orch",
    path: "/transcripts/orch.jsonl",
    mandate: "run it",
    promptVersion: 3,
    predecessorConversationId: null,
    state: "active",
    intent: { clientRequestId: "req-aaaaaaaa", mode: "spawn", launchId: "launch-a", error: null },
    designatedAt: "2026-08-13T10:00:00.000Z",
    activatedAt: "2026-08-13T10:00:01.000Z",
    ...overrides,
  };
}

function pendingSeat(error: string | null): Record<string, unknown> {
  return {
    ...activeSeat(),
    conversationId: null,
    path: null,
    state: "pending",
    activatedAt: null,
    intent: { clientRequestId: "req-bbbbbbbb", mode: "spawn", launchId: null, error },
  };
}

const orchestratorFile: FileEntry = {
  path: "/transcripts/orch.jsonl",
  root: "claude-projects",
  name: "orch.jsonl",
  project: "atlas",
  title: "Orchestrator",
  engine: "claude",
  kind: "session",
  fmt: "claude",
  parent: null,
  mtime: 1_760_000_000,
  size: 12,
  activity: "live",
  proc: null,
  pid: null,
  conversationId: "conversation_orch",
  model: "opus",
  pendingQuestion: null,
  waitingInput: null,
} as FileEntry;

/** How many times the file catalog was asked to re-read itself — Re-bind is only
    a re-bind if it reaches the seam that owns the half it is missing (#1182). */
let catalogReloads = 0;
let detachCatalog: (() => void) | null = null;

/** The plane resolving a structured host for the seat's transcript: a session
    the capability matrix classifies as `structured`, so the surface the panel
    was waiting on finally has an answer. */
const hostedSession = (): RuntimeSessionView => ({
  session: {
    conversationId: "conversation_orch",
    sessionKey: { engine: "claude", sessionId: "session-orch" },
    hostKind: "claude-broker",
    host: "hosted",
    turn: "idle",
    provenance: "structured",
    revision: 1,
    attentionIds: [],
    recentReceipts: [],
    accountId: "spare",
    parentConversationId: null,
    flowId: null,
    workflowId: null,
    cwd: "/repos/atlas/worktrees/board",
    artifactPath: "/transcripts/orch.jsonl",
    capabilities: { steer: true, structuredAttention: true },
    activeTurnId: null,
  },
  uiState: "idle",
  attentions: [],
  receipts: [],
  structuredControlsEnabled: true,
});

const roots = new Set<Root>();
beforeEach(() => {
  catalogDown = false;
  allowed = null;
  setLogFeedDependenciesForTests(feedDependencies);
  /* Both answer caches are this TAB's memory (#1149), so each test starts as a
     tab that has never read a seat. */
  resetOrchestratorSeatCacheForTests();
  resetOrchestratorIncumbentCacheForTests();
  resetMessageProvenanceCacheForTests();
  tailLines.clear();
  provenanceOccurrences = [];
  seatStatus = { seat: null, pending: null, exists: true, viewerMcpRegistered: false };
  incumbentStatus = { project: "atlas", designated: false, rotation: null, context: null };
  incumbentReads = 0;
  incumbentReadDown = false;
  seatReadGate = null;
  transcriptRead = async () => Response.json({ conversationId: "conversation_orch", file: null });
  runtimePlaneOn = false;
  runtimeSession = null;
  runtimeAnswer = null;
  runtimeRefreshes = 0;
  catalogReloads = 0;
  seatPosts = [];
  rotatePosts = [];
  spawnPosts = 0;
  seatResponses = [{ status: 202, body: { ok: true, accepted: true, state: "accepted", conversationId: "conversation_orch", launchId: "launch-a", transport: "structured", initialMessage: "pending", seat: activeSeat() } }];
  rotateResponses = [{ status: 202, body: { ok: true, accepted: true, state: "accepted", conversationId: "conversation_successor", launchId: "launch-b", transport: "structured", initialMessage: "pending", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  installFetch();
});
afterEach(() => {
  jest.useRealTimers();
  detachCatalog?.();
  detachCatalog = null;
  for (const root of roots) flushSync(() => root.unmount());
  roots.clear();
  setLogFeedDependenciesForTests(null);
  dom.document.body.replaceChildren();
  dom.sessionStorage.clear();
  dom.localStorage.clear();
  setLocale("en");
  globalThis.fetch = realFetch;
});
afterAll(() => {
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
});

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function mount(files: FileEntry[] = []): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={files} onClose={() => undefined} />,
  ));
  return host as unknown as HTMLElement;
}

/**
 * The panel over a catalog that RELOADS when it is asked to.
 *
 * The panel does not own `files`; the app's catalog (`useFiles`) does, and it
 * re-reads on `FILES_CHANGED_EVENT` — the seam `requestFilesRefresh()`
 * dispatches on. So a listener that re-renders the panel with the transcript a
 * reload would have found IS the catalog answering, and a panel that never
 * asks sees `initial` forever (#1182).
 */
function mountReloadableCatalog(initial: FileEntry[], reloaded: FileEntry[]): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  let files = initial;
  const render = () => flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={files} onClose={() => undefined} />,
  ));
  const onChanged = () => {
    catalogReloads += 1;
    files = reloaded;
    /* A real reload is a fetch, so the answer lands a turn later rather than
       inside the click that asked for it. */
    setTimeout(render, 0);
  };
  dom.addEventListener(FILES_CHANGED_EVENT, onChanged);
  detachCatalog = () => dom.removeEventListener(FILES_CHANGED_EVENT, onChanged);
  render();
  return host as unknown as HTMLElement;
}

/** The panel reopened on a later seat read — a reload, or coming back to the
    project. Draft state (including an unsettled submission's key) lives in
    sessionStorage, so it survives exactly as it does for the operator. */
function remount(files: FileEntry[] = []): HTMLElement {
  for (const root of roots) flushSync(() => root.unmount());
  roots.clear();
  dom.document.body.replaceChildren();
  return mount(files);
}

/** One dock's panel across a project switch: the SAME root, the panel re-seated
    under `key={project}` exactly as `OrchestratorDock` mounts it. */
function mountDock(files: FileEntry[]) {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  return {
    host: host as unknown as HTMLElement,
    open: (project: string) => flushSync(() => root.render(
      <OrchestratorPanel
        key={project}
        project={project}
        projectName={project}
        projectCwd={`/repos/${project}`}
        files={files}
        onClose={() => undefined}
      />,
    )),
  };
}

function panelState(host: HTMLElement): string | null {
  return host.querySelector("[data-orchestrator-panel]")?.getAttribute("data-orchestrator-state") ?? null;
}

/** Which half of a bounded bind the panel is naming, or null while it is naming
    none. Read as the reason rather than as the element, so a regression prints
    «catalog» instead of a whole DOM subtree. */
function bindReason(host: HTMLElement): string | null {
  return host.querySelector("[data-orchestrator-bind]")?.getAttribute("data-orchestrator-bind") ?? null;
}

function confirmButton(host: HTMLElement): HTMLButtonElement {
  return host.querySelector("[data-orchestrator-confirm]") as HTMLButtonElement;
}

/** The disclosure the built-in mandate lives behind (#1163). */
function mandateRules(host: HTMLElement): HTMLElement {
  return host.querySelector("[data-orchestrator-mandate-details]") as HTMLElement;
}

function rulesSummary(host: HTMLElement): string {
  return mandateRules(host).querySelector("summary")?.textContent ?? "";
}

/** The rotate draft's mandate section opens on a press of its line (#2942). */
function pressRules(host: HTMLElement): void {
  flushSync(() => (mandateRules(host).querySelector("summary") as HTMLElement).click());
}

function lineCounts(oldText: string, newText: string): string {
  const rows = diffTextLines(oldText, newText);
  return `+${rows.filter((row) => row.t === "+").length} −${rows.filter((row) => row.t === "-").length}`;
}

/** The create draft keeps its pickers behind the Runs on row's Change (#2166). */
/** The account chip the launch is on, in the engine's account radio group. */
function chosenAccount(host: HTMLElement, engine: string): string | null {
  return host.querySelector(`[role="radiogroup"][aria-label*="${engine}"] [role="radio"][aria-checked="true"]`)?.getAttribute("data-launch-account") ?? null;
}

function openRunsOn(host: HTMLElement): void {
  const change = host.querySelector("[data-orchestrator-runs-on-change]") as HTMLButtonElement;
  if (change.getAttribute("aria-expanded") !== "true") flushSync(() => change.click());
}

/** What the draft SAYS, without the mandate's own text: the draft carries
    it folded, and the seat is its reader. */
function draftWords(host: HTMLElement): string {
  const form = host.querySelector("[data-orchestrator-draft]")!.cloneNode(true) as HTMLElement;
  form.querySelectorAll("textarea").forEach((field) => field.remove());
  return form.textContent ?? "";
}

/** Typing, the way this repo's DOM tests type: happy-dom does not carry React's
    value tracker, so the field's own onChange is invoked with the new value. */
function type(field: HTMLTextAreaElement, value: string): void {
  const propsKey = Object.keys(field).find((key) => key.startsWith("__reactProps$"))!;
  const props = (field as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!;
  flushSync(() => props.onChange({ target: { value } }));
}

test("with no orchestrator the panel is a draft prefilled with the default mandate, and confirm designates through the SEAT route", async () => {
  const host = mount();
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("draft");
  const mandate = host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement;
  expect(mandate.value).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
  /* Cwd is the project's own root, stated and never typed. */
  expect(host.textContent).toContain("/repos/atlas");

  type(mandate, "You run Atlas. Talk to me here.");
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();

  expect(spawnPosts).toBe(0);
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]).toMatchObject({
    project: "atlas",
    mandate: "You run Atlas. Talk to me here.",
    engine: "claude",
    model: "opus",
    cwd: "/repos/atlas",
    accountId: "primary",
  });
  expect(String(seatPosts[0]!.clientRequestId)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  /* An edited mandate is bespoke — it records no approved-prompt version. */
  expect(seatPosts[0]!.promptVersion).toBeUndefined();
});

test("a draft on a signed-out account says so and its primary opens that account's sign-in instead of designating (#2170)", async () => {
  const saved = accounts.claude;
  accounts.claude = { active: "default", accounts: [{ id: "default", label: "Main", authPresent: false }] };
  const requests: unknown[] = [];
  const listen = (event: Event) => requests.push((event as CustomEvent).detail);
  window.addEventListener("llv:open-accounts", listen);
  try {
    const host = mount();
    await settle();
    flushSync(() => undefined);

    expect(panelState(host)).toBe("draft");
    expect(host.querySelector("[data-orchestrator-sign-in-first]")?.textContent).toBe("Main is signed out of Claude.");
    expect(confirmButton(host).textContent).toBe("Sign in to Claude first");
    flushSync(() => confirmButton(host).click());
    await settle();
    expect(seatPosts).toEqual([]);
    expect(spawnPosts).toBe(0);
    expect(requests).toEqual([{ engine: "claude", accountId: "default" }]);
  } finally {
    window.removeEventListener("llv:open-accounts", listen);
    accounts.claude = saved;
  }
});

/* #2166 §2.2: the setup guide's Create is one press. The guide closes over the
   Overview and asks for a confirm before this draft exists; the draft mounts
   afterwards, waits for its seat read and its account options, and presses
   its own Confirm exactly once, on the account the guide chose. */
test("a confirm the guide asked for before the draft mounted designates once, on the requested account", async () => {
  requestOrchestratorDraft({ project: "atlas", launch: { engine: "claude", model: "opus", effort: "high", account: "spare" }, confirm: true });
  const host = mount();
  expect(seatPosts).toEqual([]);
  await settle();
  flushSync(() => undefined);
  await settle();

  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]).toMatchObject({ project: "atlas", engine: "claude", model: "opus", effort: "high", accountId: "spare", mandate: ORCHESTRATOR_SYSTEM_PROMPT, promptVersion: ORCHESTRATOR_PROMPT_VERSION });
  /* Taken once: a remount, a later render or the same project's next visit sends nothing more. */
  remount();
  await settle();
  flushSync(() => undefined);
  await settle();
  expect(seatPosts).toHaveLength(1);
  void host;
});

test("a requested account that turns out signed out sends no designation and shows its sign-in", async () => {
  const saved = accounts.claude;
  accounts.claude = { active: "primary", accounts: [{ id: "primary", label: "primary", authPresent: true }, { id: "spare", label: "Spare", authPresent: false }] };
  try {
    requestOrchestratorDraft({ project: "atlas", launch: { engine: "claude", model: "opus", effort: "high", account: "spare" }, confirm: true });
    const host = mount();
    await settle();
    flushSync(() => undefined);
    await settle();
    expect(seatPosts).toEqual([]);
    expect(confirmButton(host).textContent).toBe("Sign in to Claude first");
  } finally {
    accounts.claude = saved;
  }
});

test("a confirm older than its window sends nothing", async () => {
  const realNow = Date.now;
  requestOrchestratorDraft({ project: "atlas", launch: { engine: "claude", model: "opus", effort: "high", account: "primary" }, confirm: true });
  Date.now = () => realNow() + SEAT_CONFIRM_TTL_MS + 1_000;
  try {
    const host = mount();
    await settle();
    flushSync(() => undefined);
    await settle();
    expect(panelState(host)).toBe("draft");
    expect(seatPosts).toEqual([]);
  } finally {
    Date.now = realNow;
  }
});

/* #2166 §2.5: both engines inject the `viewer` server into every spawn, so
   the draft asks nobody to register it, whatever the registration says. */
for (const registered of [false, true]) {
  test(`the draft carries no MCP line (registration ${registered ? "found" : "missing"})`, async () => {
    seatStatus = { seat: null, pending: null, exists: true, viewerMcpRegistered: registered };
    const host = mount();
    await settle();
    flushSync(() => undefined);

    expect(panelState(host)).toBe("draft");
    expect(host.querySelector("[data-viewer-mcp-status]")).toBeNull();
    expect(draftWords(host)).not.toContain("MCP");
  });
}

test("an unedited mandate records the approved prompt version", async () => {
  const host = mount();
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  /* Whatever the approved prompt currently is — the panel reports the
     constant, never a number of its own. */
  expect(seatPosts[0]!.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);
});

test("the draft opens on the plain intro with the built-in rules COLLAPSED — and confirm still posts them unchanged", async () => {
  const host = mount();
  await settle();
  flushSync(() => undefined);

  /* What an operator meets first: what it is in one sentence and what they
     would write to it — never 58 lines of rules (#1163), and no jargon (#2166). */
  expect(host.querySelector("h2")?.textContent).toBe("Create the orchestrator for Atlas");
  expect(host.querySelector("[data-orchestrator-intro]")?.textContent).toBe("The orchestrator takes your requests, opens the tasks, runs the agents and reviews, and reports back. You watch and give it work.");
  expect(host.querySelector("[data-orchestrator-example]")?.textContent).toContain("add a delete command to todo.py");
  /* One Runs on row, the pickers behind its Change, the directory at its end. */
  expect(host.querySelector("[data-orchestrator-runs-on-value]")?.textContent).toBe("Claude · Opus 5.5 · high effort · account primary");
  expect(host.querySelector('[role="radio"]')).toBeNull();
  expect(host.querySelector("[data-orchestrator-cwd]")?.textContent).toBe("Works in /repos/atlas");
  openRunsOn(host);
  expect(host.querySelector('[role="radio"]')).not.toBeNull();
  /* The manual way, said in words under a button that stays exactly as
     pressable as it was. */
  expect(host.querySelector("[data-orchestrator-by-hand]")?.textContent).toBe("Rather do one thing by hand? + in the top bar adds a task or starts a single agent.");
  expect(confirmButton(host).textContent).toBe("Create the orchestrator");
  expect(confirmButton(host).disabled).toBe(false);

  /* #2166 acceptance: none of the operator's-runbook words. */
  const words = draftWords(host);
  expect(words).not.toMatch(/#\d/);
  for (const jargon of ["MCP", "deploy", "APPROVE", "lanes"]) expect(words).not.toContain(jargon);

  expect(mandateRules(host).hasAttribute("open")).toBe(false);
  expect(rulesSummary(host)).toBe(`Its instructions (v${ORCHESTRATOR_PROMPT_VERSION}) (edit)`);

  /* Folded away and delivered verbatim: the disclosure hides the text, it never
     edits it (PRD #976 decision 3). */
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts[0]!.mandate).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
  expect(seatPosts[0]!.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);
});

test("confirm posts the textarea byte for byte — the operator's own blank lines survive it", async () => {
  const host = mount();
  await settle();
  const mandate = host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement;

  /* Trim asks ONE question — is there a mandate at all — and whitespace alone
     still answers no. */
  type(mandate, "  \n\t \n ");
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(0);
  expect(host.textContent).toContain("The mandate can't be empty.");

  /* It never answers the other question. What the field holds is what the
     orchestrator reads, indentation and surrounding blank lines included: the
     mandate is prose the operator wrote, and its shape is part of it. */
  const exact = "\n\n  You run Atlas.\n\n    - talk to me here\n  \n";
  type(mandate, exact);
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]!.mandate).toBe(exact);
});

test("an edited mandate expands the rules, drops the version claim, and comes back expanded", async () => {
  const host = mount();
  await settle();

  type(host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement, "You run Atlas. Talk to me here.");
  await settle();
  flushSync(() => undefined);

  expect(mandateRules(host).hasAttribute("open")).toBe(true);
  /* Edited text is the operator's own and claims no version — the summary says
     so rather than labelling their words as the built-in ones. */
  expect(rulesSummary(host)).toBe("Mandate — your own operating rules (edit)");

  /* The draft survives in sessionStorage, so the panel reopened on it lands on
     the same edit — with it in view, not folded back out of sight. */
  const next = remount();
  await settle();
  flushSync(() => undefined);
  expect((next.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("You run Atlas. Talk to me here.");
  expect(mandateRules(next).hasAttribute("open")).toBe(true);
});

test("a designation that fails leaves the rules folded under the error (#2166)", async () => {
  seatResponses = [{ status: 400, body: { error: "orchestrator cwd could not be resolved", code: "cwd_unresolved" } }];
  const host = mount();
  await settle();
  expect(mandateRules(host).hasAttribute("open")).toBe(false);

  flushSync(() => confirmButton(host).click());
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("intent-error");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("orchestrator cwd could not be resolved");
  /* The error says what went wrong; sixty lines of rules nobody wrote do not
     open over the button that retries. */
  expect(mandateRules(host).hasAttribute("open")).toBe(false);
  expect(confirmButton(host).textContent).toBe("Try again");
  expect((host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
});

test("a launched Confirm keeps the panel off the create draft until the durable read has answered (#2006)", async () => {
  const host = mount();
  await settle();
  expect(panelState(host)).toBe("draft");

  /* The POST is accepted and the seat read that follows it is still in flight:
     `status` is the pre-Confirm read, naming no seat and no pending intent. */
  let release: () => void = () => undefined;
  seatReadGate = new Promise<void>((resolve) => { release = resolve; });
  flushSync(() => confirmButton(host).click());
  await settle();

  expect(seatPosts).toHaveLength(1);
  expect(panelState(host)).toBe("creating");
  expect(host.querySelector("[data-orchestrator-draft]")).toBeNull();

  seatStatus = { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: false };
  seatReadGate = null;
  release();
  await settle();
  expect(panelState(host)).not.toBe("draft");
  expect(host.querySelector("[data-orchestrator-draft]")).toBeNull();
});

test("a double-click designates ONCE and a retry after a lost reply replays the same key", async () => {
  seatResponses = [{ status: 0, body: null, throws: true }];
  const host = mount();
  await settle();

  const button = confirmButton(host);
  flushSync(() => {
    button.click();
    button.click();
  });
  await settle();
  expect(seatPosts).toHaveLength(1);

  /* The reply was lost: worker existence is unknown, so the panel says so and
     the retry converges onto the SAME durable intent instead of a second one. */
  expect(panelState(host)).toBe("intent-error");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("connection");

  seatResponses = [{ status: 200, body: { ok: true, replayed: true, conversationId: "conversation_orch", seat: activeSeat() } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.clientRequestId).toBe(seatPosts[0]!.clientRequestId);
});

test("a refused designation is terminal: the error is shown and the corrected retry carries a FRESH key", async () => {
  seatResponses = [{ status: 400, body: { error: "orchestrator cwd could not be resolved", code: "cwd_unresolved" } }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(panelState(host)).toBe("intent-error");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("orchestrator cwd could not be resolved");

  seatResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_orch", launchId: "launch-a", seat: activeSeat() } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.clientRequestId).not.toBe(seatPosts[0]!.clientRequestId);
});

test("a durable terminal error on the pending intent is never hidden — it renders on reload, with retry", async () => {
  seatStatus = { seat: null, pending: pendingSeat("spawn was rejected with HTTP status 500"), exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("intent-error");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("spawn was rejected with HTTP status 500");
  expect(confirmButton(host)).not.toBeNull();
  /* The mandate stays editable right under the error: read it, fix it, retry. */
  expect(host.querySelector("[data-orchestrator-mandate]")).not.toBeNull();
});

test("a pending intent with no error is the creating state, naming its durable receipt", async () => {
  seatStatus = { seat: null, pending: { ...pendingSeat(null), intent: { clientRequestId: "req-bbbbbbbb", mode: "spawn", launchId: "launch-pending", error: null } }, exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("creating");
  expect(host.textContent).toContain("launch-pending");
});

test("a designation left pending by a dead request can be finished, by re-posting its own key", async () => {
  seatStatus = { seat: null, pending: { ...pendingSeat(null), intent: { clientRequestId: "req-bbbbbbbb", mode: "spawn", launchId: "launch-pending", error: null } }, exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("creating");

  const resume = [...host.querySelectorAll("button")].find((node) => node.textContent?.includes("Finish this designation")) as HTMLButtonElement;
  expect(resume).toBeDefined();

  seatResponses = [{ status: 200, body: { ok: true, replayed: true, conversationId: "conversation_orch", seat: activeSeat() } }];
  flushSync(() => resume.click());
  await settle();

  expect(seatPosts).toHaveLength(1);
  /* Its OWN key: the seat command completes the original intent instead of
     beginning a second one. */
  expect(seatPosts[0]!.clientRequestId).toBe("req-bbbbbbbb");
});

for (const rotate of [false, true]) {
  for (const remedy of ["sign in", "add account"]) {
    test(`open ${rotate ? "rotation" : "creation"} recovers on focus after ${remedy}`, async () => {
      const login = remedy === "sign in";
      allowed = [login ? "spare" : "absent"];
      const spare = accounts.claude.accounts[1]!;
      spare.authPresent = !login;
      const requests: unknown[] = [];
      const listen = (event: Event) => requests.push((event as CustomEvent).detail);
      window.addEventListener("llv:open-accounts", listen);
      try {
        const host = rotate ? await mountLive() : mount();
        if (rotate) flushSync(() => rotateButton(host).click());
        await settle();
        if (!rotate) openRunsOn(host);
        expect(confirmButton(host).disabled).toBe(true);
        expect(chosenAccount(host, "Claude")).toBeNull();
        const action = host.querySelector<HTMLButtonElement>("[data-seat-account-warning] button");
        if (login) {
          expect(action?.textContent).toContain("Sign in");
          flushSync(() => action!.click());
          expect(requests).toEqual([{ engine: "claude", accountId: "spare" }]);
          spare.authPresent = true;
        } else {
          expect(action).toBeNull();
          allowed = ["spare"];
        }
        const before = policyReads;
        const catalogs = catalogReads;
        window.dispatchEvent(new Event("focus"));
        await settle();
        expect(policyReads).toBe(before + 1);
        expect(catalogReads).toBe(catalogs + 1);
        expect(host.querySelector("[data-seat-account-warning]")).toBeNull();
        expect(chosenAccount(host, "Claude")).toBe("spare");
        expect(confirmButton(host).disabled).toBe(false);
        window.dispatchEvent(new Event("focus"));
        await settle();
        expect(policyReads).toBe(before + 1);
        expect(catalogReads).toBe(catalogs + 1);
        flushSync(() => confirmButton(host).click());
        await settle();
        const posts = rotate ? rotatePosts : seatPosts;
        expect(posts).toHaveLength(1);
        expect(posts[0]?.accountId).toBe("spare");
        expect(posts[0]).not.toHaveProperty("outsideAccountId");
      } finally {
        spare.authPresent = true;
        window.removeEventListener("llv:open-accounts", listen);
      }
    });
  }

  test(`five-second account reads unblock ${rotate ? "rotation" : "creation"} across timer ticks`, async () => {
    allowed = ["absent"];
    const clock = launchReadClock();
    try {
      const host = rotate ? await mountLive() : mount();
      if (rotate) flushSync(() => rotateButton(host).click());
      await settle();
      if (!rotate) openRunsOn(host);
      expect(confirmButton(host).disabled).toBe(true);
      allowed = ["spare"];
      clock.slow();
      clock.advance(4000);
      await settle();
      clock.advance(4000);
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(clock.pending).toHaveLength(2);
      clock.advance(1000);
      await settle();
      expect(chosenAccount(host, "Claude")).toBe("spare");
      expect(confirmButton(host).disabled).toBe(false);
      expect(clock.timers.size).toBe(0);
      expect(clock.pending).toHaveLength(2);
      clock.advance(5000);
      await settle();
      expect(clock.pending).toHaveLength(0);
    } finally {
      clock.restore();
    }
  });

  test(`a failed catalog lets the server select the project account on ${rotate ? "rotation" : "creation"}`, async () => {
    allowed = ["other"];
    catalogDown = true;
    const host = rotate ? await mountLive() : mount();
    if (rotate) flushSync(() => rotateButton(host).click());
    await settle();
    expect(confirmButton(host).disabled).toBe(false);
    flushSync(() => confirmButton(host).click());
    await settle();
    const posts = rotate ? rotatePosts : seatPosts;
    expect(posts).toHaveLength(1);
    expect(posts[0]).not.toHaveProperty("accountId");
    expect(posts[0]).not.toHaveProperty("outsideAccountId");
  });
}

test("a failed refresh keeps the restriction and retries on the next focus", async () => {
  allowed = ["absent"];
  const host = mount();
  await settle();
  openRunsOn(host);
  policyDown = true;
  try {
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(confirmButton(host).disabled).toBe(true);
    expect(chosenAccount(host, "Claude")).toBeNull();
  } finally {
    policyDown = false;
  }
  allowed = ["spare"];
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(chosenAccount(host, "Claude")).toBe("spare");
  expect(confirmButton(host).disabled).toBe(false);
});

test("a member's draft reads no account list and lets the server choose", async () => {
  const { readTeamAuthority, setTeamViewForTests } = await import("@/components/team/teamClient");
  const solo = readTeamAuthority().view!;
  allowed = ["spare"];
  const reads = [policyReads, catalogReads];
  setTeamViewForTests(null);
  try {
    const host = mount();
    await settle();
    expect(confirmButton(host).disabled).toBe(true);
    flushSync(() => setTeamViewForTests({ ...solo, mode: "team", me: {
      id: "member", name: "member", role: "member", initials: "A", status: "active", color: "teal", telegram: null,
    } }));
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect([policyReads, catalogReads]).toEqual(reads);
    expect(confirmButton(host).disabled).toBe(false);
    flushSync(() => confirmButton(host).click());
    await settle();
    expect(seatPosts).toHaveLength(1);
    expect(seatPosts[0]).not.toHaveProperty("accountId");
    expect(seatPosts[0]).not.toHaveProperty("outsideAccountId");
  } finally { flushSync(() => soloReader()); }
});

test("the project account replaces the default and only a fresh choice sends an exception", async () => {
  allowed = ["spare"];
  const host = mount();
  await settle();
  openRunsOn(host);
  expect(chosenAccount(host, "Claude")).toBe("spare");
  const outside = host.querySelector<HTMLButtonElement>('[data-launch-account="primary"]')!;
  expect(outside.textContent).toContain("outside this project");
  flushSync(() => outside.click());
  expect(host.querySelector("[data-seat-account-warning]")).not.toBeNull();
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts[0]).toMatchObject({ accountId: "primary", outsideAccountId: "primary" });
});

test("changing engines clears the exception and a missing project account blocks submission", async () => {
  allowed = ["spare"];
  const host = mount();
  await settle();
  openRunsOn(host);
  flushSync(() => host.querySelector<HTMLButtonElement>('[data-launch-account="primary"]')!.click());
  const switchTo = (name: string) => flushSync(() => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(node => node.textContent === name)!.click());
  switchTo("Codex");
  expect(chosenAccount(host, "Codex")).toBeNull();
  expect(confirmButton(host).disabled).toBe(true);
  expect(host.querySelector("[data-seat-account-warning]")?.textContent).toContain("Sign in");
  switchTo("Claude");
  expect(chosenAccount(host, "Claude")).toBe("spare");
  expect(confirmButton(host).disabled).toBe(false);
});

test("rotation replaces an incumbent outside the project list", async () => {
  allowed = ["primary"];
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();
  expect(chosenAccount(host, "Claude")).toBe("primary");
});

test("switching to Codex offers the codex account catalog and launches on it", async () => {
  const host = mount();
  await settle();
  flushSync(() => undefined);

  openRunsOn(host);
  const codex = [...host.querySelectorAll('[role="radio"]')].find((node) => node.textContent === "Codex") as HTMLButtonElement;
  expect(codex).toBeDefined();
  flushSync(() => codex.click());
  await settle();

  const accountChips = host.querySelector('[role="radiogroup"][aria-label*="Codex"]') as HTMLElement;
  expect(accountChips).not.toBeNull();
  expect([...accountChips.querySelectorAll('[role="radio"]')].map((chip) => chip.getAttribute("data-launch-account"))).toEqual(["codex-primary"]);

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts[0]).toMatchObject({ engine: "codex", accountId: "codex-primary" });
});

test("an active seat mounts the REAL conversation column — feed and composer, not a bespoke chat", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  const host = mount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("live");
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(host.querySelector("[data-agent-control-strip]")).not.toBeNull();
  expect((host.querySelector("textarea") as HTMLTextAreaElement).placeholder).toBe("what should get done in Atlas?");
  /* No draft on a seated project: a second create is not offered at all. */
  expect(confirmButton(host)).toBeNull();
});

for (const locale of ["en", "uk"] as const) {
  test(`the desktop seat's composer asks what Legatus should do, and a project's seat what to do in the project (${locale})`, async () => {
    setLocale(locale);
    try {
      seatStatus = { seat: activeSeat(), pending: null, exists: true };
      const legatus = mount([{ ...orchestratorFile, project: "legatus:install-1" }]);
      await settle();
      flushSync(() => undefined);
      expect((legatus.querySelector("textarea") as HTMLTextAreaElement).placeholder).toBe(locale === "uk" ? "що має зробити Легат?" : "what should Legatus get done?");
      const project = mount([orchestratorFile]);
      await settle();
      flushSync(() => undefined);
      expect((project.querySelector("textarea") as HTMLTextAreaElement).placeholder).toBe(locale === "uk" ? "що зробити в Atlas?" : "what should get done in Atlas?");
    } finally {
      setLocale("en");
    }
  });
}

test("the desktop panel opens an old seat from the single-record read", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  const old = { ...orchestratorFile, project: "atlas-former" };
  let reads = 0;
  transcriptRead = async () => {
    reads += 1;
    return Response.json({ conversationId: old.conversationId, file: old });
  };

  const host = mount([]);
  await settle();
  flushSync(() => undefined);

  expect(reads).toBe(1);
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Opening the conversation");
});

test("a board predecessor cannot suppress lookup of the incumbent path", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: false };
  const current = { ...orchestratorFile, path: "/transcripts/orch.current.jsonl", name: "orch.current.jsonl" };
  incumbentStatus = incumbent({ transcriptPath: current.path, liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  let reads = 0;
  transcriptRead = async () => {
    reads += 1;
    return Response.json({ conversationId: current.conversationId, file: current });
  };
  const predecessor = { ...orchestratorFile, path: "/transcripts/orch.archived.jsonl", migratedTo: current.path } as FileEntry;
  const host = mountReloadableCatalog([predecessor], []);
  await settle();
  flushSync(() => undefined);
  expect(reads).toBeGreaterThan(0);
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Opening the conversation");
  expect(host.textContent).not.toContain("Transcript not found");
});

test("the activation row on the board gives way to the newer transcript the incumbent names", async () => {
  /* No migratedTo marker yet: the board knows the activation row alone. */
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  const newer = { ...orchestratorFile, path: "/transcripts/orch.newer.jsonl", name: "orch.newer.jsonl" };
  incumbentStatus = incumbent({ transcriptPath: newer.path, liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  let reads = 0;
  transcriptRead = async () => {
    reads += 1;
    return Response.json({ conversationId: newer.conversationId, file: newer });
  };
  const said = (text: string) => JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] } });
  tailLines.set(orchestratorFile.path, [said("Said on the activation transcript")]);
  tailLines.set(newer.path, [said("Said on the newer transcript")]);
  const host = mount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);

  expect(reads).toBeGreaterThan(0);
  const column = host.querySelector('[data-orchestrator-conversation="conversation_orch"]')!;
  expect(column.textContent).toContain("Said on the newer transcript");
  expect(column.textContent).not.toContain("Said on the activation transcript");
});

test("a late lookup cannot replace the new seat after rotation", async () => {
  const late = Promise.withResolvers<Response>();
  let oldSignal: AbortSignal | null | undefined;
  const successor = { ...orchestratorFile, conversationId: "conversation_successor", path: "/transcripts/successor.jsonl" };
  transcriptRead = (signal) => {
    if (oldSignal === undefined) {
      oldSignal = signal;
      return late.promise;
    }
    return Promise.resolve(Response.json({ conversationId: successor.conversationId, file: successor }));
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  const render = (seat: Record<string, unknown>) => flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" files={[]} onClose={() => undefined}
      seatRead={{ status: { seat, pending: null, exists: true }, failed: false, refresh: async () => undefined } as never} />,
  ));
  render(activeSeat());
  await settle();
  render(activeSeat({ conversationId: successor.conversationId, path: successor.path, seatEpoch: 3 }));
  await settle();
  late.resolve(Response.json({ conversationId: orchestratorFile.conversationId, file: orchestratorFile }));
  await settle();
  flushSync(() => undefined);

  expect(oldSignal?.aborted).toBe(true);
  expect(host.querySelector('[data-orchestrator-conversation="conversation_successor"]')).not.toBeNull();
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).toBeNull();
});

test("a re-hosted seat binds to its successor transcript through the status read, with no rotation (#1182)", async () => {
  /* The viewer came back and the conversation is being written to a NEW
     transcript the catalog carries under its own native id: neither the seat's
     recorded path nor its recorded id names anything in view. The status read
     resolves the durable id to the registry's current generation, which is the
     only thing that can bind the two. */
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent({ transcriptPath: "/transcripts/orch.successor.jsonl", liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  const successor = { ...orchestratorFile, path: "/transcripts/orch.successor.jsonl", name: "orch.successor.jsonl", conversationId: "conversation_orch_successor" } as FileEntry;

  const host = mount([successor]);
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("live");
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch_successor"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Opening the conversation");
  /* Nothing was rotated to get here. */
  expect(rotatePosts).toHaveLength(0);
});

test("a restart-time status read that fails is retried, and the dock binds itself inside the bound (#1189)", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  /* The re-host replaced the transcript the seat recorded: only the successor
     is in the catalog, under its own native id, so the status read's
     `transcriptPath` is the only thing that can bind the two (#1182). */
  incumbentStatus = incumbent({ transcriptPath: "/transcripts/orch.successor.jsonl", liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  const successor = { ...orchestratorFile, path: "/transcripts/orch.successor.jsonl", name: "orch.successor.jsonl", conversationId: "conversation_orch_successor" } as FileEntry;
  /* The status route is still restarting and the transcript read has no row. */
  incumbentReadDown = true;

  const host = mount([successor]);
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("live");
  expect(bindReason(host)).toBe("catalog");
  expect(host.textContent).toContain("Transcript not found");
  expect(host.querySelector('[data-orchestrator-badge="missing"]')?.textContent).toContain("transcript missing");
  const failed = incumbentReads;
  expect(failed).toBeGreaterThan(0);

  /* The incumbent recovers during the automatic status retry. */
  incumbentReadDown = false;
  expect(UNBOUND_STATUS_RETRY_MS).toBeLessThan(SEAT_BIND_TIMEOUT_MS);
  const bound = () => host.querySelector('[data-orchestrator-conversation="conversation_orch_successor"]') !== null;
  const deadline = Date.now() + SEAT_BIND_TIMEOUT_MS + 5_000;
  while (!bound() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    flushSync(() => undefined);
  }

  /* The panel asked again on its own and bound to the successor inside the
     bound «opening…» is held to. */
  expect(incumbentReads).toBeGreaterThan(failed);
  expect(bound()).toBe(true);
  expect(bindReason(host)).toBeNull();
  expect(host.textContent).not.toContain("Opening the conversation");
  /* Resolution is all it was: no rotation, no second designation, no spawn. */
  expect(rotatePosts).toHaveLength(0);
  expect(seatPosts).toHaveLength(0);
  expect(spawnPosts).toBe(0);
}, SEAT_BIND_TIMEOUT_MS + 20_000);

test("a hung transcript read times out with its path and can be rebound", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: false };
  incumbentStatus = incumbent({ liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  let signal: AbortSignal | null | undefined;
  transcriptRead = (requestSignal) => {
    signal = requestSignal;
    // Hold the actual response body open until the request deadline aborts it.
    return Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        requestSignal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
      },
    })));
  };

  /* Nothing in the catalog answers for this seat, on any key — until it is
     re-read, which is the half this failure is actually missing. */
  jest.useFakeTimers();
  const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actGlobal.IS_REACT_ACT_ENVIRONMENT;
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  let host: HTMLElement;
  try {
    host = await act(async () => {
      const mounted = mountReloadableCatalog([], [orchestratorFile]);
      for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
      return mounted;
    });
  } finally {
    if (previousActEnvironment === undefined) delete actGlobal.IS_REACT_ACT_ENVIRONMENT;
    else actGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
  expect(panelState(host)).toBe("live");
  expect(host.textContent).toContain("Opening the conversation");
  expect(host.querySelector("[data-orchestrator-rebind]")).toBeNull();

  /* Advance the fixed deadline while the response body remains stalled. */
  flushSync(() => jest.advanceTimersByTime(SEAT_TRANSCRIPT_TIMEOUT_MS));
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  flushSync(() => undefined);
  jest.useRealTimers();

  expect(bindReason(host)).toBe("catalog");
  expect(signal?.aborted).toBe(true);
  expect(host.textContent).toContain("Transcript not found");
  expect(host.querySelector('[data-orchestrator-badge="missing"]')?.textContent).toContain("transcript missing");
  expect(host.textContent).toContain("/transcripts/orch.jsonl");
  expect(host.textContent).not.toContain("Opening the conversation");
  expect(host.querySelector("[data-orchestrator-rotate]")).not.toBeNull();
  /* Both ways forward, and rotation is neither of them. */
  expect(host.textContent).toContain("Open it on the board");
  const before = incumbentReads;
  flushSync(() => (host.querySelector("[data-orchestrator-rebind]") as HTMLButtonElement).click());
  await settle();
  flushSync(() => undefined);

  /* The failure is OVER: the transcript arrived and the conversation is on
     screen. Re-reading only the orchestrator endpoints would have left the panel
     on the same banner it was already on. */
  expect(bindReason(host)).toBeNull();
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Opening the conversation");
  /* Because Re-bind re-ran the reads the seat is resolved from AND the catalog
     read the conversation itself has to come out of. */
  expect(incumbentReads).toBeGreaterThan(before);
  expect(catalogReloads).toBe(1);
  expect(rotatePosts).toHaveLength(0);
  expect(seatPosts).toHaveLength(0);
  expect(spawnPosts).toBe(0);
}, SEAT_BIND_TIMEOUT_MS + 20_000);

test("the RUNTIME half of a bounded bind offers the same two ways forward, and Re-bind CLEARS it (#1182)", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent({ liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });
  /* The transcript IS in view, so resolution got that far. What has not answered
     is the runtime plane: authoritative, with no host evidence for a
     conversation whose pid is running, which holds the surface at
     `unresolved` — the other half of «opening…». It has the answer and is
     waiting to be asked: only `refreshRuntime()` moves it. */
  runtimePlaneOn = true;
  runtimeAnswer = hostedSession();
  const running = { ...orchestratorFile, proc: "running", pid: 4242 } as FileEntry;

  const host = mount([running]);
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("live");
  expect(bindReason(host)).toBeNull();

  await new Promise((resolve) => setTimeout(resolve, SEAT_BIND_TIMEOUT_MS + 250));
  await settle();
  flushSync(() => undefined);

  const banner = host.querySelector('[data-orchestrator-bind="surface"]') as HTMLElement | null;
  expect(banner).not.toBeNull();
  /* The reason is the runtime plane's, and the conversation itself is still on
     screen underneath it. */
  expect(banner!.textContent).toContain("runtime plane");
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();

  /* Re-bind AND the board, on this half too. */
  expect((banner!.querySelector("[data-orchestrator-open-board]") as HTMLAnchorElement).getAttribute("href"))
    .toBe("#c=conversation_orch");
  const before = incumbentReads;
  flushSync(() => (banner!.querySelector("[data-orchestrator-rebind]") as HTMLButtonElement).click());
  await settle();
  flushSync(() => undefined);

  /* The wait is over: the surface resolved and the banner is gone, with the
     conversation still where it was. */
  expect(bindReason(host)).toBeNull();
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  /* Because Re-bind asked the plane that was holding the surface unresolved. */
  expect(incumbentReads).toBeGreaterThan(before);
  expect(runtimeRefreshes).toBe(1);
  /* And rotation is neither of them — nor is a second designation or a spawn. */
  expect(rotatePosts).toHaveLength(0);
  expect(seatPosts).toHaveLength(0);
  expect(spawnPosts).toBe(0);
}, SEAT_BIND_TIMEOUT_MS + 20_000);

test("a cached incumbent retains its context when the transcript lookup misses (#1182)", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent({ liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 } });

  /* One good reading, taken while the viewer was up: this tab now REMEMBERS an
     alive host for the seat. */
  const before = mount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);
  expect(panelState(before)).toBe("live");

  /* Then the viewer restarts underneath the tab. The catalog answers for
     nothing, and every status read from here fails — so the only thing still
     saying «alive» is the memory. */
  incumbentReadDown = true;
  const host = remount([]);
  await settle();
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("live");
  /* The reading IS on hand — with no file in the catalog the board contributes
     no context of its own, so the header's model and wear can only be coming
     from the retained reading. */
  expect(incumbentRow(host)?.textContent).toContain("Opus 5.5");
  expect(host.querySelector("[data-orchestrator-context]")?.getAttribute("data-orchestrator-context")).toBe("24");
  expect(bindReason(host)).toBe("catalog");
  expect(host.textContent).toContain("Transcript not found");
  expect(host.textContent).toContain("Open it on the board");
}, SEAT_BIND_TIMEOUT_MS + 20_000);

test("a seat whose transcript is gone returns the panel to the draft", async () => {
  seatStatus = { seat: null, pending: null, exists: false };
  const host = mount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("draft");
  expect(host.querySelector("[data-orchestrator-mandate]")).not.toBeNull();
});

/* The seat OUTLIVES its conversation: the record stays designated after the
   operator closes the card, and the server refuses a plain spawn over it
   unless the body says `replaceIncumbent`. The flag follows the status read
   (seat record present, conversation gone), never the panel state a failed
   attempt has moved to. */
test("a create on a vacated seat carries replaceIncumbent on the first attempt", async () => {
  seatStatus = { seat: null, pending: null, exists: false };
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]!.replaceIncumbent).toBeUndefined();
  expect(seatPosts[0]!.expectedIncumbentSeatEpoch).toBeUndefined();
});

test("a retry after a refused create on a vacated seat still carries replaceIncumbent (fresh key)", async () => {
  seatStatus = { seat: null, pending: null, exists: false };
  seatResponses = [{ status: 400, body: { error: "orchestrator cwd could not be resolved", code: "cwd_unresolved" } }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(panelState(host)).toBe("intent-error");

  seatResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_orch", launchId: "launch-a", seat: activeSeat() } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.clientRequestId).not.toBe(seatPosts[0]!.clientRequestId);
  expect(seatPosts.map((post) => post.replaceIncumbent)).toEqual([undefined, undefined]);
  expect(seatPosts.map((post) => post.expectedIncumbentSeatEpoch)).toEqual([undefined, undefined]);
});

test("a same-key replay after a lost reply on a vacated seat still carries replaceIncumbent", async () => {
  seatStatus = { seat: null, pending: null, exists: false };
  seatResponses = [{ status: 0, body: null, throws: true }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(panelState(host)).toBe("intent-error");

  seatResponses = [{ status: 200, body: { ok: true, replayed: true, conversationId: "conversation_orch", seat: activeSeat() } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.clientRequestId).toBe(seatPosts[0]!.clientRequestId);
  expect(seatPosts.map((post) => post.replaceIncumbent)).toEqual([undefined, undefined]);
  expect(seatPosts.map((post) => post.expectedIncumbentSeatEpoch)).toEqual([undefined, undefined]);
});

test("a create with no seat record never carries replaceIncumbent, on the first attempt or the retry", async () => {
  seatStatus = { seat: null, pending: null, exists: true };
  seatResponses = [{ status: 400, body: { error: "orchestrator cwd could not be resolved", code: "cwd_unresolved" } }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(panelState(host)).toBe("intent-error");
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts.map((post) => "replaceIncumbent" in post)).toEqual([false, false]);
  expect(seatPosts.map((post) => "expectedIncumbentSeatEpoch" in post)).toEqual([false, false]);
});

test("a live seat offers no create form, so nothing can replace it from there", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  const host = mount([orchestratorFile]);
  await settle();

  expect(panelState(host)).not.toBe("draft");
  expect(host.querySelector("[data-orchestrator-confirm]")).toBeNull();
  expect(seatPosts).toHaveLength(0);
});

test("a finished seat says so and offers resume in place — never a green live badge", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  /* No process behind it: the capability matrix classifies this root as
     `resume`, so the conversation continues HERE rather than being replaced. */
  const host = mount([{ ...orchestratorFile, proc: null, activity: "idle" } as FileEntry]);
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("live");
  expect(host.textContent).toContain("finished");
  expect(host.textContent).toContain("resume this same conversation");
  /* The real composer is still the way through — no second create is offered. */
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(confirmButton(host)).toBeNull();

  /* A running one keeps the live badge it earned. */
  const live = remount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  expect(live.textContent).not.toContain("resume this same conversation");
});

test("after a lost reply lands, the next NEW draft carries a fresh key instead of replaying the old one", async () => {
  /* The sequence the seat route punishes: the reply is lost, the designation
     actually succeeded, the operator later closes that conversation, and then
     creates a new orchestrator. Replaying the old key there is answered with
     the completed intent — the button would appear to work and create nothing. */
  seatResponses = [{ status: 0, body: null, throws: true }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  const lost = String(seatPosts[0]!.clientRequestId);
  expect(panelState(host)).toBe("intent-error");

  /* The read catches up: that key DID reach an active seat. Live, and the
     lost-reply banner has retired with it rather than riding along forever. */
  seatStatus = { seat: activeSeat({ intent: { clientRequestId: lost, mode: "spawn", launchId: "launch-a", error: null } }), pending: null, exists: true };
  const live = remount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);
  expect(panelState(live)).toBe("live");
  expect(live.querySelector("[data-orchestrator-intent-error]")).toBeNull();

  /* The operator closes that conversation; the seat is vacant again. */
  seatStatus = { ...seatStatus, seat: null, exists: false };
  const again = remount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(again)).toBe("draft");

  seatResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_orch2", launchId: "launch-b", seat: activeSeat() } }];
  flushSync(() => confirmButton(again).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.clientRequestId).not.toBe(lost);
});

test("a key whose outcome is still unknown is KEPT — the retry converges instead of designating twice", async () => {
  seatResponses = [{ status: 0, body: null, throws: true }];
  const host = mount();
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  const lost = String(seatPosts[0]!.clientRequestId);

  /* The seat read shows nothing about this key: it may still be in flight, so
     the promise to converge stands and the retry replays it. */
  seatStatus = { seat: null, pending: null, exists: true };
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("intent-error");

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts[1]!.clientRequestId).toBe(lost);
});

test("a durable terminal error releases the key, so the corrected mandate is the one delivered", async () => {
  /* Transport loss, then the server's own record shows that intent FAILED.
     Replaying its key would re-deliver the original mandate (the seat command
     completes the ORIGINAL intent), so the corrected retry needs a new one. */
  seatResponses = [{ status: 0, body: null, throws: true }];
  const host = mount();
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  const lost = String(seatPosts[0]!.clientRequestId);

  seatStatus = {
    seat: null,
    pending: { ...pendingSeat("orchestrator cwd could not be resolved"), intent: { clientRequestId: lost, mode: "spawn", launchId: null, error: "orchestrator cwd could not be resolved" } },
    exists: true,
  };
  const reopened = remount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(reopened)).toBe("intent-error");
  expect(reopened.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("orchestrator cwd could not be resolved");

  seatResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_orch", launchId: "launch-a", seat: activeSeat() } }];
  flushSync(() => confirmButton(reopened).click());
  await settle();
  expect(seatPosts[1]!.clientRequestId).not.toBe(lost);
});

/* ------------------------------------------------------------------------- *
 * Slice B (#978): the incumbent header, the rotation advisory, and rotate.
 * ------------------------------------------------------------------------- */

const rotateButton = (host: HTMLElement) => host.querySelector("[data-orchestrator-rotate]") as HTMLButtonElement;
const incumbentRow = (host: HTMLElement) => host.querySelector("[data-orchestrator-incumbent]") as HTMLElement | null;

/** Mount on a live incumbent whose status read has already answered. The
    default seat is based on mandate v3 — a stale one, as every long-lived
    project's is (#1452). */
async function mountLive(status: Record<string, unknown> = incumbent(), seat: Record<string, unknown> = activeSeat()): Promise<HTMLElement> {
  seatStatus = { seat, pending: null, exists: true };
  incumbentStatus = status;
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  return host;
}

/* docs/design/ghost-seat.md §6.5: the head points at the running parallel
   self; its home is the feed. */
test("a running parallel self gives the seat head its outline twin and a chip that scrolls to the block", async () => {
  const deputy = {
    askId: "deputy_1", seatConversationId: "conversation_orch", deputyConversationId: "conversation_ghost",
    ask: { text: "Add a task: reviewer for the auth branch, and link it to the lane", images: 0, sender: null, origin: { kind: "operator" } },
    artifactPath: "/transcripts/ghost.jsonl", forkRecordCount: 40, forkBytes: 4096, state: "active",
    startedAt: "2026-08-13T10:05:00.000Z", activatedAt: "2026-08-13T10:05:02.000Z", endedAt: null, outcome: null,
    touched: { taskIds: [], pipelineIds: [], conversationIds: [] }, result: null,
  };
  incumbentStatus = incumbent();
  seatStatus = { seat: activeSeat(), pending: null, exists: true, deputies: [deputy] } as SeatFile;
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  expect(host.querySelector("[data-seat-head] [data-deputy-twin]")).not.toBeNull();
  const chip = host.querySelector<HTMLButtonElement>('[data-seat-deputy-chip="deputy_1"]')!;
  expect(chip.textContent).toBe("parallel · Add a task: reviewer for the auth branc…");
  /* The block the chip points at, wherever the feed drew it. */
  if (!host.querySelector('[data-deputy-block="deputy_1"]')) {
    const target = document.createElement("section");
    target.setAttribute("data-deputy-block", "deputy_1");
    document.body.append(target);
  }
  const scrolled: (string | null)[] = [];
  const prototype = HTMLElement.prototype as unknown as { scrollIntoView: (this: HTMLElement) => void };
  const original = prototype.scrollIntoView;
  prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) { scrolled.push(this.getAttribute("data-deputy-block")); };
  try {
    flushSync(() => chip.click());
  } finally {
    prototype.scrollIntoView = original;
  }
  expect(scrolled).toEqual(["deputy_1"]);
});

test("the header names the incumbent — engine, model, account and context percent", async () => {
  const host = await mountLive();

  const row = incumbentRow(host)!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Claude");
  expect(row.textContent).toContain("Opus 5.5");
  expect(row.textContent).toContain(translate("en", "reasoningTier.high"));
  /* The account catalog's own label, resolved from the id the server reports. */
  expect(row.textContent).toContain("spare");
  expect(row.querySelector("[data-orchestrator-context]")?.getAttribute("data-orchestrator-context")).toBe("24");
  expect(row.textContent).toContain("24%");
});

test("a server recommendation is SHOWN, in the server's own words, and rotates nothing by itself", async () => {
  const host = await mountLive(incumbent({
    context: { tokens: 620_000, limit: 1_000_000, percent: 62, estimated: false, basis: "provider-reported usage", policy: "claude-opus-1m" },
    rotation: {
      recommended: true,
      level: "strongly_recommend",
      advisory: "STRONGLY_RECOMMEND_ROTATION",
      reasons: [
        "context usage 620,000 tokens has reached the rotation threshold of 500,000 tokens (claude-opus-1m: 50% of a 1,000,000-token window)",
        "the designated conversation's host is gone; rotate, or resume it with send_message_to_orchestrator",
      ],
      causes: [
        { kind: "context", tokens: 620_000, estimated: false, thresholdTokens: 500_000, windowTokens: 1_000_000 },
        { kind: "host_gone" },
      ],
      thresholdUnknown: false,
    },
  }));

  const banner = host.querySelector("[data-orchestrator-rotation]")!;
  expect(banner.getAttribute("data-orchestrator-rotation")).toBe("strongly_recommend");
  expect(banner.textContent).toContain("Rotation strongly recommended");
  /* The server's threshold, worded for the operator: one line per cause, and
     the sentence it writes for an agent (which names a tool) is never printed. */
  const causes = [...banner.querySelectorAll("[data-orchestrator-rotation-cause]")].map((line) => line.textContent);
  expect(causes).toEqual([
    translate("en", "orchPanel.rotationContextTokens", { tokens: "620,000", threshold: "500,000" }),
    translate("en", "orchPanel.rotationDead"),
  ]);
  expect(banner.textContent).not.toContain("send_message_to_orchestrator");
  /* WORDS ONLY: no rotation was posted, and the conversation is untouched. */
  expect(rotatePosts).toHaveLength(0);
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
});

test("estimated context stays unconfirmed and preserves its source in the tooltip", async () => {
  const host = await mountLive(incumbent({
    context: { tokens: 525_000, limit: 1_000_000, percent: 53, estimated: true, basis: "ESTIMATE: transcript bytes / 4 — no provider-reported usage found", policy: "claude-opus-1m" },
  }));
  const context = incumbentRow(host)!.querySelector('[data-orchestrator-context="unconfirmed"]')!;
  expect(context.textContent).toBe("unconfirmed");
  expect(context.getAttribute("title")).toContain("transcript bytes / 4");
  expect(context.textContent).not.toContain("53%");
});

test("an estimate at 100% is never the red chip; a provider count there is", async () => {
  const chipTone = async (estimated: boolean) => {
    const host = await mountLive(incumbent({
      context: { tokens: 1_250_549, limit: 1_000_000, percent: 100, estimated, basis: "", policy: "claude-opus-1m" },
    }));
    const meter = incumbentRow(host)!.querySelector("[data-orchestrator-context]")!;
    const face = meter.querySelector("span") ?? meter;
    return { text: face.textContent, className: face.className };
  };

  const estimate = await chipTone(true);
  expect(estimate.text).toBe("unconfirmed");
  expect(estimate.className).not.toContain("text-danger");
  expect(estimate.className).toContain("text-muted");
  expect((await chipTone(false)).className).toContain("text-danger");
});

test("Rotate over a STALE seat opens the SAME draft with the mandate as ONE collapsed diff line, and keeps the incumbent's text one press away (#1452, #2942)", async () => {
  const host = await mountLive();

  /* The seat card already says the seat is behind, in the reading
     `get_orchestrator` gives an agent. */
  const flag = incumbentRow(host)!.querySelector("[data-orchestrator-mandate-version]");
  expect(flag?.getAttribute("data-orchestrator-mandate-version")).toBe("3");
  expect(incumbentRow(host)!.textContent).toContain(`mandate v3, default v${ORCHESTRATOR_PROMPT_VERSION}`);

  flushSync(() => rotateButton(host).click());
  await settle();

  expect(host.querySelector("[data-orchestrator-panel]")?.getAttribute("data-orchestrator-mode")).toBe("rotate");
  expect(host.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();
  /* Folded: no text box, no diff, one line naming both versions and the lines
     that differ. It never opens by itself. */
  const rules = mandateRules(host) as HTMLDetailsElement;
  expect(rules.open).toBe(false);
  expect(rules.getAttribute("data-orchestrator-mandate-state")).toBe("changed");
  expect(host.querySelector("[data-orchestrator-mandate]")).toBeNull();
  expect(host.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();
  const counts = lineCounts("run it", ORCHESTRATOR_SYSTEM_PROMPT);
  expect(rulesSummary(host)).toBe(`Mandate v3 → v${ORCHESTRATOR_PROMPT_VERSION} · lines: ${counts}`);
  /* The slot above the line: the existing keep button, and no sentence that
     would say the two versions a second time. */
  const stale = host.querySelector("[data-orchestrator-mandate-stale]") as HTMLElement;
  expect(stale.getAttribute("data-orchestrator-mandate-stale")).toBe("3");
  expect(stale.textContent).toBe("Keep the incumbent's mandate (based on v3)");
  expect(host.textContent).not.toContain("the current default is v");
  /* A rotation is not an introduction: this operator already has one running (#1163). */
  expect(host.querySelector("[data-orchestrator-intro]")).toBeNull();
  expect(host.textContent).not.toContain("Handoff from your predecessor");
  /* The account picker opens on the account the incumbent is running under. */
  expect(chosenAccount(host, "Claude")).toBe("spare");
  /* The successor continues in the predecessor's checkout. */
  expect(host.textContent).toContain("/repos/atlas/worktrees/board");
  /* The incumbent is still on the seat, and the panel still says so. */
  expect(panelState(host)).toBe("live");
  expect(incumbentRow(host)).not.toBeNull();

  /* Opened by the operator: the diff first, then the text box under it. */
  pressRules(host);
  expect(rules.open).toBe(true);
  const diff = host.querySelector("[data-orchestrator-mandate-diff]") as HTMLElement;
  const mandate = host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement;
  expect(mandate.value).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
  expect(diff.compareDocumentPosition(mandate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const rows = [...diff.querySelectorAll("[data-orchestrator-mandate-diff-line]")].map((row) => row.getAttribute("data-orchestrator-mandate-diff-line"));
  expect(rows.filter((kind) => kind === "+").length).toBe(Number(counts.match(/\+(\d+)/)![1]));
  expect(rows.filter((kind) => kind === "-").length).toBe(Number(counts.match(/−(\d+)/)![1]));
  /* Headings read one way and without their markdown marker; the editor is
     named by a visible label bound to it. */
  const unchangedHeadings = [...diff.querySelectorAll("[data-orchestrator-mandate-diff-line=' ']")].filter((row) => /^\s*#{1,6} /.test(row.textContent ?? ""));
  expect(unchangedHeadings).toHaveLength(0);
  expect(diff.textContent).not.toMatch(/(^|\s)#{2} [A-Z]/);
  const label = host.querySelector("label[for='orchestrator-mandate']") as HTMLLabelElement;
  expect(label.textContent).toBe("Mandate");

  /* The explicit choice: the incumbent's own text. The line says it is
     unchanged, the slot offers the way back, and nothing opened by itself. */
  pressRules(host);
  expect(rules.open).toBe(false);
  flushSync(() => (host.querySelector("[data-orchestrator-keep-incumbent]") as HTMLButtonElement).click());
  await settle();
  expect(rules.open).toBe(false);
  expect(rulesSummary(host)).toBe(`Mandate unchanged (v3; the current default is v${ORCHESTRATOR_PROMPT_VERSION}) (edit)`);
  expect(host.querySelector("[data-orchestrator-keep-incumbent]")).toBeNull();
  const restore = host.querySelector("[data-orchestrator-restore-default]") as HTMLButtonElement;
  expect(restore.textContent).toContain("Restore default");
  /* Unchanged has no diff to show, even once «(edit)» opens the text box. */
  pressRules(host);
  expect(host.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();
  expect((host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("run it");
  expect(host.textContent).not.toContain("Restore current mandate");
  /* ...and it is what the rotation posts. */
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);
  expect(rotatePosts[0]!.mandate).toBe("run it");
});

test("the restore button in the slot returns the changed line over the default, and an edit reads «your edit» against the incumbent (#2942)", async () => {
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();
  const counts = lineCounts("run it", ORCHESTRATOR_SYSTEM_PROMPT);
  flushSync(() => (host.querySelector("[data-orchestrator-keep-incumbent]") as HTMLButtonElement).click());
  await settle();
  flushSync(() => (host.querySelector("[data-orchestrator-restore-default]") as HTMLButtonElement).click());
  await settle();
  expect(rulesSummary(host)).toBe(`Mandate v3 → v${ORCHESTRATOR_PROMPT_VERSION} · lines: ${counts}`);
  expect(host.querySelector("[data-orchestrator-keep-incumbent]")).not.toBeNull();
  expect(host.querySelector("[data-orchestrator-restore-default]")).toBeNull();

  pressRules(host);
  const edited = `${ORCHESTRATOR_SYSTEM_PROMPT}\nOne more rule.`;
  type(host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement, edited);
  await settle();
  expect(rulesSummary(host)).toBe(`Mandate v3 → your edit · lines: ${lineCounts("run it", edited)}`);
  /* Typing leaves the section as the operator left it: open. */
  expect((mandateRules(host) as HTMLDetailsElement).open).toBe(true);
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts[0]!.mandate).toBe(edited);
});

test("Rotate over a seat on the CURRENT default says the mandate is unchanged, with no diff and nothing to open but the editor (#2942)", async () => {
  const host = await mountLive(incumbent(), activeSeat({ mandate: "run it, my way", promptVersion: ORCHESTRATOR_PROMPT_VERSION }));
  expect(incumbentRow(host)!.querySelector("[data-orchestrator-mandate-version]")).toBeNull();

  flushSync(() => rotateButton(host).click());
  await settle();

  const rules = mandateRules(host) as HTMLDetailsElement;
  expect(rules.getAttribute("data-orchestrator-mandate-state")).toBe("unchanged");
  expect(rulesSummary(host)).toBe(`Mandate unchanged (v${ORCHESTRATOR_PROMPT_VERSION}) (edit)`);
  expect(rules.open).toBe(false);
  expect(host.querySelector("[data-orchestrator-mandate]")).toBeNull();
  expect(host.querySelector("[data-orchestrator-mandate-stale]")).toBeNull();
  expect(host.querySelector("[data-orchestrator-keep-incumbent]")).toBeNull();
  expect(host.querySelector("[data-orchestrator-restore-default]")).toBeNull();

  /* «(edit)» reaches the editor, and still no diff: nothing differs. */
  pressRules(host);
  expect((host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("run it, my way");
  expect(host.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();

  flushSync(() => (host.querySelector("[data-orchestrator-rotate-cancel]") as HTMLButtonElement).click());
  await settle();
  expect(host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
});

test("Rotate over bespoke rules (no version) keeps them — they claim no version, are never stale, and say so on the line", async () => {
  const host = await mountLive(incumbent(), activeSeat({ mandate: "my own rules", promptVersion: null }));
  expect(incumbentRow(host)!.querySelector("[data-orchestrator-mandate-version]")).toBeNull();

  flushSync(() => rotateButton(host).click());
  await settle();

  expect(rulesSummary(host)).toBe("Mandate unchanged (own rules) (edit)");
  pressRules(host);
  expect((host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("my own rules");
  expect(host.querySelector("[data-orchestrator-keep-incumbent]")).toBeNull();
  /* An edit over bespoke rules says where it started. */
  type(host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement, "my own rules\nand one more");
  await settle();
  expect(rulesSummary(host)).toBe("Mandate own rules → your edit · lines: +1 −0");
});

test("confirming a rotation posts to the ROTATE route, and never composes the handoff itself", async () => {
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();

  pressRules(host);
  type(host.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement, "You run Atlas now.");
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();

  expect(seatPosts).toHaveLength(0);
  expect(spawnPosts).toBe(0);
  expect(rotatePosts).toHaveLength(1);
  expect(rotatePosts[0]).toMatchObject({ project: "atlas", mandate: "You run Atlas now.", engine: "claude", model: "opus", effort: "high", accountId: "spare" });
  expect(String(rotatePosts[0]!.clientRequestId)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  /* No cwd: the server continues the successor in the predecessor's checkout. */
  expect(rotatePosts[0]!.cwd).toBeUndefined();
});

/* The incumbent's tier may be one global Turbo applied, which the rotate route
   swaps back to the tier the seat had before Turbo; only a speed the operator
   picks in the draft is sent. */
test("an untouched rotate draft on a Codex seat sends no speed, so the server's inheritance decides it", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent({ engine: "codex", model: "gpt-6.1-sol", accountId: "codex-primary" });
  const host = mount([{ ...orchestratorFile, engine: "codex", model: "gpt-6.1-sol", serviceTier: "ultrafast", fast: true, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  flushSync(() => rotateButton(host).click());
  await settle();
  const speed = host.querySelector('select[aria-label="Codex speed mode"]') as HTMLSelectElement;
  expect(speed.value).toBe("");
  expect(speed.selectedOptions[0]?.textContent).toBe(translate("en", "draft.speedInherited"));
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);
  expect(rotatePosts[0]).toMatchObject({ engine: "codex", model: "gpt-6.1-sol" });
  expect("fast" in rotatePosts[0]!).toBe(false);
  expect("serviceTier" in rotatePosts[0]!).toBe(false);
});

test("a speed picked in the rotate draft is sent as the successor's explicit choice", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent({ engine: "codex", model: "gpt-6.1-sol", accountId: "codex-primary" });
  const host = mount([{ ...orchestratorFile, engine: "codex", model: "gpt-6.1-sol", serviceTier: "ultrafast", fast: true, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  flushSync(() => rotateButton(host).click());
  await settle();
  const speed = host.querySelector('select[aria-label="Codex speed mode"]') as HTMLSelectElement;
  flushSync(() => {
    speed.value = "standard";
    speed.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
  });
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);
  expect(rotatePosts[0]!.fast).toBe(false);
  expect("serviceTier" in rotatePosts[0]!).toBe(false);
});

test("a double-click rotates ONCE, and a retry after a lost reply replays the same key", async () => {
  rotateResponses = [{ status: 0, body: null, throws: true }];
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();

  const button = confirmButton(host);
  flushSync(() => {
    button.click();
    button.click();
  });
  await settle();
  expect(rotatePosts).toHaveLength(1);

  /* The reply was lost, so a successor may already exist: the draft says so and
     stays open over the incumbent, which is still on the seat. */
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("connection");
  expect(panelState(host)).toBe("live");

  rotateResponses = [{ status: 200, body: { ok: true, replayed: true, conversationId: "conversation_successor", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(2);
  expect(rotatePosts[1]!.clientRequestId).toBe(rotatePosts[0]!.clientRequestId);
});

test("a rotation the server refused surfaces in the panel with retry, and the retry carries a FRESH key", async () => {
  rotateResponses = [{ status: 409, body: { error: "no orchestrator is designated for this project", code: "no_incumbent" } }];
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("no orchestrator is designated");
  /* The incumbent's conversation was never taken away by the failure. */
  expect(panelState(host)).toBe("live");
  expect(incumbentRow(host)).not.toBeNull();

  rotateResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_successor", launchId: "launch-b", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(2);
  expect(rotatePosts[1]!.clientRequestId).not.toBe(rotatePosts[0]!.clientRequestId);
});

test("a rotation refused by another request's pending intent names what holds the seat and what clears it, ids in the tooltip", async () => {
  /* The operator pressed Replace about ten times behind a stuck automatic
     replacement and saw nothing: the 409 was dropped as «the poll reports it». */
  const holder = {
    ...pendingSeat(null),
    designatedAt: "2026-12-10T13:21:00.000Z",
    intent: { clientRequestId: "seat-autorotate-held", mode: "spawn", launchId: "launch-held", error: null,
      automaticReplacement: { conversationId: "conversation_orch", seatEpoch: 2 } },
  };
  const heldAt = new Date(Date.now() - 10_000).toISOString();
  holder.designatedAt = heldAt;
  const blockedBy = { clientRequestId: "seat-autorotate-held", seatEpoch: 2, launchId: "launch-held", designatedAt: heldAt,
    automatic: true, state: "stranded", clearsAt: new Date(Date.parse(heldAt) + 2 * 60_000).toISOString(), closable: true };
  seatStatus = { seat: activeSeat(), pending: holder, exists: true };
  incumbentStatus = incumbent();
  rotateResponses = [{ status: 409, body: { error: "an orchestrator seat transition is already in progress for this project (stranded)",
    code: "seat_intent_in_progress", admission: "refused", seat: holder, blockedBy } }];
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  flushSync(() => rotateButton(host).click());
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();

  expect(rotatePosts).toHaveLength(1);
  const notice = host.querySelector('[data-orchestrator-blocked="stranded"]');
  expect(notice?.getAttribute("role")).toBe("alert");
  // Status first, then the reason, then what clears it.
  expect(notice!.querySelector("p")?.textContent).toBe(translate("en", "orchPanel.blockedTitle"));
  const reason = notice!.querySelector("[data-orchestrator-blocked-reason]")!;
  expect(reason.textContent).toContain(translate("en", "orchPanel.blocked.stranded"));
  expect(reason.textContent).toStartWith("An automatic replacement started at ");
  const clears = notice!.querySelector("[data-orchestrator-blocked-clears]")!.textContent ?? "";
  expect(clears).toStartWith("It is retired automatically at ");
  expect(clears).toContain("Press again after that");
  // The ids stay out of the text and in the tooltip.
  expect(notice!.textContent).not.toContain("seat-autorotate-held");
  expect(notice!.textContent).not.toContain("already in progress");
  expect(reason.getAttribute("title")).toBe(translate("en", "orchPanel.blockedIds", { request: "seat-autorotate-held", launch: "launch-held" }));
  // A change only ten seconds old is not offered for closing yet.
  expect(notice!.querySelector("[data-orchestrator-close-stuck]")).toBeNull();
  // The incumbent keeps the seat and its conversation stays on screen.
  expect(panelState(host)).toBe("live");
  expect(incumbentRow(host)).not.toBeNull();

  /* Nothing was recorded for the refused key, so the next press is a new request. */
  rotateResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_successor", launchId: "launch-b", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(2);
  expect(rotatePosts[1]!.clientRequestId).not.toBe(rotatePosts[0]!.clientRequestId);
});

test("a stuck pending intent is named in the live panel and closes only after a confirm, with the reason", async () => {
  /* The read the seat route really returns: it reconciles first, so a stranded
     launch is still shown one minute in and is retired by the read at two. */
  const heldAt = new Date(Date.now() - 60_000).toISOString();
  const holder = { ...pendingSeat(null), seatEpoch: 3, designatedAt: heldAt,
    intent: { clientRequestId: "seat-autorotate-stuck", mode: "spawn", launchId: "launch-stuck", error: null,
      automaticReplacement: { conversationId: "conversation_orch", seatEpoch: 2 } } };
  const pendingBlocker = { clientRequestId: "seat-autorotate-stuck", seatEpoch: 3, launchId: "launch-stuck", designatedAt: heldAt,
    automatic: true, state: "stranded", clearsAt: new Date(Date.parse(heldAt) + 2 * 60_000).toISOString(), closable: true };
  seatStatus = { seat: activeSeat(), pending: holder, exists: true, pendingBlocker };
  incumbentStatus = incumbent();
  rotateResponses = [{ status: 200, body: { ok: true, closed: true, project: "atlas" } }];
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);

  const notice = host.querySelector('[data-orchestrator-stuck-intent] [data-orchestrator-blocked-variant="stuck"]');
  expect(notice?.querySelector("p")?.textContent).toBe(translate("en", "orchPanel.stuckTitle"));
  expect(notice!.querySelector("[data-orchestrator-blocked-reason]")?.textContent).toContain(translate("en", "orchPanel.blocked.stranded"));
  const open = notice!.querySelector("[data-orchestrator-close-stuck]") as HTMLButtonElement;
  expect(open.textContent).toBe(translate("en", "orchPanel.stuckClose"));
  flushSync(() => open.click());
  await settle();
  // Opening the confirm sends nothing.
  expect(rotatePosts).toEqual([]);
  const reason = host.querySelector("[data-orchestrator-close-stuck-reason]") as HTMLTextAreaElement;
  expect(reason.value).toBe(translate("en", "orchPanel.stuckReasonDefault"));
  flushSync(() => (host.querySelector("[data-orchestrator-close-stuck-cancel]") as HTMLButtonElement).click());
  expect(host.querySelector("[data-orchestrator-close-stuck-confirm]")).toBeNull();
  expect(rotatePosts).toEqual([]);

  flushSync(() => (host.querySelector("[data-orchestrator-close-stuck]") as HTMLButtonElement).click());
  await settle();
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  flushSync(() => (host.querySelector("[data-orchestrator-close-stuck-submit]") as HTMLButtonElement).click());
  await settle();
  expect(rotatePosts).toEqual([{ project: "atlas", closeStuckIntent: {
    clientRequestId: "seat-autorotate-stuck", seatEpoch: 3, reason: translate("en", "orchPanel.stuckReasonDefault"),
  } }]);
  // The re-read shows no pending intent, so the notice is gone and the seat stays.
  expect(host.querySelector("[data-orchestrator-stuck-intent]")).toBeNull();
  expect(panelState(host)).toBe("live");
});

test("a durable terminal error on a pending rotation is never hidden — it renders over the incumbent, with retry", async () => {
  seatStatus = {
    seat: activeSeat(),
    pending: pendingSeat("the successor's spawn was rejected with HTTP status 500"),
    exists: true,
  };
  incumbentStatus = incumbent();
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);

  /* Riding ALONGSIDE the live conversation, as slice A designed it… */
  expect(panelState(host)).toBe("live");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("spawn was rejected with HTTP status 500");

  /* …and the same error, with retry in place, once the rotate draft is open —
     stated ONCE, on the form that can act on it. */
  flushSync(() => rotateButton(host).click());
  await settle();
  const errors = host.querySelectorAll("[data-orchestrator-intent-error]");
  expect(errors).toHaveLength(1);
  expect(host.querySelector('[data-orchestrator-draft="rotate"] [data-orchestrator-intent-error]')?.textContent)
    .toContain("spawn was rejected with HTTP status 500");
  /* And it says what is true of a failed ROTATION: the incumbent still holds
     the seat, so «nothing is running» is never printed here. */
  expect(errors[0]!.textContent).toContain("still holds the seat");
  expect(confirmButton(host)).not.toBeNull();
});

test("once the successor holds the seat the panel shows IT, with the predecessor linked on the board", async () => {
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);

  /* The seat has advanced, and the rotate draft closes with it — no reload. */
  seatStatus = {
    seat: activeSeat({ conversationId: "conversation_successor", path: "/transcripts/successor.jsonl", predecessorConversationId: "conversation_orch" }),
    pending: null,
    exists: true,
  };
  incumbentStatus = incumbent({ conversationId: "conversation_successor", predecessorConversationId: "conversation_orch" });
  const successorFile = { ...orchestratorFile, path: "/transcripts/successor.jsonl", conversationId: "conversation_successor", proc: "running", pid: 4_243 } as FileEntry;
  const successor = remount([successorFile]);
  await settle();
  flushSync(() => undefined);

  expect(panelState(successor)).toBe("live");
  expect(successor.querySelector("[data-orchestrator-panel]")?.getAttribute("data-orchestrator-mode")).toBe("default");
  expect(successor.querySelector('[data-orchestrator-conversation="conversation_successor"]')).not.toBeNull();
  const link = successor.querySelector("[data-orchestrator-predecessor]") as HTMLAnchorElement;
  expect(link.getAttribute("data-orchestrator-predecessor")).toBe("conversation_orch");
  expect(link.getAttribute("href")).toBe("#c=conversation_orch");
});

test("closing the seat conversation returns the panel to the draft WITHOUT a reload", async () => {
  const host = await mountLive();
  expect(panelState(host)).toBe("live");

  /* The operator closes the card: the transcript is gone, so the seat reads
     `exists: false` on the very next poll — the panel is already mounted. */
  seatStatus = { ...seatStatus, seat: null, exists: false };
  await settle();
  await new Promise((resolve) => setTimeout(resolve, SEAT_POLL_MS + 5));
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("draft");
  expect(host.querySelector("[data-orchestrator-mandate]")).not.toBeNull();
  expect(incumbentRow(host)).toBeNull();
  /* One real seat poll has to elapse for «without a reload» to mean anything. */
}, SEAT_POLL_MS + 4_000);

test("a rotate draft left open when the seat is closed gives way to the create draft", async () => {
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();
  expect(host.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();

  seatStatus = { ...seatStatus, seat: null, exists: false };
  await settle();
  await new Promise((resolve) => setTimeout(resolve, SEAT_POLL_MS + 5));
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("draft");
  expect(host.querySelector('[data-orchestrator-draft="create"]')).not.toBeNull();
}, SEAT_POLL_MS + 4_000);

test("Rotate reads the incumbent BEFORE it opens, so the first press is prefilled too", async () => {
  /* The status read has not answered for this seat yet — the panel is up on
     what the board alone knows. Opening the draft against THAT would prefill
     the generic orchestrator defaults, and the launch module reads its defaults
     once, so the incumbent's real parameters would never arrive. */
  const host = await mountLive({ project: "atlas", designated: false, rotation: null, context: null });
  incumbentStatus = incumbent();

  flushSync(() => rotateButton(host).click());
  await settle();

  expect(host.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();
  expect(chosenAccount(host, "Claude")).toBe("spare");
  expect(host.textContent).toContain("/repos/atlas/worktrees/board");
});

test("a rotation whose reply never came keeps its key: the second Confirm replays it instead of rotating twice", async () => {
  /* «Accepted» is not «the seat moved». The POST lands, the seat re-read is
     stale (or lost), and the rotate draft is still open over the incumbent —
     so the next Confirm must carry the SAME key and converge on the one
     successor, never mint a fresh one and rotate again. */
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);
  /* The seat read has not caught up: the panel is still on the predecessor. */
  expect(panelState(host)).toBe("live");
  expect(host.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(2);
  expect(rotatePosts[1]!.clientRequestId).toBe(rotatePosts[0]!.clientRequestId);

  /* And once the read says where it landed, the key is spent: a genuinely new
     rotation carries a fresh one rather than replaying a completed intent. */
  const spent = String(rotatePosts[0]!.clientRequestId);
  seatStatus = {
    seat: activeSeat({ conversationId: "conversation_successor", intent: { clientRequestId: spent, mode: "spawn", launchId: "launch-b", error: null } }),
    pending: null,
    exists: true,
  };
  incumbentStatus = incumbent({ conversationId: "conversation_successor" });
  const successorFile = { ...orchestratorFile, conversationId: "conversation_successor", proc: "running", pid: 4_243 } as FileEntry;
  const successor = remount([successorFile]);
  await settle();
  flushSync(() => rotateButton(successor).click());
  await settle();
  flushSync(() => confirmButton(successor).click());
  await settle();
  expect(rotatePosts).toHaveLength(3);
  expect(rotatePosts[2]!.clientRequestId).not.toBe(spent);
});

test("a rotation still in the air keeps its draft when the seat's card is closed — retry replays it at the ROTATE route", async () => {
  /* Closing the card mid-rotation must not strand the flow: the retained key
     is reachable only from the rotate draft, and the create draft's retry would
     post a different key at the seat route — which refuses over a seat that is
     still designated. */
  rotateResponses = [{ status: 0, body: null, throws: true }];
  const host = await mountLive();
  flushSync(() => rotateButton(host).click());
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts).toHaveLength(1);

  seatStatus = { ...seatStatus, exists: false };
  await settle();
  await new Promise((resolve) => setTimeout(resolve, SEAT_POLL_MS + 5));
  await settle();
  flushSync(() => undefined);

  expect(host.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();
  expect(host.querySelector('[data-orchestrator-draft="create"]')).toBeNull();
  expect(host.textContent).toContain("The last rotation's outcome is unknown");
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent).toContain("connection");

  rotateResponses = [{ status: 200, body: { ok: true, replayed: true, conversationId: "conversation_successor", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(0);
  expect(rotatePosts).toHaveLength(2);
  expect(rotatePosts[1]!.clientRequestId).toBe(rotatePosts[0]!.clientRequestId);
}, SEAT_POLL_MS + 4_000);

test("the draft a closed conversation returns to can actually create — it says it is replacing the seat that outlived its card", async () => {
  /* The seat record outlives its transcript: a plain spawn over it is refused
     as an accidental rotation, which would make «the panel returns to draft»
     (PRD #976 decision 4) a button that always fails. */
  const host = await mountLive();
  seatStatus = { seat: null, pending: null, exists: false };
  await settle();
  await new Promise((resolve) => setTimeout(resolve, SEAT_POLL_MS + 5));
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("draft");

  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]!.replaceIncumbent).toBeUndefined();

  /* A first-ever orchestrator claims nothing of the kind. */
  seatPosts = [];
  seatStatus = { seat: null, pending: null, exists: true };
  const fresh = remount();
  await settle();
  flushSync(() => confirmButton(fresh).click());
  await settle();
  expect(seatPosts[0]!.replaceIncumbent).toBeUndefined();
  expect(seatPosts[0]!.expectedIncumbentSeatEpoch).toBeUndefined();
}, SEAT_POLL_MS + 4_000);

/* #1166: the seat DELIVERS the mandate, so it lands in the transcript as an
   ordinary message and the feed used to render those 8 KB as the operator's own
   bubble — 180 characters and a character count, as if they had said it. The
   seat named that delivery when it made it, and the evidence the dock's feed
   already fetches carries the fact — and the version — to the card. */
test("the dock renders the delivered mandate as the seat's own card, not as the operator's bubble", async () => {
  const delivered = [
    ORCHESTRATOR_SYSTEM_PROMPT,
    "## Handoff from your predecessor (rotation)",
    "You are replacing orchestrator conversation conversation_predecessor for project atlas.",
  ].join("\n\n");
  tailLines.set(orchestratorFile.path, [
    JSON.stringify({ type: "user", uuid: "row-mandate-1", timestamp: "2026-08-13T10:00:02.000Z", message: { role: "user", content: delivered } }),
  ]);
  /* The seat's own delivery, as the provenance route projects it: this seat is
     spawn-mode, so its launch id names the first prompt it was created with. */
  provenanceOccurrences = [{
    textDigest: messageTextDigest(delivered),
    deliveredAt: "2026-08-13T10:00:01.000Z",
    origin: "agent",
    mandate: { kind: "version", version: ORCHESTRATOR_PROMPT_VERSION },
  }];

  const host = await mountLive();

  const card = host.querySelector("[data-mandate-card]");
  expect(card).not.toBeNull();
  /* The seat's own recorded prompt version, carried by the delivery evidence —
     which is why the board's pane names the same mandate the same way. */
  expect(card!.textContent).toContain(`Mandate v${ORCHESTRATOR_PROMPT_VERSION}`);
  expect(card!.textContent).toContain("sent at seat creation");
  /* Folded away, and the rotation handoff is a section of the SAME card. The
     opening is read off the prompt itself, so a reworded mandate keeps this
     check able to fail. */
  const mandateOpening = ORCHESTRATOR_SYSTEM_PROMPT.split(" (issues")[0]!;
  expect(mandateOpening.length).toBeGreaterThan(20);
  expect(host.textContent).not.toContain(mandateOpening);
  expect(host.textContent).not.toContain("You are replacing orchestrator conversation");
  expect(card!.textContent).toContain("Rotation handoff");
  /* The operator's bubble is gone from the row entirely. */
  expect(host.innerHTML).not.toContain("data-user-bubble");
});

test("the same row without that evidence stays the message it was", async () => {
  /* The negative control for the case above: nothing about the TEXT makes a
     row a mandate, so with no delivery claiming it the dock renders the
     bubble it renders today. */
  tailLines.set(orchestratorFile.path, [
    JSON.stringify({ type: "user", uuid: "row-mandate-2", timestamp: "2026-08-13T10:00:02.000Z", message: { role: "user", content: ORCHESTRATOR_SYSTEM_PROMPT } }),
  ]);

  const host = await mountLive();

  expect(host.querySelector("[data-mandate-card]")).toBeNull();
  expect(host.innerHTML).toContain("data-user-bubble");
});

test("coming back to a project paints its conversation in the first commit, transcript and all", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent();
  tailLines.set(orchestratorFile.path, [
    JSON.stringify({ type: "assistant", uuid: "uuid-atlas-1", timestamp: "2026-08-13T10:05:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "Atlas mandate accepted." }] } }),
  ]);

  const dock = mountDock([orchestratorFile]);
  dock.open("atlas");
  await settle();
  flushSync(() => undefined);
  expect(panelState(dock.host)).toBe("live");
  expect(dock.host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(dock.host.textContent).toContain("Atlas mandate accepted.");

  /* A project with no orchestrator of its own: its own draft, its own read. */
  dock.open("borealis");
  await settle();
  expect(panelState(dock.host)).toBe("draft");

  /* Back to atlas. Nothing is awaited: this is the frame the switch itself
     produced, so no round trip can have contributed to it. The conversation is
     mounted on the same file with the transcript it was left showing — never
     a loading state, never a blank column that fills in a moment later. */
  dock.open("atlas");
  expect(panelState(dock.host)).toBe("live");
  expect(dock.host.querySelector('[data-orchestrator-conversation="conversation_orch"]')).not.toBeNull();
  expect(dock.host.textContent).toContain("Atlas mandate accepted.");
  /* The incumbent header is whole too — the model is read, not degraded to the
     dash a fresh 60s-cadence status read would leave for a minute. */
  expect(dock.host.textContent).toContain("Opus 5.5");

  /* The poll behind that paint still runs, and lands in place. */
  seatStatus = { seat: activeSeat({ conversationId: "conversation_successor", path: "/transcripts/successor.jsonl" }), pending: null, exists: true };
  await settle();
  expect(panelState(dock.host)).toBe("live");
});

/* ------------------------------------------------------------------------- *
 * The dock badge names the decision it is holding (issue #1167): «live» and
 * «live, and holding a question up at you» used to be the same word.
 * ------------------------------------------------------------------------- */

const stateBadge = (host: HTMLElement) => host.querySelector("[data-orchestrator-badge]") as HTMLElement;

const orchestratorQuestion = {
  kind: "question" as const,
  toolUseId: "tool-use-orch",
  transcriptPath: "/transcripts/orch.jsonl",
  pid: 4_242,
  askedAt: "2026-08-25T10:00:00.000Z",
  questions: [{ header: "Rollout window", question: "Approve the proposed rollout window", multiSelect: false, options: [] }],
};

test("a seat holding a question badges «needs you» in the warning tone, and names the decision", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  incumbentStatus = incumbent();
  const host = mount([{
    ...orchestratorFile,
    proc: "running",
    pid: 4_242,
    pendingQuestion: orchestratorQuestion,
    durableLineage: { kind: "spawn", role: "orchestrator", parentConversationId: null, reviewsConversationId: null, memberships: [] },
  } as FileEntry]);
  await settle();
  flushSync(() => undefined);

  const badge = stateBadge(host);
  expect(badge.getAttribute("data-orchestrator-badge")).toBe("needs-you");
  expect(badge.textContent).toBe("needs you");
  expect(badge.className).toContain("warning");
  /* The SAME line the toast and the island popover carry — one derivation. */
  expect(badge.getAttribute("title")).toBe("Rollout window · Orchestrator");
});

test("a running seat uses the shared working word, and claims no decision in its tooltip", async () => {
  const host = await mountLive();

  const badge = stateBadge(host);
  expect(badge.getAttribute("data-orchestrator-badge")).toBe("working");
  expect(badge.textContent).toBe("working");
  expect(badge.hasAttribute("title")).toBeFalse();
});

test("the badge is localized with the rest of the dock", async () => {
  setLocale("uk");
  seatStatus = { seat: activeSeat(), pending: null, exists: true };
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242, pendingQuestion: orchestratorQuestion } as FileEntry]);
  await settle();
  flushSync(() => undefined);

  expect(stateBadge(host).getAttribute("data-orchestrator-badge")).toBe("needs-you");
  expect(stateBadge(host).textContent).toBe("потребує вас");
});


test.each([
  ["gpt-6-astra", "ultra", "gpt-6-luna"],
  ["gpt-6-astra", "max", "gpt-6-luna"],
  ["gpt-6.1-terra", "ultra", "gpt-6-luna"],
  ["gpt-6.1-terra", "max", "gpt-6-luna"],
] as const)("%s/%s to %s submits the displayed effort", async (from, effort, to) => {
  const host = mount();
  await settle();
  openRunsOn(host);
  const codex = [...host.querySelectorAll('[role="radio"]')].find((node) => node.textContent === "Codex") as HTMLButtonElement;
  flushSync(() => codex.click());
  const modelSelect = host.querySelector('select[aria-label="Agent model"]') as HTMLSelectElement;
  const effortSelect = host.querySelector('select[aria-label="Reasoning effort level"]') as HTMLSelectElement;
  const select = (field: HTMLSelectElement, value: string) => flushSync(() => {
    field.value = value;
    field.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
  });
  select(modelSelect, from);
  select(effortSelect, effort);
  expect(effortSelect.value).toBe(effort);
  select(modelSelect, to);
  expect(modelSelect.value).toBe(to);
  const expected = effort === "ultra" ? "" : effort;
  expect(effortSelect.value).toBe(expected);
  expect(effortSelect.selectedOptions[0]?.textContent).toBe(expected || "effort: default");
  expect(dom.sessionStorage.getItem("llvOrchestratorDraft:atlas:effort")).toBe(expected || null);
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]?.model).toBe(to);
  expect(seatPosts[0]?.effort).toBe(expected || undefined);
});

test("the kanban seat's inline header draws the predecessor link as a glyph, with its words on the name and the title (#1681)", async () => {
  /* The identity beside this link has a flex-basis of 0 — so a label here
     does not shrink, it takes the model name and the account badge away. Inline the link is the
     glyph alone; the dock's row wraps, so there it keeps its words. */
  incumbentStatus = incumbent({ predecessorConversationId: "conversation_predecessor" });
  const read = {
    status: { seat: activeSeat({ predecessorConversationId: "conversation_predecessor" }), pending: null, exists: true, viewerMcpRegistered: true },
    failed: false,
    refresh: async () => undefined,
  } as never;
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" seatRead={read} />,
  ));
  await settle();
  flushSync(() => undefined);

  const label = translate("en", "orchPanel.predecessor");
  const inline = (host as unknown as HTMLElement).querySelector("[data-orchestrator-predecessor]") as HTMLAnchorElement;
  expect(inline.getAttribute("data-orchestrator-predecessor")).toBe("conversation_predecessor");
  expect(inline.getAttribute("href")).toBe("#c=conversation_predecessor");
  /* No words in the row, and both of them reachable without it. */
  expect(inline.textContent).toBe("");
  expect(inline.getAttribute("aria-label")).toBe(label);
  expect(inline.getAttribute("title")).toContain(label);
  expect(inline.getAttribute("title")).toContain(translate("en", "orchPanel.predecessorTitle"));
  /* It wears the row's button frame and sits on the row's centre line, so it
     reads as an action beside Rotate rather than a stray glyph above it. */
  expect(inline.className).toContain("border-border");
  expect(inline.className).toContain("h-6");
  expect(inline.className).toContain("self-center");
  expect(inline.className).not.toContain("self-start");

  /* The dock, for contrast: the same link, with its label drawn. */
  incumbentStatus = incumbent({ conversationId: "conversation_successor", predecessorConversationId: "conversation_predecessor" });
  seatStatus = { seat: activeSeat({ conversationId: "conversation_successor", path: "/transcripts/successor.jsonl", predecessorConversationId: "conversation_predecessor" }), pending: null, exists: true };
  const dock = remount([{ ...orchestratorFile, path: "/transcripts/successor.jsonl", conversationId: "conversation_successor", proc: "running", pid: 4_243 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  const docked = dock.querySelector("[data-orchestrator-predecessor]") as HTMLAnchorElement;
  expect(docked.textContent).toBe(label);
  expect(docked.getAttribute("aria-label")).toBeNull();
});

test("the dock names and draws Legatus's own seat as Legatus, and a project's seat as its orchestrator", async () => {
  const dock = mountDock([]);
  const read = () => {
    const header = dock.host.querySelector('[data-seat-head="dock"]')!;
    return {
      role: dock.host.querySelector('[data-role-host="dock"]')!.getAttribute("data-role"),
      mark: header.querySelector("[data-role-mark]")!.getAttribute("data-role-mark"),
      /* The frame mark's emblem: Legatus's own columns, never the role-less agent's Bot. */
      emblem: [...header.querySelector("[data-role-mark] svg")!.classList].find((name) => name !== "lucide" && name.startsWith("lucide-")),
      avatar: header.querySelector("img[data-role-avatar]")!.getAttribute("data-role-avatar"),
      title: header.querySelector(".font-semibold")!.textContent,
      /* The line under the title: the project's name, which for Legatus is the title again. */
      subtitle: header.querySelector(".font-semibold")!.parentElement!.querySelector(".text-caption")?.textContent ?? null,
      /* The header keeps its fixed height whether it carries one line or two. */
      height: header.classList.contains("h-11"),
    };
  };
  dock.open("legatus:install-1");
  await settle();
  expect(read()).toEqual({ role: "legatus", mark: "legatus", emblem: "lucide-shield", avatar: "legatus", title: "Legatus", subtitle: null, height: true });
  dock.open("atlas");
  await settle();
  expect(read()).toEqual({ role: "orchestrator", mark: "orchestrator", emblem: "lucide-waypoints", avatar: "orchestrator", title: "Orchestrator", subtitle: "atlas", height: true });
});

test("the Legatus seat wears its own title and mark, draws its lines under the header and its column, and «Needs you» pressed anywhere opens that column", async () => {
  resetDecisionSurfacesForTests();
  incumbentStatus = incumbent();
  const read = { status: { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: true }, failed: false, refresh: async () => undefined } as never;
  const columns: string[] = [];
  const legatus = {
    belowHeader: <p data-test-legatus-lines="">state, gauge, disclosure</p>,
    column: (tab: string) => { columns.push(tab); return <div data-test-legatus-column={tab} />; },
    count: 4,
    facts: <p data-test-legatus-facts="">Tick every 20 min Codex workers 14 / 30</p>,
  };
  /* A press before the seat is drawn: the column opens when it is. */
  requestLegatusNeeds();
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as never);
  const root = createRoot(host);
  roots.add(root);
  flushSync(() => root.render(
    <OrchestratorPanel project="legatus:install-1" projectName="Legatus" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" seatRead={read} legatus={legatus as never} />,
  ));
  await settle();
  flushSync(() => undefined);
  const head = host.querySelector("[data-seat-head]")!;
  expect(head.querySelector(".seat-title strong")!.textContent).toBe("Legatus");
  expect(head.querySelector(".seat-title .proj")).toBeNull();
  /* Its mark is Legatus's own costume and frame role, never the orchestrator's headset (slice 14a). */
  expect(head.querySelector("[data-legatus-mark] img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
  expect(head.querySelector("[data-role-mark]")!.getAttribute("data-role-mark")).toBe("legatus");
  expect(head.querySelector('[data-role-avatar="orchestrator"]')).toBeNull();
  expect(host.querySelector("[data-test-legatus-lines]")).not.toBeNull();
  /* The header's second row is the facts alone: no control and no incident row of a project's seat in it. */
  expect([...head.querySelector(".seat-meta")!.children].map((child) => child.hasAttribute("data-test-legatus-facts"))).toEqual([true]);
  expect(head.querySelector("[data-orchestrator-incumbent], [data-seat-tick-switch], [data-orchestrator-rotate], [data-worker-limit-chip]")).toBeNull();
  /* Four forms wait across projects, and the seat's word is still its own turn's: the column counts the forms. */
  expect(head.querySelector("[data-orchestrator-badge]")!.getAttribute("data-orchestrator-badge")).not.toBe("needs-you");
  /* The pending press opened the column on «Needs you», once. Too narrow to stand
     beside the chat, it takes the chat's whole place, and the composer goes with the chat. */
  expect(host.querySelector('[data-legatus-column-alone] [data-test-legatus-column="decisions"]')).not.toBeNull();
  expect(host.querySelector("[data-orchestrator-conversation]")).toBeNull();
  expect(host.querySelector("[data-decision-strip]")).toBeNull();

  /* Closed again, the strip says the header's count; a new press reopens the column. */
  await act(async () => { (host.querySelector("[data-report-log-toggle]") as HTMLButtonElement).click(); });
  expect(host.querySelector("[data-test-legatus-column]")).toBeNull();
  expect(host.querySelector("[data-orchestrator-conversation]")).not.toBeNull();
  expect(host.querySelector("[data-decision-strip]")!.getAttribute("data-decision-strip")).toBe("4");
  await act(async () => { requestLegatusNeeds(); await settle(); });
  expect(host.querySelector('[data-test-legatus-column="decisions"]')).not.toBeNull();
  resetDecisionSurfacesForTests();
});

/** A browser commits React's update between two listeners of one native event;
    a dispatch from script does not. Every window listener bound while this is on
    flushes after it runs. */
function flushBetweenWindowListeners(): { restore: () => void } {
  const target = dom as unknown as { addEventListener: (...args: unknown[]) => void; removeEventListener: (...args: unknown[]) => void };
  const add = target.addEventListener;
  const remove = target.removeEventListener;
  const wrapped = new Map<unknown, unknown>();
  target.addEventListener = function (this: unknown, type, listener, options) {
    if (type !== "keydown" && type !== "pointerdown") return add.call(this, type, listener, options);
    const flushing = wrapped.get(listener) ?? ((event: unknown) => { flushSync(() => (listener as (event: unknown) => void)(event)); });
    wrapped.set(listener, flushing);
    return add.call(this, type, flushing, options);
  };
  target.removeEventListener = function (this: unknown, type, listener, options) {
    return remove.call(this, type, wrapped.get(listener) ?? listener, options);
  };
  return { restore: () => { target.addEventListener = add; target.removeEventListener = remove; } };
}

test("the Legatus seat's controls stand behind its settings button: opened by it and by a request for the tick panel, closed by Escape with the focus back", async () => {
  resetDecisionSurfacesForTests();
  resetPendingSeatTickPanel();
  incumbentStatus = incumbent({ project: "legatus:install-1" });
  const read = { status: { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: true }, failed: false, refresh: async () => undefined } as never;
  const legatus = { belowHeader: null, column: () => null, count: 0, facts: <p>facts</p> };
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as never);
  const root = createRoot(host);
  roots.add(root);
  const listeners = flushBetweenWindowListeners();
  /* New callbacks and arrays each time, as a poll hands the header. */
  const render = () => root.render(
    <OrchestratorPanel project="legatus:install-1" projectName="Legatus" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" seatRead={read} legatus={legatus as never} />,
  );
  flushSync(render);
  await settle();
  flushSync(() => undefined);
  const settings = host.querySelector("[data-seat-settings]") as HTMLButtonElement;
  expect(settings.getAttribute("aria-label")).toBe("Legatus controls: rotate, model, account and mandate");
  const popover = () => dom.document.querySelector("[data-seat-settings-popover]") as unknown as HTMLElement | null;
  expect(popover()).toBeNull();
  settings.focus();
  await act(async () => { settings.click(); await settle(); });
  expect(settings.getAttribute("aria-expanded")).toBe("true");
  /* Every control of a project seat's row, one labelled row each, the tick as a button with no slider. */
  expect([...popover()!.querySelectorAll("dt")].map((label) => label.textContent)).toEqual(["Model", "Account", "Context", "Tick", "Reports", "Read aloud"]);
  expect(popover()!.querySelector("[role=slider], [data-seat-tick-switch]")).toBeNull();
  for (const control of ["[data-orchestrator-rotate]", "[data-seat-reports-chip]", "button[data-seat-tick-chip]", "[data-orchestrator-context]"]) expect(popover()!.querySelector(control)).not.toBeNull();
  /* Dispatched outside `act`, so React commits between two listeners as it does in a browser. */
  const dismiss = async (event: unknown, target: unknown = window) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    (target as EventTarget).dispatchEvent(event as Event);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await act(async () => { await settle(); });
  };
  const escape = () => dismiss(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const pressOutside = () => dismiss(new dom.MouseEvent("pointerdown", { bubbles: true }), dom.document.body);
  /* A panel opened from the settings, with the header re-rendered under it: each press closes one window. */
  for (const [chipSelector, panelSelector] of [["button[data-seat-tick-chip]", "[data-seat-tick-popover]"], ["[data-seat-reports-chip]", "[data-seat-reports-popover]"]] as const) {
    for (const press of [escape, pressOutside]) {
      if (!popover()) await act(async () => { settings.focus(); settings.click(); await settle(); });
      const chip = popover()!.querySelector(chipSelector) as HTMLButtonElement;
      await act(async () => { chip.focus(); chip.click(); await settle(); });
      expect(dom.document.querySelector(panelSelector)).not.toBeNull();
      await act(async () => { render(); await settle(); });
      await press();
      expect(dom.document.querySelector(panelSelector)).toBeNull();
      expect(popover()).not.toBeNull();
      if (press === escape) expect(dom.document.activeElement as unknown).toBe(chip);
      await press();
      expect(popover()).toBeNull();
    }
  }
  await act(async () => { settings.focus(); settings.click(); await settle(); });
  await escape();
  expect(popover()).toBeNull();
  expect(dom.document.activeElement as unknown).toBe(settings);
  listeners.restore();
  /* The board's notice asks for the tick panel: the settings open and their tick answers. */
  await act(async () => { requestSeatTickPanel("legatus:install-1"); await settle(); });
  expect(popover()).not.toBeNull();
  expect(dom.document.querySelector('[data-seat-tick-popover="legatus:install-1"]')).not.toBeNull();
  resetPendingSeatTickPanel();
});

test("an open incident takes the Legatus seat's word and dot, on the open head and on the folded strip, and never a project seat's", async () => {
  incumbentStatus = incumbent();
  const read = { status: { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: true }, failed: false, refresh: async () => undefined } as never;
  const word = async (slots: { incident?: boolean } | null, collapsed = false) => {
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.append(host as never);
    const root = createRoot(host);
    roots.add(root);
    const legatus = slots ? { belowHeader: null, column: () => null, count: 0, facts: null, ...slots } : undefined;
    flushSync(() => root.render(
      <OrchestratorPanel project={slots ? "legatus:install-1" : "atlas"} projectName="Seat" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" collapsed={collapsed} seatRead={read} {...(legatus ? { legatus: legatus as never } : {})} />,
    ));
    await settle();
    flushSync(() => undefined);
    const state = host.querySelector(".seat-title .state")!;
    return { text: state.textContent, danger: state.classList.contains("failed") };
  };
  expect(await word({ incident: true })).toEqual({ text: "incident", danger: true });
  expect(await word({ incident: true }, true)).toEqual({ text: "incident", danger: true });
  const calm = await word({ incident: false });
  expect(calm.text).not.toBe("incident");
  expect(calm.danger).toBe(false);
  expect(await word(null)).toEqual(calm);
});

test("a panel handed its host's seat read shows that seat and never polls the seat route itself (#1695 kanban seat)", async () => {
  let seatReads = 0;
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("/api/orchestrator/seat?project=")) seatReads += 1;
    return stubbed(input, init);
  }) as typeof fetch;
  incumbentStatus = incumbent();
  const read = { status: { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: true }, failed: false, refresh: async () => undefined } as never;
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" seatRead={read} />,
  ));
  await settle();
  flushSync(() => undefined);
  expect(incumbentRow(host as unknown as HTMLElement)).not.toBeNull();
  expect(seatReads).toBe(0);
});

test("the report log sits beside the seat's chat only where the chat keeps 1.5 times its old minimum, and the toggle still shows it narrower", async () => {
  /* It first opened at a 720 px seat as a 300 px column: a 420 px chat. */
  expect(REPORT_LOG_CHAT_MIN_WIDTH).toBe(1.5 * (720 - 300));
  expect(REPORT_LOG_SPLIT_WIDTH).toBe(REPORT_LOG_CHAT_MIN_WIDTH + REPORT_LOG_MIN_WIDTH);
  incumbentStatus = incumbent();
  const read = { status: { seat: activeSeat(), pending: null, exists: true, viewerMcpRegistered: true }, failed: false, refresh: async () => undefined } as never;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as never);
  const root = createRoot(host);
  roots.add(root);
  flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={[{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]} onClose={() => undefined} variant="seat" seatRead={read} />,
  ));
  await settle();
  flushSync(() => undefined);
  const resizePanel = (width: number) => {
    const panel = host.querySelector("[data-orchestrator-panel]");
    for (const observer of resizeObservers) {
      if (observer.targets.includes(panel)) flushSync(() => observer.callback([{ contentRect: { width } }]));
    }
  };
  const toggle = () => host.querySelector("[data-report-log-toggle]") as HTMLButtonElement;
  const read_ = () => ({
    layout: host.querySelector("[data-report-log-layout]")?.getAttribute("data-report-log-layout") ?? null,
    log: host.querySelector("[data-report-log]") !== null,
    toggle: toggle().getAttribute("data-report-log-toggle"),
  });
  const closed = { layout: null, log: false, toggle: "closed" };
  const beside = { layout: "beside", log: true, toggle: "open" };

  /* Where it used to open, and one pixel short of the new width: closed. */
  for (const width of [720, 900, REPORT_LOG_SPLIT_WIDTH - 1]) {
    resizePanel(width);
    expect(read_()).toEqual(closed);
  }
  resizePanel(REPORT_LOG_SPLIT_WIDTH);
  expect(read_()).toEqual(beside);

  /* Narrower, the header toggle shows it in the transcript's place, and that
     is not remembered: the beside state stays the project's default. */
  resizePanel(REPORT_LOG_SPLIT_WIDTH - 1);
  flushSync(() => toggle().click());
  expect(read_()).toEqual({ layout: null, log: true, toggle: "open" });
  expect(dom.localStorage.getItem("llvReportLogBeside:atlas")).toBeNull();
  flushSync(() => toggle().click());
  expect(read_()).toEqual(closed);

  /* Wide enough, hiding it is remembered for the project, as before. */
  resizePanel(1_400);
  expect(read_()).toEqual(beside);
  flushSync(() => toggle().click());
  expect(read_()).toEqual(closed);
  expect(dom.localStorage.getItem("llvReportLogBeside:atlas")).toBe("0");
  resizePanel(REPORT_LOG_SPLIT_WIDTH - 1);
  resizePanel(1_400);
  expect(read_()).toEqual(closed);
  flushSync(() => toggle().click());
  expect(read_()).toEqual(beside);
  expect(dom.localStorage.getItem("llvReportLogBeside:atlas")).toBe("1");
});

/* ------------------------------------------------------------------------ */
/* A failed designation says what happened and what to press, and a failed   */
/* launch never leaves the pane on «creating».                               */
/* ------------------------------------------------------------------------ */

const INCIDENT_BUSY = "account mutation is busy; held by Codex login commit (pid 9559, age 2 ms); retry shortly";
const failureText = (host: HTMLElement) => host.querySelector("[data-orchestrator-failure-text]")?.textContent?.trim() ?? "";
const failureHint = (host: HTMLElement) => host.querySelector("[data-orchestrator-failure-hint]")?.textContent?.trim() ?? "";

function failedCreation(error: string): Record<string, unknown> {
  return {
    error,
    clientRequestId: "req-bbbbbbbb",
    seatEpoch: 3,
    conversationId: null,
    designatedAt: "2026-10-05T09:00:00.000Z",
    terminalizedAt: "2026-10-05T09:01:18.000Z",
  };
}

test.each(["en", "uk"] as const)("a busy account store is told in plain words, with no engine and no pid (%s)", async (lang) => {
  setLocale(lang);
  /* The answer the seat route gives once its own waiting is spent, over an
     intent whose launch was accepted and is therefore still pending. */
  seatResponses = [{ status: 503, body: { error: "the account store stayed busy, so the designation could not be recorded; try again", code: "seat_store_busy", retryable: true, seat: null } }];
  const host = mount();
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();

  expect(panelState(host)).toBe("intent-error");
  expect(failureText(host)).toBe(translate(lang, "orchPanel.failureStoreBusy"));
  expect(failureHint(host)).toBe(translate(lang, "orchPanel.failureRetrySameHint"));
  const said = host.querySelector("[data-orchestrator-intent-error]")?.textContent ?? "";
  expect(said).not.toMatch(/pid|Codex|mutation|held by/i);
  expect(confirmButton(host).textContent).toContain(translate(lang, "orchPanel.confirmRetry"));

  /* The same key is replayed, and the read that seated the launch retires the
     banner: the pane and the card now name the same conversation. */
  const key = String(seatPosts[0]!.clientRequestId);
  seatStatus = { seat: activeSeat({ intent: { clientRequestId: key, mode: "spawn", launchId: "launch-a", error: null } }), pending: null, exists: true };
  const live = remount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);
  expect(panelState(live)).toBe("live");
  expect(live.querySelector("[data-orchestrator-intent-error]")).toBeNull();
});

test.each(["en", "uk"] as const)("a failure recorded with the lock's own diagnostic is never shown raw (%s)", async (lang) => {
  setLocale(lang);
  seatStatus = { seat: null, pending: null, lastFailure: failedCreation(INCIDENT_BUSY), exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);

  expect(panelState(host)).toBe("intent-error");
  expect(failureText(host)).toBe(translate(lang, "orchPanel.failureStoreBusy"));
  expect(failureHint(host)).toBe(translate(lang, "orchPanel.failureRetryHint"));
  expect(host.querySelector("[data-orchestrator-intent-error]")?.textContent ?? "").not.toMatch(/9559|Codex|mutation/);
});

test.each(["en", "uk"] as const)("the desktop banner for a failed designation carries the failure's time under its title (%s)", async (lang) => {
  setLocale(lang);
  seatStatus = { seat: null, pending: null, lastFailure: failedCreation(INCIDENT_BUSY), exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);

  const time = host.querySelector("[data-orchestrator-intent-error] [data-orchestrator-failure-time]");
  expect(time?.getAttribute("datetime")).toBe("2026-10-05T09:01:18.000Z");
  expect(time?.textContent ?? "").not.toMatch(/AM|PM/);
  /* One line between the title and the error text. */
  expect(time?.nextElementSibling?.hasAttribute("data-orchestrator-failure-text")).toBe(true);
});

test.each(["en", "uk"] as const)("lost response, then the launch times out: the pane leaves «creating» for one error with retry, and a reload agrees (%s)", async (lang) => {
  setLocale(lang);
  /* The request that began this designation never answered. */
  seatStatus = { seat: null, pending: pendingSeat(null), exists: true };
  const waiting = mount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(waiting)).toBe("creating");

  /* The launch's receipt turns terminal and the seat read records it. */
  seatStatus = { seat: null, pending: null, lastFailure: failedCreation("structured spawn transport failed: runtime host request timed out"), exists: true };
  const failed = remount();
  await settle();
  flushSync(() => undefined);

  expect(panelState(failed)).toBe("intent-error");
  expect(failed.querySelector('[role="status"]')?.textContent ?? "").not.toContain(translate(lang, "orchPanel.creating"));
  expect(failureText(failed)).toBe(translate(lang, "orchPanel.failureLaunchTimeout"));
  expect(failureHint(failed)).toBe(translate(lang, "orchPanel.failureLaunchHint"));
  expect(confirmButton(failed).textContent).toContain(translate(lang, "orchPanel.confirmRetry"));

  const reloaded = remount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(reloaded)).toBe("intent-error");
  expect(failureText(reloaded)).toBe(translate(lang, "orchPanel.failureLaunchTimeout"));

  /* Retry is a fresh designation: the failed one is history. */
  seatResponses = [{ status: 202, body: { ok: true, conversationId: "conversation_orch", launchId: "launch-b", seat: activeSeat() } }];
  flushSync(() => confirmButton(reloaded).click());
  await settle();
  expect(seatPosts).toHaveLength(1);
  expect(seatPosts[0]!.clientRequestId).not.toBe("req-bbbbbbbb");
});

test("lost response, then the launch settles: the pane shows the seated conversation after a reload", async () => {
  seatStatus = { seat: null, pending: pendingSeat(null), exists: true };
  const waiting = mount();
  await settle();
  flushSync(() => undefined);
  expect(panelState(waiting)).toBe("creating");

  seatStatus = { seat: activeSeat({ intent: { clientRequestId: "req-bbbbbbbb", mode: "spawn", launchId: "launch-a", error: null } }), pending: null, exists: true };
  const live = remount([orchestratorFile]);
  await settle();
  flushSync(() => undefined);
  expect(panelState(live)).toBe("live");
  expect(live.querySelector("[data-orchestrator-intent-error]")).toBeNull();
});

test("a failure with no plain sentence is still shown as it was recorded", async () => {
  seatStatus = { seat: null, pending: null, lastFailure: failedCreation("the project's folder could not be found on disk"), exists: true };
  const host = mount();
  await settle();
  flushSync(() => undefined);

  expect(failureText(host)).toBe("the project's folder could not be found on disk");
  expect(failureHint(host)).toBe(translate("en", "orchPanel.errorHint"));
});

const recoveryAlarm = (overrides: Record<string, unknown> = {}) => ({
  kind: "unfinished-session", role: "orchestrator", projectName: "Atlas", conversationId: "conversation_orch", seatEpoch: 2,
  since: new Date(Date.now() - 37 * 60_000).toISOString(), lastUnresponsiveAt: null, recovered: false, unconfirmed: null, waiting: 2, nextAttemptAt: null,
  ...overrides,
});

/** The seat as the kanban board draws it: folded by default, the fold being its parent's. */
function mountFoldedSeat(files: FileEntry[]): { host: HTMLElement; folds: () => boolean[] } {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  const history: boolean[] = [];
  let collapsed = true;
  const render = () => flushSync(() => root.render(
    <OrchestratorPanel project="atlas" projectName="Atlas" projectCwd="/repos/atlas" files={files} variant="seat" collapsed={collapsed}
      onClose={() => { collapsed = !collapsed; history.push(collapsed); setTimeout(render, 0); }} />,
  ));
  render();
  return { host: host as unknown as HTMLElement, folds: () => [...history] };
}

test("a blocked recovery shows its words with a Replace button beside them that opens the rotate draft and sends nothing", async () => {
  setLocale("uk");
  seatStatus = { seat: activeSeat(), pending: null, exists: true, recoveryAlarm: recoveryAlarm() } as SeatFile;
  incumbentStatus = incumbent();
  const refreshed = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  const alarm = refreshed.querySelector('[data-seat-recovery-alarm="unfinished-session"]')!;
  expect(alarm.getAttribute("role")).toBe("alert");
  expect(alarm.querySelector("[data-seat-recovery-title]")!.textContent).toMatch(/^Оркестратор проєкту «Atlas» не відповідає з (\d{1,2} \S+, )?\d\d:\d\d\.$/);
  expect([...alarm.querySelectorAll("[data-seat-recovery-line]")].map(line => line.textContent)).toEqual([
    "Попередній сеанс не завершився, тому новий не запущено.",
    "У черзі 2 повідомлення, збережені без змін. Повторно вони не надсилаються.",
  ]);
  /* The seat's own word agrees with the alarm instead of calling a silent seat «working». */
  expect(refreshed.querySelector("[data-orchestrator-badge]")!.getAttribute("data-orchestrator-badge")).toBe("unresponsive");
  expect(refreshed.querySelector("[data-orchestrator-badge]")!.textContent).toBe("не відповідає");
  const button = alarm.querySelector<HTMLButtonElement>('[data-seat-recovery-action="replace"]')!;
  expect(button.textContent).toBe("Замінити оркестратора");
  expect(alarm.querySelector('[data-seat-recovery-action="review"]')).toBeNull();
  flushSync(() => button.click());
  await settle();
  expect(refreshed.querySelector("[data-orchestrator-rotate-cancel]")).not.toBeNull();
  expect(rotatePosts).toEqual([]);
  expect(seatPosts).toEqual([]);
});

test("Replace on a folded seat unfolds it, so the rotate draft it opens is drawn rather than folded away", async () => {
  setLocale("uk");
  seatStatus = { seat: activeSeat(), pending: null, exists: true, recoveryAlarm: recoveryAlarm({ kind: "replacement-failed" }) } as SeatFile;
  incumbentStatus = incumbent();
  const { host, folds } = mountFoldedSeat([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  /* Folded, the alarm and its button are the seat's one drawn body. */
  expect(host.querySelector('[data-seat-head="strip"]')).not.toBeNull();
  const button = host.querySelector<HTMLButtonElement>('[data-seat-recovery-action="replace"]')!;
  flushSync(() => button.click());
  await settle();
  flushSync(() => undefined);
  expect(folds()).toEqual([false]);
  expect(host.querySelector('[data-seat-head="full"]')).not.toBeNull();
  expect(host.querySelector("[data-orchestrator-rotate-cancel]")).not.toBeNull();
  expect(host.querySelector("[data-orchestrator-confirm]")).not.toBeNull();
  expect(rotatePosts).toEqual([]);
  expect(seatPosts).toEqual([]);
});

test("a Replace pressed on a project board for Legatus's seat opens this seat's draft once, and only for the conversation it named", async () => {
  const { requestSeatReplace, resetSeatReplaceRequestForTests } = await import("./seatReplaceRequest");
  resetSeatReplaceRequestForTests();
  seatStatus = { seat: activeSeat(), pending: null, exists: true, recoveryAlarm: recoveryAlarm() } as SeatFile;
  incumbentStatus = incumbent();
  /* A request for a seat that has since been replaced opens nothing. */
  requestSeatReplace("atlas", "conversation_predecessor");
  const stale = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  expect(stale.querySelector("[data-orchestrator-rotate-cancel]")).toBeNull();
  /* Another project's request is left standing for its own seat. */
  requestSeatReplace("legatus:install", "conversation_legatus");
  await settle();
  flushSync(() => undefined);
  expect(stale.querySelector("[data-orchestrator-rotate-cancel]")).toBeNull();
  requestSeatReplace("atlas", "conversation_orch");
  await settle();
  flushSync(() => undefined);
  expect(stale.querySelector("[data-orchestrator-rotate-cancel]")).not.toBeNull();
  expect(rotatePosts).toEqual([]);
  resetSeatReplaceRequestForTests();
});

test("a seat that responds draws no panel over its conversation for messages without a delivery confirmation", async () => {
  setLocale("uk");
  incumbentStatus = incumbent();
  for (const recovered of [true, false]) {
    seatStatus = { seat: activeSeat(), pending: null, exists: true, recoveryAlarm: recoveryAlarm({
      kind: "unconfirmed-messages", recovered, unconfirmed: 5, waiting: null, lastUnresponsiveAt: recovered ? new Date(Date.now() - 12 * 60_000).toISOString() : null,
    }) } as SeatFile;
    const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
    await settle();
    flushSync(() => undefined);
    expect(panelState(host)).toBe("live");
    expect(host.querySelector("[data-seat-recovery-alarm]")).toBeNull();
    expect(host.querySelector("[data-orchestrator-badge]")!.getAttribute("data-orchestrator-badge")).not.toBe("unresponsive");
  }
  expect(rotatePosts).toEqual([]);
  expect(seatPosts).toEqual([]);
});

test("an alarm for another conversation, or none, draws nothing", async () => {
  seatStatus = { seat: activeSeat(), pending: null, exists: true, recoveryAlarm: recoveryAlarm({ conversationId: "conversation_predecessor" }) } as SeatFile;
  incumbentStatus = incumbent();
  const host = mount([{ ...orchestratorFile, proc: "running", pid: 4_242 } as FileEntry]);
  await settle();
  flushSync(() => undefined);
  expect(host.querySelector("[data-seat-recovery-alarm]")).toBeNull();
});

/* Persistent mode is one launch's choice: hours of work must not follow from a rotation that is over. */
const ASTRA = { engine: "codex", model: "gpt-6.3-astra", accountId: "codex-primary" };
function chooseMode(flow: "Draft" | "Rotate", before: string): void {
  for (const [name, value] of Object.entries({ ...ASTRA, effort: "persistent", effortBeforePersistent: before })) dom.sessionStorage.setItem(`llvOrchestrator${flow}:atlas:${name}`, value);
}
const landed = (conversationId: string, clientRequestId: unknown) => ({
  seat: activeSeat({ conversationId, intent: { clientRequestId: String(clientRequestId), mode: "spawn", launchId: "launch-b", error: null } }), pending: null, exists: true,
});

test("persistent mode rides the retry of its own rotation and ends when that rotation lands", async () => {
  chooseMode("Rotate", "xhigh");
  rotateResponses = [{ status: 0, body: null, throws: true }, { status: 202, body: { ok: true, conversationId: "conversation_successor", launchId: "launch-b", seat: activeSeat({ conversationId: "conversation_successor" }) } }];
  const host = await mountLive(incumbent({ ...ASTRA, effort: "high" }));
  flushSync(() => rotateButton(host).click());
  await settle();
  flushSync(() => confirmButton(host).click());
  await settle();
  /* The fate of the first post is unknown, so the same intent is asked for again, mode included. */
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(rotatePosts.map((post) => post.effort)).toEqual(["persistent", "persistent"]);
  expect(rotatePosts[1]!.clientRequestId).toBe(rotatePosts[0]!.clientRequestId);

  seatStatus = landed("conversation_successor", rotatePosts[0]!.clientRequestId);
  incumbentStatus = incumbent({ ...ASTRA, effort: "high", conversationId: "conversation_successor" });
  const successor = remount([{ ...orchestratorFile, conversationId: "conversation_successor", proc: "running", pid: 4_243 } as FileEntry]);
  await settle();
  flushSync(() => rotateButton(successor).click());
  await settle();
  flushSync(() => confirmButton(successor).click());
  await settle();
  expect(rotatePosts).toHaveLength(3);
  expect(rotatePosts[2]!.effort).toBe("xhigh");
});

test("a create draft that stays mounted lets go of persistent mode once its seat lands", async () => {
  chooseMode("Draft", "");
  const host = mount();
  await settle();
  let release: () => void = () => undefined;
  seatReadGate = new Promise<void>((resolve) => { release = resolve; });
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts[0]!.effort).toBe("persistent");
  seatStatus = landed("conversation_orch", seatPosts[0]!.clientRequestId);
  seatReadGate = null;
  release();
  await settle();

  seatStatus = { seat: null, pending: null, exists: false };
  await new Promise((resolve) => setTimeout(resolve, SEAT_POLL_MS + 5));
  await settle();
  flushSync(() => undefined);
  expect(panelState(host)).toBe("draft");
  flushSync(() => confirmButton(host).click());
  await settle();
  expect(seatPosts).toHaveLength(2);
  expect(seatPosts[1]!.effort).not.toBe("persistent");
}, SEAT_POLL_MS + 4_000);
