/**
 * The phone composer's Send and Stop, against the REAL ConversationComposer:
 *
 *   working                  → Stop beside Send, whatever is typed
 *   runtime offline          → Send says Queue, and there is no Stop
 *   host gone (any turn)     → the ordinary Send: the message brings it back
 *
 * Stop is read off `chatState`, the same projection the conversation bar's
 * meta line renders, so the two can never disagree about what the conversation
 * is doing (§2 rule 10 — the 2026-08 audit's finding 3).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { installActEnv } from "@/test-helpers/actEnv";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { emptyStore, applyEvent } from "@/components/runtime/runtimeModel";
import type { ConnectionState } from "@/components/runtime/runtimeModel";
import { setRuntimeBusForTests, type RuntimeBus, type RuntimeBusState } from "@/hooks/runtimeBus";
import { setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import { chatStateBits } from "@/components/mobile/mobileChatState";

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
  FileReader: dom.FileReader,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
});
let mobile = true;
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: mobile,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

import { ConversationComposer } from "./ConversationComposer";

/* A bus whose connection the test drives. One frozen state object per
   connection: `useSyncExternalStore` compares snapshots by identity, and a
   fresh object per read re-renders forever. */
const listeners = new Set<() => void>();
const STATES: Record<string, RuntimeBusState> = {};
const stateFor = (value: ConnectionState): RuntimeBusState => (STATES[value] ??= {
  enabled: true,
  structuredHostsEnabled: true,
  connection: value,
  resyncedAt: null,
  lastEventAt: null,
  store: emptyStore(),
});
let connection: ConnectionState = "live";
const testBus: RuntimeBus = {
  getState: () => stateFor(connection),
  subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  subscribeFilesRevision: () => () => {},
  start: () => {},
  stop: () => {},
  refresh: async () => true,
};

const realFetch = globalThis.fetch;
const calls: { url: string; body: unknown }[] = [];

beforeEach(() => {
  setLocale("en");
  connection = "live";
  calls.length = 0;
  for (const key of Object.keys(STATES)) delete STATES[key];
  setRuntimeBusForTests(testBus);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
  }) as typeof fetch;
});

afterEach(() => {
  setRuntimeBusForTests(null);
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

/** A legacy-hosted conversation card; `patch` puts it in one lifecycle state. */
function conversation(patch: Partial<FileEntry> = {}): FileEntry {
  const now = Math.floor(Date.now() / 1000);
  return {
    path: "/slot-1439.jsonl",
    root: "codex-sessions",
    name: "slot-1439.jsonl",
    project: "viewer",
    title: "Rebuild the board status projection",
    engine: "codex",
    kind: "session",
    fmt: "codex",
    parent: null,
    mtime: now,
    size: 1,
    activity: "live",
    proc: "running",
    pid: 4242,
    model: "gpt-5.6-sol",
    effort: "high",
    fast: false,
    pendingQuestion: null,
    waitingInput: null,
    lastTurn: { startedAt: Date.now() - 90_000, endedAt: null },
    ...patch,
  } as FileEntry;
}

async function render(file: FileEntry): Promise<{ host: HTMLElement; root: Root }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<ConversationComposer file={file} />);
    await new Promise((r) => setTimeout(r, 0));
  });
  return { host, root };
}

const slot = (host: HTMLElement): HTMLButtonElement | null => host.querySelector("[data-mobile2-send]");
const slotKind = (host: HTMLElement): string | null => slot(host)?.getAttribute("data-mobile2-send") ?? null;
const stop = (host: HTMLElement): HTMLButtonElement | null => host.querySelector("[data-composer-interrupt]");

function type(host: HTMLElement, value: string): void {
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, { onChange: (e: unknown) => void }>)[propsKey]!;
  flushSync(() => props.onChange({ target: { value } }));
}

test("a running turn shows Stop beside Send, and typing takes neither away", async () => {
  const { host, root } = await render(conversation());
  expect(slotKind(host)).toBe("send");
  expect(stop(host)!.getAttribute("aria-label")).toBe(translate("en", "composer.interruptAria"));
  type(host, "also add the held precedence test");
  expect(slotKind(host)).toBe("send");
  expect(stop(host)).not.toBeNull();
  flushSync(() => root.unmount());
});

test("Stop interrupts the conversation the composer is pointed at", async () => {
  const { host, root } = await render(conversation());
  await act(async () => {
    stop(host)!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const interrupt = calls.find((call) => call.url === "/api/conversation-host" && (call.body as { action?: string } | null)?.action === "interrupt");
  expect(interrupt).toBeTruthy();
  expect((interrupt!.body as { path: string }).path).toBe("/slot-1439.jsonl");
  flushSync(() => root.unmount());
});

test("an idle conversation has Send and no Stop", async () => {
  const { host, root } = await render(conversation({ proc: null, pid: null, activity: "idle", lastTurn: { startedAt: Date.now() - 900_000, endedAt: Date.now() - 800_000 } }));
  expect(slotKind(host)).toBe("send");
  expect(stop(host)).toBeNull();
  flushSync(() => root.unmount());
});

/* A structured host can settle while the scanner still holds the transcript's
   turn open, and the reverse. The phone's bar renders `chatStateBits` from the
   scanner, so Stop follows the same projection in both directions and the
   two never show different states. */
function structuredStore(turn: "running" | "idle") {
  const event = applyEvent(emptyStore(), {
    schemaVersion: 1, seq: 1, eventId: `host-${turn}`, revision: 1,
    scope: { type: "session", id: "conversation_slot" }, kind: "session-status",
    payload: { conversationId: "conversation_slot", sessionKey: { engine: "codex", sessionId: "slot-thread" },
      hostKind: "codex-app-server", host: "hosted", turn, activeTurnId: turn === "running" ? "slot-turn" : null,
      artifactPath: "/slot-1439.jsonl", provenance: "structured", capabilities: { steer: true, structuredAttention: true } },
  });
  if (event.outcome !== "applied") throw new Error(`${turn} fixture event was refused`);
  return event.store;
}

interface Agreement {
  locale: "en" | "uk";
  turn: "running" | "idle";
  scanner: "open" | "closed";
  endedAt: number | null;
  stop: boolean;
  phrase: RegExp;
}

const agreement: Agreement[] = [
  { locale: "en", turn: "idle", scanner: "open", endedAt: null, stop: true, phrase: /^working \d/ },
  { locale: "uk", turn: "idle", scanner: "open", endedAt: null, stop: true, phrase: /^працює \d/ },
  { locale: "en", turn: "running", scanner: "closed", endedAt: Date.now() - 30_000, stop: false, phrase: /^done/ },
  { locale: "uk", turn: "running", scanner: "closed", endedAt: Date.now() - 30_000, stop: false, phrase: /^готово/ },
];

test.each(agreement)("Stop and the bar agree when the structured turn is $turn and the scanner turn is $scanner ($locale)", async ({ locale, turn, endedAt, stop: expected, phrase }) => {
  setLocale(locale);
  const file = conversation({ conversationId: "conversation_slot", lastTurn: { startedAt: Date.now() - 90_000, endedAt } });
  stateFor("live").store = structuredStore(turn);
  const tr = ((key: string, vars?: Record<string, string | number>) => translate(locale, key as never, vars)) as never;
  const bar = chatStateBits(tr, file);
  const { host, root } = await render(file);
  try {
    expect(bar.phrase).toMatch(phrase);
    expect(stop(host) !== null).toBe(expected);
    expect(bar.key === "working").toBe(expected);
  } finally {
    flushSync(() => root.unmount());
  }
});

test("offline, Send is Queue and says the text is delivered on reconnect", async () => {
  connection = "offline";
  const { host, root } = await render(conversation());
  expect(slotKind(host)).toBe("queue");
  expect(slot(host)!.textContent).toContain("Queue");
  /* Queue is still a submit — the outbox is what holds the message. */
  expect(slot(host)!.getAttribute("type")).toBe("submit");
  const field = host.querySelector("textarea") as HTMLTextAreaElement;
  expect(field.getAttribute("placeholder")).toContain("delivered on reconnect");
  flushSync(() => root.unmount());
});

/* A host that has gone — lost over an open turn or stopped after its turn
   settled — offers no restart on the phone (operator, 2026-12-01): the bar
   says «stopped» or «done», and the slot and the placeholder are the ones an
   idle conversation shows, because the next message brings the agent back. */
const HOST_GONE: { name: string; entry: Partial<FileEntry> }[] = [
  { name: "lost mid-turn", entry: { proc: "killed", pid: null, activity: "recent", lastTurn: { startedAt: Date.now() - 60_000, endedAt: null } } as Partial<FileEntry> },
  { name: "stopped after its turn settled", entry: { proc: "killed", pid: null, activity: "idle", lastTurn: { startedAt: Date.now() - 600_000, endedAt: Date.now() - 120_000 } } as Partial<FileEntry> },
];

test.each(HOST_GONE)("a host $name keeps the ordinary send and placeholder, and the slot never resumes by itself", async ({ entry }) => {
  const idle = await render(conversation({ proc: null, pid: null, activity: "idle", lastTurn: { startedAt: Date.now() - 900_000, endedAt: Date.now() - 800_000 } }));
  const idlePlaceholder = (idle.host.querySelector("textarea") as HTMLTextAreaElement).getAttribute("placeholder");
  flushSync(() => idle.root.unmount());

  const { host, root } = await render(conversation(entry));
  try {
    expect(slotKind(host)).toBe("send");
    expect(slot(host)!.getAttribute("type")).toBe("submit");
    const field = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(field.getAttribute("placeholder")).toBe(idlePlaceholder);
    expect(host.textContent ?? "").not.toMatch(/respawn|stopped/i);
    expect(slot(host)!.getAttribute("aria-label") ?? "").not.toMatch(/respawn/i);
    await act(async () => {
      slot(host)!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls.some((call) => call.url === "/api/conversation-host" && (call.body as { action?: string } | null)?.action === "resume")).toBe(false);
    /* Typing keeps it a send. */
    type(host, "carry on with the review");
    expect(slotKind(host)).toBe("send");
  } finally {
    flushSync(() => root.unmount());
  }
});

test("offline over a host that has gone: the slot is the queue", async () => {
  connection = "offline";
  const { host, root } = await render(conversation(HOST_GONE[0]!.entry));
  expect(slotKind(host)).toBe("queue");
  flushSync(() => root.unmount());
});

test("the desktop composer has no slot and no phone hooks at all", async () => {
  mobile = false;
  try {
    const { host, root } = await render(conversation());
    expect(slot(host)).toBeNull();
    expect(host.querySelector("[data-mobile2-composer]")).toBeNull();
    expect(host.querySelector("[data-mobile2-tools]")).toBeNull();
    /* And the desktop keeps its own send button, and its options row. */
    expect(host.querySelector('form button[type="submit"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="composer-options-row"]')).toBeTruthy();
    flushSync(() => root.unmount());
  } finally {
    mobile = true;
  }
});
