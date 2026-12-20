import { afterEach, beforeEach, expect, test } from "bun:test";

import { installComposerStorageForTests } from "@/test-helpers/composerStorage";
import { Window } from "happy-dom";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";
import type { FileEntry } from "@/lib/types";
import { composerSubmissionPayloads } from "@/lib/composerSubmissionPayloads";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import { conversationComposerRuntimeDependencies, setConversationComposerRuntimeDependenciesForTests } from "./conversationComposerRuntime";
import { resetRetainedQueueAdmissionsForTests } from "./retainedQueueAdmissions";

const dom = new Window();
const globals = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  Element: dom.Element,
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
  fetch: async () => Response.json({}, { status: 404 }),
};
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: query.includes("max-width"),
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

/* A controllable durable-receipt stream stands in for the runtime bus: the
   test pushes the late `delivered` receipt the way production does — through
   the receipts hook — instead of smuggling it into a send response. The
   lifecycle-owned composer seam is cleared after every case. */
const receiptListeners = new Set<() => void>();
let busReceipts: RuntimeReceipt[] = [];
function publishReceipts(next: RuntimeReceipt[]): void {
  busReceipts = next;
  for (const listener of receiptListeners) listener();
}
import { appendComposerDraft, ConversationComposer, writePendingDeliveries } from "./ConversationComposer";
import { enqueueOutbox, readOutbox, retryOutbox, resetOutboxForTests, updateOutbox } from "./conversation/outbox";
import { MOBILE_STAGED_STRIP_PX, mobileComposerCeiling } from "@/lib/composerScroll";
import { getLocale, setLocale, translate } from "@/lib/i18n";

/* Attachment submissions are kept in IndexedDB before they reach the wire. */
let composerStorage: ReturnType<typeof installComposerStorageForTests>;
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
let previousLocale: ReturnType<typeof getLocale>;

beforeEach(() => {
  // Other DOM files install their own globals, including a queued FileReader.
  previousLocale = getLocale();
  for (const key of Object.keys(globals)) previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, globals);
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  setLocale("en");
  resetOutboxForTests();
  resetRetainedQueueAdmissionsForTests();
  composerStorage = installComposerStorageForTests();
  setRuntimeUiEnabledForTests(false);
  setConversationComposerRuntimeDependenciesForTests({
    useRuntimeReceiptsForArtifact: () => useSyncExternalStore(
      (listener) => {
        receiptListeners.add(listener);
        return () => receiptListeners.delete(listener);
      },
      () => busReceipts,
      () => busReceipts,
    ),
  });
});

afterEach(async () => {
  try {
    await dom.happyDOM.abort();
  } finally {
    composerStorage.uninstall();
    resetOutboxForTests();
    resetRetainedQueueAdmissionsForTests();
    setConversationComposerRuntimeDependenciesForTests(null);
    setRuntimeUiEnabledForTests(null);
    setLocale(previousLocale);
    for (const [key, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("queue-first: a lost image send keeps its own immutable snapshot while retry is blocked until the late delivery settles it", async () => {
  const sentKeys: string[] = [];
  const sentImageCounts: number[] = [];
  globalThis.fetch = (async (input, init) => {
    if (String(input) !== "/api/conversation-host") throw new Error(`unexpected request: ${String(input)}`);
    const body = JSON.parse(String(init?.body)) as { clientMessageId: string; text: string; images?: unknown[] };
    sentKeys.push(body.clientMessageId);
    sentImageCounts.push(body.images?.length ?? 0);
    if (sentKeys.length === 1) {
      /* The server accepted and delivers, yet the response is lost. */
      return { ok: false, status: 503, json: async () => ({ ok: false, error: "runtime host request timed out" }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, outcome: "delivered-to-live" }) } as Response;
  }) as typeof fetch;

  const file = {
    path: "/codex-pending-images.jsonl",
    root: "codex-sessions",
    name: "codex-pending-images.jsonl",
    project: "viewer",
    title: "Codex pending images",
    engine: "codex",
    kind: "session",
    fmt: "codex",
    parent: null,
    mtime: 1,
    size: 1,
    activity: "idle",
    proc: "running",
    pid: null,
    conversationId: "conv-pending-images",
    pendingQuestion: null,
    waitingInput: null,
  } as FileEntry;
  sessionStorage.setItem("llvDraft:conv-pending-images", "annotate the screenshot");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<ConversationComposer file={file} />));
  const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
  const form = textarea.closest("form")!;
  expect(form.getAttribute("data-testid")).toBe("bounded-mobile-composer");
  expect(form.className).toContain("max-h-[min(38dvh,20rem)]");
  expect(form.className).toContain("overflow-y-auto");
  expect(form.className).toContain("overflow-x-clip");
  expect(form.className).toContain("overscroll-y-contain");
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const textareaProps = (textarea as unknown as Record<string, { onPaste(event: unknown): void }>)[propsKey]!;
  const previews = () => [...host.querySelectorAll("img")].map((image) => image.getAttribute("src"));
  const pasteImage = (tag: string) => {
    const bytes = new TextEncoder().encode(`png-${tag}`);
    textareaProps.onPaste({
      clipboardData: { items: [{ type: "image/png", getAsFile: () => new dom.File([bytes], `${tag}.png`, { type: "image/png" }) }] },
      preventDefault() {},
    });
  };
  const untilPreviews = async (count: number) => {
    for (let attempt = 0; attempt < 50 && previews().length !== count; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(previews()).toHaveLength(count);
  };
  /* A submission with attachments reaches the wire once its complete copy is
     durably retained, which takes more than one macrotask. */
  const untilSent = async (count: number) => {
    for (let attempt = 0; attempt < 200 && sentKeys.length < count; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const untilPayloadSettled = async (key: string) => {
    let remaining = 200;
    let retained = await composerSubmissionPayloads.restore({ conversationId: "conv-pending-images", key });
    while (retained && remaining-- > 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      retained = await composerSubmissionPayloads.restore({ conversationId: "conv-pending-images", key });
    }
    expect(retained).toBeNull();
  };
  const lateReceipt = (revision: number): RuntimeReceipt => ({
    operationId: "op-late-delivery",
    idempotencyKey: sentKeys[0]!,
    conversationId: "conv-pending-images",
    kind: "send",
    status: "delivered",
    text: "annotate the screenshot",
    at: "2026-07-17T00:00:01.000Z",
    revision,
  });

  try {
    pasteImage("sent-with-first-attempt");
    await untilPreviews(1);
    const sentPreview = previews()[0];
    /* Queue-first (round-1 P1#1/#4): submitting snapshots this generation's one
       image into the durable outbox entry and clears the composer + tray
       immediately. The lost first attempt (503) marks arrival unknown while
       preserving its immutable image snapshot. */
    flushSync(() => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
    await untilSent(1);
    expect(sentImageCounts).toEqual([1]);
    expect(textarea.value).toBe("");
    await untilPreviews(0);
    const failed = readOutbox("conv-pending-images").find((entry) => entry.text === "annotate the screenshot")!;
    expect(failed.state).toBe("delivering");
    expect(failed.deliveryUncertain).toBe(true);
    expect(failed.images).toBe(1);

    /* An image attached AFTER the submit belongs to the NEXT message — it never
       joins the failed entry's immutable snapshot. */
    pasteImage("attached-after-loss");
    await untilPreviews(1);
    const laterPreview = previews()[0];
    expect(laterPreview).not.toBe(sentPreview);

    /* Unknown arrival forbids ordinary replay, preserving the original snapshot. */
    flushSync(() => retryOutbox("conv-pending-images", failed.id));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sentKeys).toHaveLength(1);
    expect(sentImageCounts).toEqual([1]);
    expect(readOutbox("conv-pending-images").find(entry => entry.id === failed.id)).toEqual(failed);
    /* The later image B still sits in the tray for the next message. */
    expect(previews()).toEqual([laterPreview]);

    /* The late delivered receipt for the FIRST attempt arrives on the durable
       receipt stream: it settles exactly that bubble to delivered and rotates
       the consumed key, without touching image B or the composer. */
    flushSync(() => publishReceipts([lateReceipt(2)]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readOutbox("conv-pending-images").find((entry) => entry.id === failed.id)!.state).toBe("delivered");
    expect(previews()).toEqual([laterPreview]);

    /* The next message sends image B under a fresh key — proof the snapshots
       never crossed generations. */
    flushSync(() => appendComposerDraft("conv-pending-images", "next ask"));
    flushSync(() => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
    await untilSent(2);
    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[1]).not.toBe(sentKeys[0]);
    expect(sentImageCounts[1]).toBe(1);
    /* Legacy success starts payload settlement without awaiting it. Wait until
       its durable tombstone and payload release finish before afterEach restores
       IndexedDB globals for the next fixture. */
    await untilPayloadSettled(sentKeys[0]!);
    await untilPayloadSettled(sentKeys[1]!);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    publishReceipts([]);
  }
});

/* Incident 2026-12-19: the operator sent words with two pictures to a fresh
   seat. The words arrived alone under the message's own key and the pictures
   stayed on a bubble that was never delivered. The row had been prepared by a
   composer whose memory this mount does not share (a remount, or a second mount
   of the same conversation taking the row from the shared queue); the
   dispatching composer read its own memory, found no pictures, and sent the
   text. The queued row's own counts now decide, and the sealed copy is the
   only thing that goes out. */
function foreignDispatchFile(conversationId: string): FileEntry {
  return {
    path: `/${conversationId}.jsonl`, root: "codex-sessions", name: `${conversationId}.jsonl`, project: "viewer",
    title: "Foreign dispatch", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1,
    activity: "idle", proc: "running", pid: null, conversationId, pendingQuestion: null, waitingInput: null,
  } as FileEntry;
}

async function mountForeignDispatcher(conversationId: string, sent: { key: string; text: string; images: number }[]) {
  globalThis.fetch = (async (input, init) => {
    if (String(input) !== "/api/conversation-host") return Response.json({}, { status: 404 });
    const body = JSON.parse(String(init?.body)) as { clientMessageId: string; text: string; images?: unknown[] };
    sent.push({ key: body.clientMessageId, text: body.text, images: body.images?.length ?? 0 });
    return { ok: true, status: 200, json: async () => ({ ok: true, outcome: "delivered-to-live" }) } as Response;
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<ConversationComposer file={foreignDispatchFile(conversationId)} />));
  // This mount hydrates its saved copies before the other composer prepares the row.
  for (let attempt = 0; attempt < 20; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  return { host, root };
}

const twoPictures = [
  { id: "picture-a", base64: Buffer.from("png-picture-a").toString("base64"), mime: "image/png", preview: "" },
  { id: "picture-b", base64: Buffer.from("png-picture-b").toString("base64"), mime: "image/png", preview: "" },
];

test("a queued message with two pictures prepared by another composer goes out with both pictures, never as words alone", async () => {
  const conversationId = "conv-foreign-dispatch";
  const key = "op_foreign-dispatch-two-pictures";
  const text = "here are the two screenshots";
  const sent: { key: string; text: string; images: number }[] = [];
  const { host, root } = await mountForeignDispatcher(conversationId, sent);
  try {
    /* What the preparing composer leaves behind: the sealed copy in the shared
       store, its one wire claim, and a queued row that records two pictures. */
    const ref = await composerSubmissionPayloads.retain({ conversationId, key }, { text, images: twoPictures, files: [], policy: "interrupt-active" });
    await composerSubmissionPayloads.seal(ref, { route: "legacy", body: {
      text, images: twoPictures.map(({ base64, mime }) => ({ base64, mime })), idempotencyKey: key, clientMessageId: key,
      path: `/${conversationId}.jsonl`, origin: { kind: "operator" },
    } });
    expect(await composerSubmissionPayloads.beginAttempt(ref)).toBe(true);
    flushSync(() => enqueueOutbox(conversationId, { id: key, text, images: twoPictures.length, at: Date.now() }));
    for (let attempt = 0; attempt < 200 && sent.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(sent).toEqual([{ key, text, images: 2 }]);
    for (let attempt = 0; attempt < 200 && readOutbox(conversationId).find((entry) => entry.id === key)?.state !== "delivered"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(readOutbox(conversationId).find((entry) => entry.id === key)?.state).toBe("delivered");
    for (let attempt = 0; attempt < 200 && await composerSubmissionPayloads.restore({ conversationId, key }); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("a queued message whose pictures have no saved copy is refused here and says so, instead of sending its words alone", async () => {
  const conversationId = "conv-foreign-missing";
  const key = "op_foreign-dispatch-missing-copy";
  const sent: { key: string; text: string; images: number }[] = [];
  const { host, root } = await mountForeignDispatcher(conversationId, sent);
  try {
    flushSync(() => enqueueOutbox(conversationId, { id: key, text: "words with two pictures", images: 2, at: Date.now() }));
    for (let attempt = 0; attempt < 200 && readOutbox(conversationId).find((entry) => entry.id === key)?.state !== "failed"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const row = readOutbox(conversationId).find((entry) => entry.id === key)!;
    expect(sent).toEqual([]);
    expect(row.state).toBe("failed");
    expect(row.error).toBe(translate("en", "composer.payloadCorrupt"));
    // The row still says what the message carried, so nothing pretends it was text.
    expect(row.images).toBe(2);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("staged pictures on the phone grow the composer box by their row and leave the draft its height, until removed", async () => {
  /* The operator's phone, 2026-12-01: three screenshots staged under a
     several-line draft, and the composer showed the draft, the chip, the
     paperclip, the mic and Send — the strip of thumbnails had been squeezed to a
     sliver. Reserving the strip's room from the field then cut a five-line
     draft to two lines above an empty transcript, so the box grows by the row
     instead. happy-dom measures nothing, so the field is given a content
     height taller than any ceiling and the ceiling is read off the height the
     hook writes. */
  const proto = Object.getPrototypeOf(document.createElement("textarea")) as object;
  const original = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 4000 });
  const file = {
    path: "/codex-staged-ceiling.jsonl", root: "codex-sessions", name: "codex-staged-ceiling.jsonl", project: "viewer",
    title: "Codex staged ceiling", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1,
    activity: "idle", proc: "running", pid: null, conversationId: "conv-staged-ceiling", pendingQuestion: null, waitingInput: null,
  } as FileEntry;
  sessionStorage.setItem("llvDraft:conv-staged-ceiling", "line one\nline two\nline three\nline four\nline five");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ConversationComposer file={file} />));
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const height = () => Number.parseInt(textarea.style.height, 10);
    const tiles = () => host.querySelectorAll('[data-testid="attachment-tile"][data-status="ready"]').length;
    const until = async (done: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !done(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    };
    const alone = mobileComposerCeiling(dom.innerHeight, dom.innerHeight);
    expect(height()).toBe(alone);
    const form = host.querySelector("form") as HTMLFormElement;
    expect(form.style.maxHeight).toBe("");

    const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
    const textareaProps = (textarea as unknown as Record<string, { onPaste(event: unknown): void }>)[propsKey]!;
    const picture = (tag: string) => ({ kind: "file", type: "image/png", getAsFile: () => new dom.File([new TextEncoder().encode(tag)], `${tag}.png`, { type: "image/png" }) });
    flushSync(() => textareaProps.onPaste({ clipboardData: { items: [picture("one"), picture("two"), picture("three")] }, preventDefault() {} }));
    await until(() => tiles() === 3 && form.style.maxHeight !== "");
    expect(tiles()).toBe(3);
    /* One row, however many pictures: the strip scrolls sideways, the box
       grows by exactly that row, and the draft keeps its whole height. */
    expect(form.style.maxHeight).toBe(`calc(min(38dvh, 20rem) + ${MOBILE_STAGED_STRIP_PX}px)`);
    expect(height()).toBe(alone);
    expect(host.querySelector('[data-testid="composer-accessories"] > [data-testid="attachment-tray"]')).not.toBeNull();

    /* Removing the last picture hands the row straight back to the transcript. */
    for (let n = 3; n >= 1; n -= 1) {
      const remove = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate("en", "img.removeAria", { n })}"]`)!;
      flushSync(() => remove.click());
    }
    await until(() => tiles() === 0 && form.style.maxHeight === "");
    expect(tiles()).toBe(0);
    expect(form.style.maxHeight).toBe("");
    expect(height()).toBe(alone);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    if (original) Object.defineProperty(proto, "scrollHeight", original);
    else Reflect.deleteProperty(proto, "scrollHeight");
  }
});

test("remount keeps the first possible dispatch fenced and sends both waiting pictures once in order", async () => {
  const conversationId = "conv-mid-turn-images";
  const sent: { key: string; text: string; images: number }[] = [];
  const keys = ["picture-one", "picture-two", "picture-three"];
  const images = twoPictures.slice(0, 1);
  const at = Date.parse("2026-12-20T12:04:00Z");
  for (const [index, key] of keys.entries()) {
    const ref = await composerSubmissionPayloads.retain({ conversationId, key }, {
      text: key, images, files: [], policy: "interrupt-active",
    });
    await composerSubmissionPayloads.seal(ref, { route: "legacy", body: {
      text: key, images, idempotencyKey: key, clientMessageId: key,
      path: `/${conversationId}.jsonl`, origin: { kind: "operator" },
    } });
    expect(await composerSubmissionPayloads.beginAttempt(ref)).toBe(true);
    enqueueOutbox(conversationId, { id: key, text: key, images: 1, at: at + index });
    if (index === 0) {
      expect(composerSubmissionPayloads.consumeAttempt(ref)).toBe(true);
      updateOutbox(conversationId, key, { state: "delivering", dispatchedAt: at });
    }
  }
  writePendingDeliveries(conversationId, keys.map(key => ({
    key, text: key, images, payloadConversationId: conversationId,
  })));
  let refuse!: () => void;
  const proof = new Promise<void>(resolve => { refuse = resolve; });
  setConversationComposerRuntimeDependenciesForTests({
    ...conversationComposerRuntimeDependencies(),
    lookupRuntimeAdmission: async (_, key) => {
      if (key !== keys[0]) return { outcome: "unknown" };
      await proof;
      return { outcome: "not-executed" };
    },
  });
  const { host, root } = await mountForeignDispatcher(conversationId, sent);
  try {
    for (let attempt = 0; attempt < 200 && sent.length < 2; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(readOutbox(conversationId)[0]).toMatchObject({ id: keys[0], deliveryUncertain: true });
    expect(sent).toEqual(keys.slice(1).map(key => ({ key, text: key, images: 1 })));
    for (const key of keys.slice(1)) {
      for (let attempt = 0; attempt < 200 && await composerSubmissionPayloads.restore({ conversationId, key }); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      expect(readOutbox(conversationId).find(row => row.id === key)?.state).toBe("delivered");
    }
    const first = keys[0]!;
    flushSync(() => retryOutbox(conversationId, first));
    expect(readOutbox(conversationId)[0]?.deliveryUncertain).toBe(true);
    refuse();
    for (let attempt = 0; attempt < 200 && readOutbox(conversationId)[0]?.deliveryUncertain; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    const refused = readOutbox(conversationId)[0]!;
    expect(refused.state).toBe("failed");
    expect(refused.dispatchedAt).toBeUndefined();
    expect(sent).toHaveLength(2);
    flushSync(() => retryOutbox(conversationId, first));
    for (let attempt = 0; attempt < 200 && await composerSubmissionPayloads.restore({ conversationId, key: first }); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(sent.map(item => item.key)).toEqual([...keys.slice(1), first]);
    expect(readOutbox(conversationId)[0]?.state).toBe("delivered");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("leaving during picture preparation releases the sealed row to the next composer", async () => {
  const conversationId = "conv-preparing-picture";
  const sent: { key: string; text: string; images: number }[] = [];
  sessionStorage.setItem("llvDraft:" + conversationId, "inspect this");
  sessionStorage.setItem("llvDraftImages:" + conversationId, JSON.stringify(twoPictures.slice(0, 1)));
  const first = await mountForeignDispatcher(conversationId, sent);
  try {
    flushSync(() => first.host.querySelector("form")!.dispatchEvent(
      new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
    expect(readOutbox(conversationId)[0]?.preparing).toBe(true);
  } finally {
    flushSync(() => first.root.unmount());
    first.host.remove();
  }
  const key = readOutbox(conversationId)[0]!.id;
  for (let attempt = 0; attempt < 200 && readOutbox(conversationId)[0]?.preparing; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  expect(readOutbox(conversationId)[0]?.preparing).toBeUndefined();
  const next = await mountForeignDispatcher(conversationId, sent);
  try {
    for (let attempt = 0; attempt < 200 && await composerSubmissionPayloads.restore({ conversationId, key }); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(sent).toEqual([{ key, text: "inspect this", images: 1 }]);
    expect(next.host.querySelector("textarea")!.value).toBe("");
    expect(next.host.querySelectorAll("img")).toHaveLength(0);
  } finally {
    flushSync(() => next.root.unmount());
    next.host.remove();
  }
});
