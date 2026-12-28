import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { emptyStore } from "@/components/runtime/runtimeModel";
import { setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

/*
 * What the phone's action rows are allowed to claim (mobile v2 lane 3,
 * README §2 rule 9, §4.2).
 *
 * The rows that talk to a host — Stop, Compact, Kill — used to close the sheet
 * and fire the request into the void: the receipt said «Killed …» whatever came
 * back, the strip status line they answer on was inside the sheet that had just
 * closed, and `useProcessKill`'s state unmounted with it, so the SIGKILL that a
 * refused SIGTERM unlocks was thrown away every time. Each row now awaits the
 * real answer with the sheet open: only an ACCEPTED request closes it and shows
 * the receipt, and a refusal or a dead transport is reported where the operator
 * is still looking — with the escalation one tap away. Nothing here asks for
 * confirmation, which is the rule the old close-then-fire path was honouring.
 */

const dom = new Window({ url: "http://localhost/" });
installActEnv();
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
(dom as unknown as { matchMedia(q: string): unknown }).matchMedia = (query: string) => ({
  matches: true, media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
});
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  ResizeObserver: TestResizeObserver, IntersectionObserver: undefined,
});

/* The runtime plane is off, so this conversation is a legacy live root: Kill
   posts to `/api/proc` with the SIGTERM→SIGKILL escalation, and Stop/Compact
   post to `/api/conversation-host` — the paths whose refusals the rows have to report. */
const actualRuntimeHooks = await import("@/hooks/useRuntime");
const inert = { enabled: false, connection: "offline" as const, resyncedAt: null, store: emptyStore() };
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ ...inert, lastEventAt: null }),
  useRuntime: () => inert,
  useRuntimeEnabled: () => false,
  useRuntimeSession: () => null,
  useRuntimeSessionByArtifact: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
}));

const { MobileConversationMenu } = await import("./MobileConversationMenu");
const { receipts } = await import("./MobileReceipt");

const TITLE = "Make the phone's action rows report the answer they got";
const file = {
  path: "/repo/atlas/agent.jsonl", root: "claude-projects", name: "agent.jsonl", project: "atlas", title: TITLE,
  engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 10, size: 1, activity: "live",
  proc: "running", pid: 4242, conversationId: "conversation_answers", model: "opus", renamable: true,
  pendingQuestion: null, waitingInput: null,
} as unknown as FileEntry;

interface Call { url: string; body: Record<string, unknown> }
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const realFetch = globalThis.fetch;
let calls: Call[] = [];
/** What the next request of each kind answers; a thrown answer is a dead transport. */
let answer: (url: string) => unknown = () => ({ ok: true });

function installFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const answered = answer(url);
    if (answered instanceof Error) throw answered;
    return json(answered);
  }) as typeof fetch;
}

let roots: Root[] = [];
let closes = 0;

function open(shown: FileEntry = file): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  act(() => {
    root.render(
      <MobileConversationMenu
        file={shown}
        stage={null}
        crowned={false}
        hostTaskCount={0}
        projectName="atlas"
        onRename={() => undefined}
        onOpenHost={() => undefined}
        onClose={() => { closes += 1; }}
      />,
    );
  });
  return host as unknown as HTMLElement;
}

const row = (host: HTMLElement, name: string) =>
  host.querySelector(`[data-mobile2-menu-row="${name}"]`) as unknown as HTMLButtonElement;

/** Opens one of the menu's named rows in place. */
const unfold = (host: HTMLElement, id: string) => act(() => { (host.querySelector(`[data-mobile2-menu-section="${id}"]`) as unknown as HTMLButtonElement).click(); });

const tap = async (host: HTMLElement, name: string) => {
  await act(async () => {
    row(host, name).click();
    await Promise.resolve();
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

beforeEach(() => {
  setLocale("en");
  calls = [];
  closes = 0;
  answer = () => ({ ok: true });
  installFetch();
});
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  receipts.dismiss();
  dom.document.body.replaceChildren();
});
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
});

test("a refused host stop stays visible and a deliberate retry uses the common route", async () => {
  const host = open();
  answer = () => ({ ok: false, error: "kill refused: no such process" });
  /* Kill is behind «Close or stop», which stays open over the refusal. */
  expect(row(host, "kill")).toBeNull();
  unfold(host, "end");
  await tap(host, "kill");

  /* Nothing was killed, so nothing says it was. */
  expect(receipts.getState()).toBeNull();
  expect(closes).toBe(0);
  expect(host.querySelector('[data-mobile2-sheet="menu"]')).not.toBeNull();
  expect((host.querySelector("[data-mobile2-kill-status]") as unknown as HTMLElement | null)?.textContent)
    .toContain("kill refused: no such process");
  /* A host control stays on its identity-bound route. */
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("/api/conversation-host");
  expect(calls[0]!.body.action).toBe("kill");
  expect(row(host, "kill").textContent).not.toContain("SIGKILL");

  /* A deliberate new gesture succeeds and earns the completion receipt. */
  answer = () => ({ ok: true, pid: 4242 });
  await tap(host, "kill");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.body.action).toBe("kill");
  expect(calls[1]!.body.operationId).not.toBe(calls[0]!.body.operationId);
  expect(closes).toBe(1);
  expect(receipts.getState()?.text).toBe(translate("en", "mobile2.chat.killed", { title: TITLE }));
});

test("a Kill whose transport is dead says so rather than reporting a kill", async () => {
  const host = open();
  answer = () => new Error("network down");
  unfold(host, "end");
  await tap(host, "kill");

  expect(receipts.getState()).toBeNull();
  expect(closes).toBe(0);
  expect((host.querySelector("[data-mobile2-kill-status]") as unknown as HTMLElement | null)?.textContent)
    .toBe(translate("en", "task.controlUnknown"));
  expect(row(host, "kill").textContent).not.toContain("SIGKILL");
});

test("a refused Stop answers on the sheet's own status line, which is still on screen to be read", async () => {
  /* This conversation has no field to stop it from, so the menu does it, at rest. */
  const host = open({ ...file, root: "copilot-sessions", engine: "copilot" } as unknown as FileEntry);
  answer = () => ({ ok: false, error: "interrupt refused: no live pane" });
  expect(host.querySelector('[data-mobile2-chat-menu="rest"]')).not.toBeNull();
  await tap(host, "stop");

  expect(closes).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("/api/conversation-host");
  expect(calls[0]!.body.action).toBe("interrupt");
  const status = host.querySelector("[data-mobile2-menu-status]") as unknown as HTMLElement | null;
  expect(status?.getAttribute("data-mobile2-menu-status")).toBe("err");
  expect(status?.textContent).toContain("interrupt refused: no live pane");
  expect(receipts.getState()).toBeNull();
});

test("Stop is not offered a second time where the field has it beside Send", () => {
  for (const activity of ["live", "idle"] as const) {
    const host = open({ ...file, activity } as FileEntry);
    expect(row(host, "stop")).toBeNull();
  }
});

test("an accepted Compact answers on the same line: one tap, no arming step, and a result", async () => {
  const host = open();
  answer = () => ({ ok: true });
  unfold(host, "turn");
  await tap(host, "compact");

  expect(closes).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body.action).toBe("compact");
  const status = host.querySelector("[data-mobile2-menu-status]") as unknown as HTMLElement | null;
  expect(status?.getAttribute("data-mobile2-menu-status")).toBe("ok");
  expect(status?.textContent).toBe(translate("en", "composer.compactSent"));
});

/* The identity row holds a state phrase that never truncates (an account's name
   can be 17 characters long). It wraps to a second line instead of widening the
   sheet, and the sheet's body does not scroll sideways whatever a row holds.
   The browser case in issue1671Evidence.browser.test.tsx reads the widths. */
test("the menu's state phrase wraps instead of truncating, inside a body that cannot scroll sideways", () => {
  const host = open();
  const identity = host.querySelector("[data-mobile2-chat-identity]") as unknown as HTMLElement;
  expect(identity.className.split(/\s+/)).toContain("flex-wrap");
  const phrase = identity.children[1] as unknown as HTMLElement;
  expect(phrase.className).toContain("shrink-0");
  expect(phrase.className).not.toContain("truncate");
  const body = host.querySelector("[data-mobile2-sheet-body]") as unknown as HTMLElement;
  expect(body.className.split(/\s+/)).toContain("overflow-x-hidden");
});
