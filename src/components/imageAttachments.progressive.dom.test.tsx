import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { useComposer, type UseComposerReturn } from "@/hooks/useComposer";
import { uploadComposerFile } from "@/lib/client/composerUpload";
import { attachmentMegabytes, MAX_INBOX_FILE_BYTES, STREAM_INBOX_FILE_BYTES } from "@/lib/filePolicy";
import { setLocale, translate } from "@/lib/i18n";
import { failingUploads } from "@/test-helpers/composerUploads";

import { WaitingPictures } from "./composer/WaitingPictures";
import { useImageAttachments, type UseImageAttachmentsReturn } from "./imageAttachments";

const dom = new Window({ url: "http://localhost/" });
const G = globalThis as Record<string, unknown>;

/* A FileReader whose reads settle only when the test releases them, so the
   placeholder→ready/error transitions can be observed one at a time. */
class DeferredReader {
  static queue: DeferredReader[] = [];
  result: string | null = null;
  error: unknown = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private file: { name: string } | null = null;
  readAsDataURL(file: { name: string }) {
    this.file = file;
    DeferredReader.queue.push(this);
  }
  static take(name: string): DeferredReader {
    const index = DeferredReader.queue.findIndex((reader) => reader.file?.name === name);
    if (index < 0) throw new Error(`no pending read for ${name}`);
    return DeferredReader.queue.splice(index, 1)[0]!;
  }
  resolve(dataUrl: string) {
    this.result = dataUrl;
    this.onload?.();
  }
  reject(message: string) {
    this.error = new Error(message);
    this.onerror?.();
  }
}

const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  FileReader: DeferredReader,
  matchMedia: (q: string) => ({ matches: /max-width/.test(String(q)), media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
(dom as unknown as { matchMedia: unknown }).matchMedia = OVERRIDES.matchMedia;

/* Reads resolve on a microtask, so let the promise `.then` and React's flush run. */
const tick = async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); };
const waitFor = async (condition: () => boolean, timeoutMs = 1000): Promise<void> => {
  const previousActEnvironment = G.IS_REACT_ACT_ENVIRONMENT;
  G.IS_REACT_ACT_ENVIRONMENT = true;
  const deadline = Date.now() + timeoutMs;
  try {
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error("timed out waiting for React state to settle");
      await act(tick);
    }
  } finally {
    if (previousActEnvironment === undefined) delete G.IS_REACT_ACT_ENVIRONMENT;
    else G.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
};

const captured: { api: UseImageAttachmentsReturn | null; errors: string[] } = { api: null, errors: [] };
const api = () => captured.api!;

function Harness({ acceptFiles = false }: { acceptFiles?: boolean }) {
  const attachments = useImageAttachments({ acceptFiles, onError: (message) => captured.errors.push(message) });
  /* eslint-disable-next-line react-hooks/immutability -- test harness exposing the hook return for assertions */
  captured.api = attachments;
  return <WaitingPictures phone attachments={attachments.attachments} onRemove={attachments.remove} onRetry={attachments.retry} onClearAll={attachments.clearAll} />;
}

function file(name: string): File {
  return new dom.File([new Uint8Array([1, 2, 3])], name, { type: "image/png" }) as unknown as File;
}

const tiles = () => [...dom.document.querySelectorAll('[data-testid="attachment-tile"]')];
const statusesOf = () => tiles().map((tile) => tile.getAttribute("data-status"));

let roots: Root[] = [];
beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
});
afterAll(async () => {
  await tick();
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});
beforeEach(() => { dom.document.body.replaceChildren(); roots = []; captured.api = null; captured.errors = []; DeferredReader.queue = []; });
afterEach(async () => { for (const r of roots) flushSync(() => r.unmount()); roots = []; await tick(); });

function mount(acceptFiles = false) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Harness acceptFiles={acceptFiles} />));
  roots.push(root);
}

test("a large recording shows progress, retains failure for retry, and submits only a completed reference", async () => {
  const saved = G.XMLHttpRequest;
  const requests: UploadRequest[] = [];
  class UploadRequest {
    upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
    status = 200;
    responseText = "";
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    timeout = 0;
    body: unknown;
    aborted = false;
    open(method: string, url: string) { expect([method, url]).toEqual(["POST", "/api/composer-upload"]); }
    setRequestHeader() {}
    send(body: unknown) { this.body = body; requests.push(this); }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  G.XMLHttpRequest = UploadRequest;
  try {
    mount(true);
    const recording = new dom.File(["synthetic"], "recording.ogg", { type: "audio/ogg" });
    Object.defineProperty(recording, "size", { value: 100 * 1024 * 1024 });
    flushSync(() => api().addFiles([recording as unknown as File]));
    expect(requests[0]!.body).toBe(recording);
    expect(api().hasReading).toBe(true);
    flushSync(() => requests[0]!.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 }));
    expect(dom.document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");
    requests[0]!.onerror?.();
    await waitFor(() => api().hasError);
    expect(statusesOf()).toEqual(["error"]);
    expect(api().files).toEqual([]);
    /* In words, where a phone can read them. */
    expect(dom.document.querySelector('[data-testid="attachment-errors"]')?.textContent)
      .toBe("recording.ogg: Upload failed. Check the connection and retry.");
    flushSync(() => api().retry(api().attachments[0]!.id));
    const upload = { id: "a".repeat(32), bytes: 100 * 1024 * 1024, sha256: "b".repeat(64) };
    requests[1]!.responseText = JSON.stringify({ upload });
    requests[1]!.onload?.();
    await waitFor(() => api().files.length === 1);
    expect(api().files[0]!.base64).toBe("");
    expect(api().files[0]!.upload).toEqual(upload);
    expect(api().hasReading).toBe(false);
    expect(api().hasError).toBe(false);
    expect(DeferredReader.queue).toEqual([]);
    // A restored reference still weighs its original bytes against the batch.
    flushSync(() => api().replace([], api().files));
    expect(api().files[0]!.upload).toEqual(upload);
    flushSync(() => api().addFiles([recording as unknown as File, recording as unknown as File]));
    expect(captured.errors.join("\n")).toContain("200 MB");
    const reading = api().attachments.find(slot => slot.status === "reading")!;
    flushSync(() => api().remove(reading.id));
    expect(requests.at(-1)!.aborted).toBe(true);
    flushSync(() => api().addFiles([recording as unknown as File]));
    requests.at(-1)!.responseText = JSON.stringify({ upload: { ...upload, bytes: upload.bytes - 1 } });
    requests.at(-1)!.onload?.();
    await waitFor(() => api().hasError);
    expect(api().files).toHaveLength(1);
    const failedId = api().attachments.find(slot => slot.status === "error")!.id;
    flushSync(() => api().addFiles([recording as unknown as File]));
    const requestsBeforeRetry = requests.length;
    flushSync(() => api().retry(failedId));
    expect(requests).toHaveLength(requestsBeforeRetry);
    expect(captured.errors.at(-1)).toContain("200 MB");
    flushSync(() => api().clearAll());
  } finally {
    if (saved === undefined) delete G.XMLHttpRequest;
    else G.XMLHttpRequest = saved;
  }
});

/* The server answers an upload in English; the person reads their language. */
test.each(["en", "uk"] as const)("[%s] a refused upload says why in the reader's language", async (locale) => {
  setLocale(locale);
  const uploads = failingUploads();
  const answers: [number, string, string][] = [
    [401, JSON.stringify({ error: "sign in required", code: "member_required" }), translate(locale, "attach.refusedSignIn")],
    [403, JSON.stringify({ error: "workspace access denied", code: "workspace_forbidden" }), translate(locale, "attach.refusedAccess")],
    [408, JSON.stringify({ error: "attachment upload failed" }), translate(locale, "attach.uploadInterrupted")],
    [413, "<html>too large</html>", translate(locale, "attach.tooLarge", { max: attachmentMegabytes(MAX_INBOX_FILE_BYTES) })],
    [503, JSON.stringify({ error: "upload staging is full; retry after older uploads expire" }), translate(locale, "attach.refusedUnavailable")],
    [500, JSON.stringify({ error: "attachment upload failed; try attaching the file again" }), translate(locale, "attach.refusedUpload", { status: 500 })],
  ];
  try {
    for (const [status, responseText, said] of answers) {
      const request = uploadComposerFile(new dom.File(["synthetic"], "recording.ogg") as unknown as File, new AbortController().signal, () => {});
      const held = uploads.requests.at(-1)!;
      held.status = status;
      held.responseText = responseText;
      held.onload!();
      await expect(request).rejects.toThrow(said);
    }
  } finally {
    uploads.restore();
    setLocale("en");
  }
});

/* Dictation hands the draft to `composer.submit` itself, past the button. */
test("the composer hands nothing to its owner while a file is uploading or has failed", async () => {
  const uploads = failingUploads();
  const sent: (string | undefined)[] = [];
  const held: { composer: UseComposerReturn | null } = { composer: null };
  function ComposerHarness() {
    const composer = useComposer({ initialText: () => "see the recording", persistText() {}, submit: (text) => { sent.push(text); }, acceptFiles: true, uploadProject: "orbit api" });
    /* eslint-disable-next-line react-hooks/immutability -- test harness exposing the hook return for assertions */
    held.composer = composer;
    return null;
  }
  try {
    const host = dom.document.createElement("div");
    const root = createRoot(host as unknown as Element);
    flushSync(() => root.render(<ComposerHarness />));
    roots.push(root);
    const recording = new dom.File(["synthetic"], "recording.ogg", { type: "audio/ogg" });
    Object.defineProperty(recording, "size", { value: STREAM_INBOX_FILE_BYTES + 1 });
    flushSync(() => held.composer!.attachments.addFiles([recording as unknown as File]));
    expect(uploads.requests[0]!.url).toBe("/api/composer-upload?project=orbit%20api");
    await held.composer!.submit("spoken while uploading");
    flushSync(() => uploads.requests[0]!.onerror!());
    await waitFor(() => held.composer!.attachments.hasError);
    expect(held.composer!.canSend).toBe(false);
    await held.composer!.submit("spoken after the failure");
    expect(sent).toEqual([]);
    flushSync(() => held.composer!.attachments.remove(held.composer!.attachments.attachments[0]!.id));
    await held.composer!.submit("spoken without it");
    expect(sent).toEqual(["spoken without it"]);
  } finally {
    uploads.restore();
  }
});

test("placeholders commit synchronously in selection order before any read settles", () => {
  mount();
  flushSync(() => api().addFiles([file("a.png"), file("b.png"), file("c.png")]));
  /* All three slots exist immediately, still reading — nothing has settled. */
  expect(statusesOf()).toEqual(["reading", "reading", "reading"]);
  expect(api().hasReading).toBe(true);
  expect(api().images).toHaveLength(0);
});

test("each read settles independently — a slow file never blocks its siblings", async () => {
  mount();
  flushSync(() => api().addFiles([file("slow.png"), file("fast.png")]));
  expect(statusesOf()).toEqual(["reading", "reading"]);
  /* Settle the SECOND file first: it goes ready alone while the first stays reading. */
  DeferredReader.take("fast.png").resolve("data:image/png;base64,ZmFzdA==");
  await tick();
  expect(statusesOf()).toEqual(["reading", "ready"]);
  expect(api().images.map((image) => image.base64)).toEqual(["ZmFzdA=="]);
  DeferredReader.take("slow.png").resolve("data:image/png;base64,c2xvdw==");
  await waitFor(() => statusesOf().join() === "ready,ready");
  expect(statusesOf()).toEqual(["ready", "ready"]);
  /* Ready projection preserves selection order regardless of settle order. */
  expect(api().images.map((image) => image.base64)).toEqual(["c2xvdw==", "ZmFzdA=="]);
  expect(api().hasReading).toBe(false);
});

test("one failed read errors alone and blocks send until removed or retried; siblings deliver", async () => {
  mount();
  flushSync(() => api().addFiles([file("good.png"), file("bad.png")]));
  DeferredReader.take("good.png").resolve("data:image/png;base64,Z29vZA==");
  DeferredReader.take("bad.png").reject("couldn't read the image");
  await tick();
  expect(statusesOf()).toEqual(["ready", "error"]);
  expect(api().hasError).toBe(true);
  expect(api().images.map((image) => image.base64)).toEqual(["Z29vZA=="]);
  /* Retry re-reads only the failed slot; the good sibling is untouched. */
  flushSync(() => {
    const retry = dom.document.querySelector('button[aria-label="Retry image 2"]') as unknown as HTMLButtonElement;
    retry.click();
  });
  expect(statusesOf()).toEqual(["ready", "reading"]);
  DeferredReader.take("bad.png").resolve("data:image/png;base64,Zml4ZWQ=");
  await tick();
  expect(statusesOf()).toEqual(["ready", "ready"]);
  expect(api().hasError).toBe(false);
});

test("removing a slot while it is still reading never resurrects it when the read settles", async () => {
  mount();
  flushSync(() => api().addFiles([file("keep.png"), file("drop.png")]));
  const dropId = api().attachments.find((attachment) => attachment.name === "drop.png")!.id;
  flushSync(() => api().remove(dropId));
  expect(statusesOf()).toEqual(["reading"]);
  /* The late read for the removed file must not re-add a tile. */
  DeferredReader.take("drop.png").resolve("data:image/png;base64,ZHJvcA==");
  await tick();
  expect(statusesOf()).toEqual(["reading"]);
  DeferredReader.take("keep.png").resolve("data:image/png;base64,a2VlcA==");
  await tick();
  expect(statusesOf()).toEqual(["ready"]);
  expect(api().images.map((image) => image.base64)).toEqual(["a2VlcA=="]);
});

test("clear-all stands beside the count and drops the whole tray", () => {
  mount();
  flushSync(() => api().addFiles([file("one.png"), file("two.png")]));
  const clear = dom.document.querySelector('button[aria-label="Remove all images"]') as HTMLButtonElement | null;
  expect(clear).not.toBeNull();
  flushSync(() => clear!.click());
  expect(tiles()).toHaveLength(0);
});

test("a waiting picture carries its number and no control; it is removed in the viewer it opens", async () => {
  mount();
  flushSync(() => api().addFiles([file("a.png"), file("b.png"), file("c.png")]));
  for (const name of ["a.png", "b.png", "c.png"]) DeferredReader.take(name).resolve(`data:image/png;base64,${btoa(name)}`);
  await waitFor(() => statusesOf().join() === "ready,ready,ready");
  expect(tiles().map((tile) => tile.textContent)).toEqual(["1", "2", "3"]);
  expect(tiles().some((tile) => tile.querySelector("button"))).toBe(false);

  flushSync(() => (tiles()[1] as unknown as HTMLButtonElement).click());
  const viewer = () => dom.document.querySelector(".viewer");
  expect(viewer()!.querySelector(".viewer-at")!.textContent).toBe("2 / 3");
  flushSync(() => (viewer()!.querySelector("[data-viewer-remove]") as unknown as HTMLButtonElement).click());
  expect(api().attachments.map((attachment) => attachment.name)).toEqual(["a.png", "c.png"]);
  expect(viewer()!.querySelector(".viewer-at")!.textContent).toBe("2 / 2");
});

test("a picture that could not be read opens nothing and is not among the viewer's", async () => {
  mount();
  flushSync(() => api().addFiles([file("bad.png"), file("good.png")]));
  DeferredReader.take("bad.png").reject("broken image");
  DeferredReader.take("good.png").resolve("data:image/png;base64,Z29vZA==");
  await waitFor(() => statusesOf().join() === "error,ready");
  expect((tiles()[0] as unknown as HTMLButtonElement).disabled).toBe(true);
  flushSync(() => (tiles()[1] as unknown as HTMLButtonElement).click());
  expect(dom.document.querySelectorAll(".viewer img")).toHaveLength(1);
  expect(dom.document.querySelector('[data-testid="attachment-errors"]')!.textContent).toContain("1. ");
});
