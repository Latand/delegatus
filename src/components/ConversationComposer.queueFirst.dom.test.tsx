import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useSyncExternalStore } from "react";
import { installActEnv } from "@/test-helpers/actEnv";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import type { FileEntry } from "@/lib/types";
import { setLocale, translate } from "@/lib/i18n";
import { installComposerStorageForTests } from "@/test-helpers/composerStorage";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";

import { composerSubmissionPayloads, composerSubmissionSaving } from "@/lib/composerSubmissionPayloads";
import { appendComposerDraft, ConversationComposer, writePendingDeliveries } from "./ConversationComposer";
import { readOutbox, resetOutboxForTests, retryOutbox } from "./conversation/outbox";
import { setConversationComposerRuntimeDependenciesForTests } from "./conversationComposerRuntime";
import type { RuntimeReceipt } from "./runtime/runtimeModel";

/*
 * P1#1 (round-1 review): every submission method — the Send button click, the
 * Enter key, and the one-tap dictation send — must go through the SAME
 * queue-first path (`queueSubmit`): an immediate optimistic bubble, the composer
 * cleared, the message inspectable/cancellable in the durable outbox. The form's
 * onSubmit previously called `send()` directly, so clicking Send skipped all of
 * that. This asserts click and Enter reach identical queue state, and that the
 * dictation path is wired through the same `submit` callback.
 */

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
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

const realFetch = globalThis.fetch;

beforeEach(() => {
  setRuntimeUiEnabledForTests(false);
});

afterEach(() => {
  setRuntimeUiEnabledForTests(null);
  setLocale("en");
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  resetOutboxForTests();
});

async function renderInto(node: React.ReactElement): Promise<{ host: HTMLElement; root: Root }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
    await new Promise((r) => setTimeout(r, 0));
  });
  return { host, root };
}

const settle = async (fn: () => void) => {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
};

const file = {
  path: "/codex.jsonl",
  root: "codex-sessions",
  name: "codex.jsonl",
  project: "viewer",
  title: "Codex",
  engine: "codex",
  kind: "session",
  fmt: "codex",
  parent: null,
  mtime: 1,
  size: 1,
  activity: "idle",
  proc: "running",
  pid: null,
  conversationId: "conv-queuefirst",
  pendingQuestion: null,
  waitingInput: null,
} as FileEntry;

function stubFetch() {
  globalThis.fetch = (async (input: string) => {
    // Keep the queued entry "delivering" forever so the optimistic bubble stays
    // observable; this test asserts the queue-first admission, not settlement.
    return new Promise(() => {}) as unknown as Response;
  }) as unknown as typeof fetch;
}

/** Drive the composer's draft the way a link-arrow drop does — this reliably
    updates the controlled textarea's React state in the happy-dom harness. */
const typeInto = (value: string) => appendComposerDraft("conv-queuefirst", value);

/** Press Enter through the textarea's React props. React's delegated keydown is
    not delivered by a bare dispatchEvent in happy-dom, so invoke the handler the
    way the user's keypress would reach it. */
function pressEnter(textarea: HTMLTextAreaElement): void {
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, { onKeyDown(event: unknown): void }>)[propsKey]!;
  props.onKeyDown({
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    preventDefault() {},
    stopPropagation() {},
  });
}

/** Submit through one method, then assert the queue-first result: exactly one
    optimistic bubble carrying the text (queued or on the wire) and a cleared
    composer. Each method renders fresh so the assertion is a stable snapshot. */
async function expectQueueFirst(submit: (host: HTMLElement, textarea: HTMLTextAreaElement) => void, text: string) {
  stubFetch();
  const { host, root } = await renderInto(<ConversationComposer file={file} />);
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  await settle(() => typeInto(text));
  expect(textarea.value).toBe(text);
  await settle(() => submit(host, textarea));

  const queue = readOutbox("conv-queuefirst");
  expect(queue.map((entry) => entry.text)).toEqual([text]);
  expect(["queued", "delivering"]).toContain(queue[0]!.state);
  expect(textarea.value).toBe("");
  await act(async () => root.unmount());
}

test("clicking Send is queue-first: the button (form submit) enqueues an optimistic bubble and clears", async () => {
  await expectQueueFirst(
    (host) => host.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event),
    "sent via click",
  );
});

test("pressing Enter is queue-first: identical optimistic bubble and clear as clicking Send", async () => {
  await expectQueueFirst((_host, textarea) => pressEnter(textarea), "sent via enter");
});

/* 2026-11-09: a plain-text send cleared the composer the moment its row was
   queued, and the row's write to session storage could fail silently, leaving
   the message only in this page's memory. One operator message never reached
   the server and left nothing to recover. A message whose row is not stored
   now keeps its words until a durable copy exists. */
function refusingSessionStorage(storage: Storage): Storage {
  return {
    get length() { return storage.length; },
    key: (index: number) => storage.key(index),
    clear: () => storage.clear(),
    getItem: (key: string) => storage.getItem(key),
    removeItem: (key: string) => storage.removeItem(key),
    setItem: () => { throw new Error("QuotaExceededError: the quota has been exceeded"); },
  } as Storage;
}

function recordRequests(requests: string[]) {
  globalThis.fetch = (async (input: string) => {
    /* Only the two routes a message can leave by; background reads are not sends. */
    if (String(input) === "/api/conversation-host" || String(input).startsWith("/api/runtime/send")) requests.push(String(input));
    return new Promise(() => {}) as unknown as Response;
  }) as unknown as typeof fetch;
}

async function turns(count = 8) {
  await act(async () => { for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
}

test("a plain send whose row storage refuses keeps its words, says why, and sends nothing", async () => {
  const requests: string[] = [];
  recordRequests(requests);
  const words = "the words that must not vanish";
  const { host, root } = await renderInto(<ConversationComposer file={file} />);
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  await settle(() => typeInto(words));
  const storage = dom.sessionStorage as unknown as Storage;
  Object.assign(globalThis, { sessionStorage: refusingSessionStorage(storage) });
  try {
    await settle(() => pressEnter(textarea));
    await turns();
  } finally {
    Object.assign(globalThis, { sessionStorage: storage });
  }
  /* This DOM has no IndexedDB either, so no durable copy can be made: the
     message is not sent, and its words stay where the operator wrote them. */
  expect(textarea.value).toBe(words);
  expect(host.textContent).toContain(translate("en", "composer.payloadStorageUnavailable"));
  expect(readOutbox("conv-queuefirst")).toEqual([]);
  expect(requests).toEqual([]);
  /* A reload still finds them. */
  await act(async () => root.unmount());
  resetOutboxForTests();
  const reloaded = await renderInto(<ConversationComposer file={file} />);
  expect((reloaded.host.querySelector("textarea") as HTMLTextAreaElement).value).toBe(words);
  await act(async () => reloaded.root.unmount());
});

test("a plain send whose row storage refuses goes out from its durable copy, which a reload still shows", async () => {
  const durable = installComposerStorageForTests();
  try {
    const requests: string[] = [];
    recordRequests(requests);
    const words = "send this once and keep it findable";
    const { host, root } = await renderInto(<ConversationComposer file={file} />);
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await settle(() => typeInto(words));
    const storage = dom.sessionStorage as unknown as Storage;
    Object.assign(globalThis, { sessionStorage: refusingSessionStorage(storage) });
    try {
      await settle(() => pressEnter(textarea));
      await turns(16);
      /* The words were let go only once the complete copy was retained, and
         the message left once. */
      expect(textarea.value).toBe("");
      expect(requests).toEqual(["/api/conversation-host"]);
    } finally {
      Object.assign(globalThis, { sessionStorage: storage });
    }
    /* The page reloads: its memory row is gone, the retained copy is not. */
    await act(async () => root.unmount());
    resetOutboxForTests();
    const reloaded = await renderInto(<ConversationComposer file={file} />);
    await turns(16);
    expect(reloaded.host.querySelector('[data-testid="composer-payload-recovery"]')?.textContent).toContain(words);
    await act(async () => reloaded.root.unmount());
  } finally {
    durable.uninstall();
  }
});

/* 2026-12-25: a message read as sending in the feed while its words still
   stood in the field. An earlier message with an attachment was unanswered
   after a reload; that sends every next one the long way, whose server reads
   had to answer before the field let go of words its row already held. */
const LONG_WAY = "conversation_long_way";
let longWays = 0;
const longWayDraft = (words: string) => appendComposerDraft(LONG_WAY, words);
const earlierWithAttachment = () => writePendingDeliveries(LONG_WAY, [{ key: "earlier", text: "look at this", images: [], payloadComplete: false }]);

async function sendTheLongWay(words: string, run: (view: { host: HTMLElement; root: Root; textarea: HTMLTextAreaElement; requests: string[]; answerReads: () => void }) => Promise<void>) {
  const durable = installComposerStorageForTests();
  const requests: string[] = [];
  let answerReads!: () => void;
  const reads = new Promise<void>((resolve) => { answerReads = resolve; });
  globalThis.fetch = (async (input: string) => {
    const url = String(input);
    if (url === "/api/conversation-host" || url.startsWith("/api/runtime/send")) { requests.push(url); return new Promise(() => {}) as unknown as Response; }
    await reads;
    return Response.json({ targets: {}, seat: null, operations: [], receipts: [] });
  }) as unknown as typeof fetch;
  earlierWithAttachment();
  /* A project of its own for each case: who holds its seat is asked once in half a minute. */
  const { host, root } = await renderInto(<ConversationComposer file={{ ...file, conversationId: LONG_WAY, project: `long-way-${longWays += 1}` }} />);
  try {
    await settle(() => longWayDraft(words));
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await settle(() => pressEnter(textarea));
    await turns();
    await run({ host, root, textarea, requests, answerReads });
    return requests;
  } finally {
    answerReads();
    await turns();
    await act(async () => root.unmount());
    durable.uninstall();
  }
}

test("words whose row is stored leave the field while the server reads before the send still wait", async () => {
  await sendTheLongWay("one place for these", async ({ textarea, requests, answerReads }) => {
    expect(textarea.value).toBe("");
    expect(readOutbox(LONG_WAY)).toMatchObject([{ text: "one place for these", preparing: true }]);
    expect(requests).toEqual([]);
    answerReads();
    await turns(24);
    expect(requests).toEqual(["/api/conversation-host"]);
    expect(textarea.value).toBe("");
  });
});

test("a reload while those reads wait keeps the words in the message's row", async () => {
  await sendTheLongWay("kept through a reload", async ({ root }) => {
    await act(async () => root.unmount());
    resetOutboxForTests();
    expect(readOutbox(LONG_WAY)).toMatchObject([{ text: "kept through a reload" }]);
    expect(sessionStorage.getItem("llvDraft:" + LONG_WAY)).toBeNull();
  });
});

for (const away of [false, true]) test(`a message that cannot be prepared gives its words back ${away ? "to the conversation it was written in" : "before what was typed since"}`, async () => {
  const seal = composerSubmissionPayloads.seal.bind(composerSubmissionPayloads);
  composerSubmissionPayloads.seal = async () => { throw new Error("the browser refused the write"); };
  try {
    await sendTheLongWay("first words", async ({ host, root, textarea, requests, answerReads }) => {
      expect(textarea.value).toBe("");
      if (away) await act(async () => root.render(<ConversationComposer file={{ ...file, path: "/other.jsonl", conversationId: "conv-other" }} />));
      else await settle(() => longWayDraft("next words"));
      answerReads();
      await turns(24);
      expect(requests).toEqual([]);
      expect(readOutbox(LONG_WAY)).toEqual([]);
      expect(sessionStorage.getItem("llvDraft:" + LONG_WAY)).toBe(away ? "first words" : "first words\n\nnext words");
      if (!away) {
        expect(textarea.value).toBe("first words\n\nnext words");
        expect(host.textContent).toContain(translate("en", "composer.payloadStorageUnavailable"));
      }
      /* The draft has them again, so no unfinished copy is offered beside it. */
      expect(await composerSubmissionPayloads.list(LONG_WAY)).toEqual([]);
    });
  } finally { composerSubmissionPayloads.seal = seal; }
});

/* 2026-12-26: storage that refuses at the wrong moment, a draft replaced while
   its predecessor is still being prepared, and another tab's receipt. */
const DRAFT = (id: string) => "llvDraft:" + id;
const field = (host: HTMLElement) => host.querySelector("textarea") as HTMLTextAreaElement;
/** Session storage that refuses the writes `refuses` names and takes the rest. */
async function whileRefusing(refuses: (key: string, value: string) => boolean, run: () => Promise<void>) {
  const storage = dom.sessionStorage as unknown as Storage;
  Object.assign(globalThis, { sessionStorage: { ...refusingSessionStorage(storage), setItem: (key: string, value: string) => {
    if (refuses(key, value)) throw new DOMException("the quota has been exceeded", "QuotaExceededError");
    storage.setItem(key, value);
  } } });
  try { await run(); } finally { Object.assign(globalThis, { sessionStorage: storage }); }
}
/** An edit in the field that began at `from`, or one that does not say where. */
const edit = (textarea: HTMLTextAreaElement, value: string, from?: number) => settle(() => {
  if (from !== undefined) { textarea.setSelectionRange(from, from); textarea.dispatchEvent(new dom.Event("beforeinput", { bubbles: true }) as unknown as Event); }
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  textarea.value = value;
  (textarea as unknown as Record<string, { onChange(event: unknown): void }>)[propsKey]!.onChange({ target: textarea });
});
const words = async (id: string) => [sessionStorage.getItem(DRAFT(id)), ...readOutbox(id).map((entry) => entry.text), ...(await composerSubmissionPayloads.list(id)).map(() => "copy")];

for (const away of [false, true]) test(`words neither the message nor the draft can hold stay in the message's row${away ? " when its composer is gone" : ""}, and a reload sends them once`, async () => {
  const seal = composerSubmissionPayloads.seal.bind(composerSubmissionPayloads);
  composerSubmissionPayloads.seal = async () => { throw new Error("the browser refused the write"); };
  try {
    await sendTheLongWay("first words", async ({ host, root, textarea, requests, answerReads }) => {
      await settle(() => longWayDraft("next words"));
      if (away) await act(async () => root.render(<ConversationComposer file={{ ...file, path: "/other.jsonl", conversationId: "conv-other" }} />));
      await whileRefusing((key, value) => key === DRAFT(LONG_WAY) && value.length > 12, async () => { answerReads(); await turns(24); });
      expect(requests).toEqual([]);
      if (!away) {
        expect(textarea.value).toBe("next words");
        expect(host.textContent).toContain(translate("en", "composer.payloadStorageUnavailable"));
      }
      expect(await words(LONG_WAY)).toEqual(["next words", "first words"]);
      expect(readOutbox(LONG_WAY)[0]).toMatchObject({ state: "failed", error: translate("en", "composer.payloadStorageUnavailable") });
      composerSubmissionPayloads.seal = seal;
      await act(async () => root.unmount());
      resetOutboxForTests();
      const again = await renderInto(<ConversationComposer file={{ ...file, conversationId: LONG_WAY, project: `long-way-${longWays += 1}` }} />);
      await turns(24);
      expect(field(again.host).value).toBe("next words");
      expect(await words(LONG_WAY)).toEqual(["next words", "first words"]);
      expect(requests).toEqual([]);
      await settle(() => retryOutbox(LONG_WAY, readOutbox(LONG_WAY)[0]!.id));
      await turns(24);
      expect(requests).toEqual(["/api/conversation-host"]);
      expect(field(again.host).value).toBe("next words");
      await act(async () => again.root.unmount());
    });
  } finally { composerSubmissionPayloads.seal = seal; }
});

test("a reload while a message of plain words is still being prepared sends it once", async () => {
  const observed = await sendTheLongWay("plain and unfinished", async ({ root, requests, answerReads }) => {
    await act(async () => root.unmount());
    /* The page is gone, and with it the preparation: only what it stored is left. */
    const stored = sessionStorage.getItem("llvOutbox:" + LONG_WAY)!;
    answerReads();
    while (composerSubmissionSaving(LONG_WAY)) await turns(1);
    for (const ref of await composerSubmissionPayloads.list(LONG_WAY)) await composerSubmissionPayloads.settle(ref);
    const key = "cut-short", row = JSON.parse(stored)[0];
    sessionStorage.setItem("llvOutbox:" + LONG_WAY, JSON.stringify([{ ...row, id: key }]));
    resetOutboxForTests();
    await composerSubmissionPayloads.retain({ conversationId: LONG_WAY, key }, { text: "plain and unfinished", images: [], files: [] });
    expect(requests).toEqual([]);
    const again = await renderInto(<ConversationComposer file={{ ...file, conversationId: LONG_WAY, project: `long-way-${longWays += 1}` }} />);
    try {
      /* Dispatch follows recovery of this row. Keep the composer mounted
         through queued effects that could send the same message again. */
      while (readOutbox(LONG_WAY).find(entry => entry.id === key)?.dispatchedAt === undefined) await turns(1);
      await turns(32);
      expect(await composerSubmissionPayloads.list(LONG_WAY)).toEqual([]);
    } finally { await act(async () => again.root.unmount()); }
  });
  expect(observed).toEqual(["/api/conversation-host"]);
});

for (const [name, after, from, left] of [
  ["replaced by one that begins the same", "Good morning", 0, "Good morning"],
  ["replaced in a way the browser does not explain", "Go home first", undefined, "Go home first"],
  ["continued", "Go\n\nand then rest", 2, "and then rest"],
] as const) test(`a draft ${name} while its message is prepared keeps every word that was not sent`, async () => {
  const durable = installComposerStorageForTests(), id = `conversation_edited_${from}`, sent: string[] = [];
  let answer!: () => void;
  const reads = new Promise<void>((resolve) => { answer = resolve; });
  globalThis.fetch = (async (input: string, init?: { body?: string }) => {
    if (String(input) === "/api/conversation-host") { sent.push(JSON.parse(init!.body!).text); return Response.json({ ok: true }); }
    await reads;
    return Response.json({ targets: {}, seat: null, operations: [], receipts: [] });
  }) as unknown as typeof fetch;
  const { host, root } = await renderInto(<ConversationComposer file={{ ...file, conversationId: id, project: id }} />);
  try {
    await settle(() => appendComposerDraft(id, "Go"));
    await whileRefusing((key) => key === "llvOutbox:" + id, async () => {
      await settle(() => pressEnter(field(host)));
      await turns();
      expect(field(host).value).toBe("Go");
      await edit(field(host), after, from);
      answer();
      await turns(32);
      expect(sent).toEqual(["Go"]);
      expect([field(host).value, sessionStorage.getItem(DRAFT(id))]).toEqual([left, left]);
    });
  } finally { await act(async () => root.unmount()); durable.uninstall(); }
});

test("a refused message whose saved copy cannot be ended is offered in one place, also after a reload", async () => {
  const durable = installComposerStorageForTests(), id = "conversation_one_owner";
  const wire: { text: string; idempotencyKey: string }[] = [];
  const discard = composerSubmissionPayloads.discardUnprepared.bind(composerSubmissionPayloads);
  composerSubmissionPayloads.discardUnprepared = async () => { throw new DOMException("the transaction was aborted", "AbortError"); };
  globalThis.fetch = (async (input: string, init?: { body?: string }) => {
    if (String(input) !== "/api/conversation-host") return Response.json({ targets: {}, seat: null, operations: [], receipts: [] });
    wire.push(JSON.parse(init!.body!));
    return wire.length === 1 ? Response.json({ ok: false, delivery: "refused", error: "refused" }, { status: 503 }) : Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const open = () => renderInto(<ConversationComposer file={{ ...file, conversationId: id, project: id }} />);
  try {
    writePendingDeliveries(id, [{ key: "previous", text: "other words", images: [], payloadComplete: false }]);
    let view = await open();
    await settle(() => appendComposerDraft(id, "pay once"));
    await settle(() => pressEnter(field(view.host)));
    await turns(32);
    expect(wire).toHaveLength(1);
    expect([field(view.host).value, sessionStorage.getItem(DRAFT(id))]).toEqual(["", null]);
    expect(view.host.querySelectorAll("[data-payload-retry]")).toHaveLength(1);
    composerSubmissionPayloads.discardUnprepared = discard;
    await act(async () => view.root.unmount());
    resetOutboxForTests();
    view = await open();
    await turns(16);
    expect(field(view.host).value).toBe("");
    await settle(() => pressEnter(field(view.host)));
    await turns(16);
    expect(wire).toHaveLength(1);
    await settle(() => view.host.querySelector<HTMLButtonElement>("[data-payload-retry]")!.click());
    await turns(32);
    expect(wire.map((body) => body.text)).toEqual(["pay once", "pay once"]);
    expect(new Set(wire.map((body) => body.idempotencyKey)).size).toBe(1);
    expect(view.host.querySelector("[data-payload-retry]")).toBeNull();
    await act(async () => view.root.unmount());
  } finally { composerSubmissionPayloads.discardUnprepared = discard; durable.uninstall(); }
});

test("a refused message comes back to the field once its saved copy has ended, even if the clean-up failed", async () => {
  const durable = installComposerStorageForTests(), id = "conversation_returned";
  const discard = composerSubmissionPayloads.discardUnprepared.bind(composerSubmissionPayloads);
  const rows: string[] = [];
  composerSubmissionPayloads.discardUnprepared = async (ref) => {
    /* While the copy still exists its row is the only owner, also for a reload at this moment. */
    rows.push(JSON.parse(sessionStorage.getItem("llvOutbox:" + id)!)[0].state, String(sessionStorage.getItem(DRAFT(id))));
    await discard(ref);
    throw new DOMException("the transaction was aborted", "AbortError");
  };
  globalThis.fetch = (async (input: string) => String(input) === "/api/conversation-host"
    ? Response.json({ ok: false, delivery: "refused", error: "refused" }, { status: 503 })
    : Response.json({ targets: {}, seat: null, operations: [], receipts: [] })) as unknown as typeof fetch;
  writePendingDeliveries(id, [{ key: "previous", text: "other words", images: [], payloadComplete: false }]);
  const { host, root } = await renderInto(<ConversationComposer file={{ ...file, conversationId: id, project: id }} />);
  try {
    await settle(() => appendComposerDraft(id, "come back"));
    await settle(() => pressEnter(field(host)));
    await turns(32);
    expect(rows).toEqual(["failed", "null"]);
    expect(field(host).value).toBe("come back");
    expect(await words(id)).toEqual(["come back"]);
    expect(host.querySelector("[data-payload-retry]")).toBeNull();
  } finally { composerSubmissionPayloads.discardUnprepared = discard; await act(async () => root.unmount()); durable.uninstall(); }
});

for (const status of ["queued", "delivered"] as const) test(`a ${status} receipt for another tab's message leaves this tab's draft whole`, async () => {
  const durable = installComposerStorageForTests(), id = `conversation_two_tabs_${status}`, key = "sent-in-tab-a", mine = "Review the second document";
  const ref = await composerSubmissionPayloads.retain({ conversationId: id, key }, { text: "Review", images: [], files: [] });
  await composerSubmissionPayloads.seal(ref, { route: "runtime", body: { text: "Review", conversationId: id, idempotencyKey: key } });
  await composerSubmissionPayloads.beginAttempt(ref);
  composerSubmissionPayloads.consumeAttempt(ref);
  const listeners = new Set<() => void>();
  let receipts: RuntimeReceipt[] = [];
  setConversationComposerRuntimeDependenciesForTests({ refreshRuntime: async () => false, useRuntimeReceiptsForArtifact: () =>
    useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => receipts, () => receipts) });
  stubFetch();
  const { host, root } = await renderInto(<ConversationComposer file={{ ...file, conversationId: id }} />);
  try {
    await turns();
    await settle(() => appendComposerDraft(id, mine));
    expect(host.querySelector("[data-payload-key]")).not.toBeNull();
    await settle(() => {
      receipts = [{ conversationId: id, idempotencyKey: key, operationId: "op-one", status, kind: "send", text: "Review", revision: 1, at: "2026-12-25T01:00:00.000Z" } as RuntimeReceipt];
      for (const listener of listeners) listener();
    });
    await turns(16);
    expect([field(host).value, sessionStorage.getItem(DRAFT(id))]).toEqual([mine, mine]);
    /* An arrived message has nothing left to say here. */
    if (status === "delivered") {
      expect(await composerSubmissionPayloads.restore(ref)).toBeNull();
      expect(host.querySelector("[data-payload-key]")).toBeNull();
    }
  } finally { await act(async () => root.unmount()); setConversationComposerRuntimeDependenciesForTests(null); durable.uninstall(); }
});
