import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { installComposerStorageForTests } from "@/test-helpers/composerStorage";
import { Window } from "happy-dom";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";
import type { FileEntry } from "@/lib/types";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import { setConversationComposerRuntimeDependenciesForTests } from "./conversationComposerRuntime";

const dom = new Window();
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
import { appendComposerDraft, ConversationComposer } from "./ConversationComposer";
import { readOutbox, retryOutbox, resetOutboxForTests } from "./conversation/outbox";
import { accessoryReserve, mobileComposerCeiling, mobileComposerUnitMax } from "@/lib/composerScroll";
import { translate } from "@/lib/i18n";

/* Attachment submissions are kept in IndexedDB before they reach the wire. */
const composerStorage = installComposerStorageForTests();
afterAll(() => composerStorage.uninstall());

beforeEach(() => {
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

afterEach(() => {
  composerStorage.reset();
  setConversationComposerRuntimeDependenciesForTests(null);
  setRuntimeUiEnabledForTests(null);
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
  } finally {
    flushSync(() => root.unmount());
    publishReceipts([]);
    sessionStorage.clear();
    resetOutboxForTests();
  }
});

test("staged pictures take their room off the phone field's grow ceiling, and give it back when removed", async () => {
  /* The operator's phone, 2026-12-01: three screenshots staged under a
     several-line draft, and the composer showed the draft, the chip, the
     paperclip, the mic and Send — the strip of thumbnails had been squeezed to a
     sliver, because the field's ceiling reserved no room for it. happy-dom
     measures nothing, so the field is given a content height taller than any
     ceiling and the ceiling is read off the height the hook writes. */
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

    const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
    const textareaProps = (textarea as unknown as Record<string, { onPaste(event: unknown): void }>)[propsKey]!;
    const picture = (tag: string) => ({ kind: "file", type: "image/png", getAsFile: () => new dom.File([new TextEncoder().encode(tag)], `${tag}.png`, { type: "image/png" }) });
    flushSync(() => textareaProps.onPaste({ clipboardData: { items: [picture("one"), picture("two"), picture("three")] }, preventDefault() {} }));
    await until(() => tiles() === 3 && height() < alone);
    expect(tiles()).toBe(3);
    /* One surface, however many pictures: the strip scrolls sideways. */
    expect(height()).toBe(alone - accessoryReserve(1, mobileComposerUnitMax(dom.innerHeight)));
    expect(host.querySelector('[data-testid="composer-accessories"] > [data-testid="attachment-tray"]')).not.toBeNull();

    /* Removing the last picture hands the room straight back to the draft. */
    for (let n = 3; n >= 1; n -= 1) {
      const remove = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate("en", "img.removeAria", { n })}"]`)!;
      flushSync(() => remove.click());
    }
    await until(() => tiles() === 0 && height() === alone);
    expect(tiles()).toBe(0);
    expect(height()).toBe(alone);
  } finally {
    flushSync(() => root.unmount());
    sessionStorage.clear();
    if (original) Object.defineProperty(proto, "scrollHeight", original);
    else Reflect.deleteProperty(proto, "scrollHeight");
  }
});
