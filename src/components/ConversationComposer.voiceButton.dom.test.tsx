/**
 * FINAL operator decision, acceptance-pinned: voice has NO authorization
 * ceremony. An ordinary fresh tab — no operator link ever visited, nothing in
 * storage, no cookie — opens a voice-capable hosted conversation, finds Talk
 * in the field's «⋯», and pressing it starts the real voice flow. The field's
 * row holds the same controls for both engines; the call's own End button
 * joins it only while the call runs. These tests render the REAL composer with a
 * hosted codex-app-server session and a spy realtime client, in exactly that
 * clean state.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { installActEnv } from "@/test-helpers/actEnv";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import type { RuntimeSessionView } from "@/hooks/useRuntime";
import type { FileEntry } from "@/lib/types";
import { installConversationComposerRuntimeForTests, resetConversationComposerRuntimeForTests } from "@/test-helpers/conversationComposerRuntime";

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  File: dom.File,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
});
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

const CONVERSATION = "conversation_voice_accept";

/* A live structured codex-app-server host: exactly the session shape that makes
   a conversation voice-capable. */
const structuredView: RuntimeSessionView = {
  session: {
    conversationId: CONVERSATION,
    hostKind: "codex-app-server",
    host: "hosted",
    capabilities: { imageInput: { supported: true }, runtimeSettings: { perTurnEffort: true, perTurnModel: false } },
    recentReceipts: [],
  },
  uiState: {},
  attentions: [],
  receipts: [],
  legacy: false,
  structuredControlsEnabled: true,
} as unknown as RuntimeSessionView;

import { ConversationComposer } from "./ConversationComposer";
const { configureRealtimeClientForTests } = await import("@/hooks/useCodexRealtime");

const realFetch = globalThis.fetch;
let roots: Root[] = [];
let starts = 0;
let stops = 0;

let phase: "idle" | "live" = "idle";
const IDLE = { phase: "idle" as const, lines: [], error: null, startedAt: null, micMuted: false, outputMuted: false, notice: null, agentUnavailable: null };
const LIVE = { ...IDLE, phase: "live" as const };
const spyClient = {
  subscribe: () => () => undefined,
  getSnapshot: () => phase === "idle" ? IDLE : LIVE,
  micStream: () => null,
  toggleMic: () => undefined,
  toggleOutput: () => undefined,
  start: async () => { starts += 1; },
  stop: async () => { stops += 1; },
  updateWorkerProgress: () => undefined,
  reconcileWorkerDeliveries: () => undefined,
  reconcileCanonicalTranscript: () => undefined,
  reportBackingHost: () => undefined,
  onDeliveryAcknowledged: () => () => undefined,
  realtimeSession: () => null,
};

beforeEach(() => {
  phase = "idle";
  starts = stops = 0;
  installConversationComposerRuntimeForTests({
    useRuntimeView: (file) => file.conversationId === CONVERSATION ? structuredView : null,
  });
});

afterEach(() => {
  resetConversationComposerRuntimeForTests();
  for (const root of roots) act(() => root.unmount());
  roots = [];
  configureRealtimeClientForTests(null);
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

const file: FileEntry = {
  path: "/voice-accept.jsonl", root: "codex-sessions", name: "voice-accept.jsonl", project: "viewer",
  title: "Codex", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1,
  size: 1, activity: "idle", proc: "running", pid: null, conversationId: CONVERSATION,
  model: "gpt-5.6-sol", effort: "high", fast: false, pendingQuestion: null, waitingInput: null,
} as FileEntry;

async function renderComposer(shown: FileEntry = file): Promise<HTMLElement> {
  /* A fresh, ordinary tab: nothing was seeded above — no fragment, no
     sessionStorage credential, no cookie, no probe. */
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
  ) as unknown as typeof fetch;
  configureRealtimeClientForTests(() => spyClient);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<ConversationComposer file={shown} />));
  return host as unknown as HTMLElement;
}

const press = (button: HTMLElement) => act(async () => {
  button.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event);
});
async function talkRow(host: HTMLElement): Promise<HTMLButtonElement> {
  await press(host.querySelector<HTMLElement>("[data-composer-more-actions]")!);
  return [...host.ownerDocument.querySelectorAll<HTMLButtonElement>('[data-testid="composer-more-actions-menu"] button')].find((button) => button.textContent?.includes("Talk to this agent"))!;
}

test("an ordinary fresh tab offers Talk in ⋯ on a voice-capable hosted conversation, with no gate", async () => {
  expect(sessionStorage.getItem("llv.operator.capability")).toBeNull();
  const host = await renderComposer();
  expect(host.querySelector("[data-testid=voice-call-button]")).toBeNull();
  expect((await talkRow(host)).disabled).toBe(false);
  /* And no ceremony surfaces anywhere: no gate, no paste field, no unlock. */
  expect(host.querySelector("[data-testid=voice-operator-gate]")).toBeNull();
  expect(host.querySelector("input[type=password]")).toBeNull();
});

test("pressing it starts real voice with no prior authorization step", async () => {
  const host = await renderComposer();
  await press(await talkRow(host));
  expect(starts).toBe(1);
});

test("a running call keeps its End button in the field's row", async () => {
  phase = "live";
  const host = await renderComposer();
  await press(host.querySelector<HTMLElement>("[data-testid=voice-call-button]")!);
  expect(stops).toBe(1);
});

test("a Claude conversation has the same row, and its menu says what Claude cannot do", async () => {
  const claude = { ...structuredView, session: { ...structuredView.session, hostKind: "claude-broker", sessionKey: { engine: "claude", sessionId: "session" } } } as unknown as RuntimeSessionView;
  const controls = (host: HTMLElement) => [...host.querySelectorAll("[data-testid=composer-options-row] button")].map((button) => button.getAttribute("aria-label")?.replace(/^.*model.*$/i, "model"));
  const codex = controls(await renderComposer());
  installConversationComposerRuntimeForTests({ useRuntimeView: () => claude });
  const host = await renderComposer({ ...file, root: "claude-projects", engine: "claude", fmt: "claude", model: "opus" } as FileEntry);
  expect(controls(host)).toEqual(codex);
  const context = host.querySelector<HTMLButtonElement>("[data-composer-context-toggle]")!;
  expect(context.getAttribute("aria-disabled")).toBe("true");
  /* Pressed, it says why instead of changing the mode. */
  await press(context);
  expect(context.getAttribute("aria-pressed")).toBe("false");
  expect(host.textContent).toContain("Not available with Claude");
  const talk = await talkRow(host);
  expect(talk.disabled).toBe(true);
  expect(talk.textContent).toContain("Not available with Claude");
});
