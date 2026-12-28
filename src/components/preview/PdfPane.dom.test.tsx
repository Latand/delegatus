import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale } from "@/lib/i18n";

import type { ArtifactFailure } from "./artifactResource";

installActEnv();

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  Element: dom.Element,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});

/* pdf.js is mocked before the pane loads: these tests pin the transport
   contract (every request bound to the meta validator) and the failure
   mapping, not pdf parsing. PdfPane is the only consumer of pdfjs-dist, so
   the module mock cannot reach any other suite's dependencies. */
const getDocumentCalls: Record<string, unknown>[] = [];
let taskRejection: unknown = null;
let loadedDocument: PDFDocumentProxy | null = null;
mock.module("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: (params: Record<string, unknown>) => {
    getDocumentCalls.push(params);
    return {
      promise: taskRejection ? Promise.reject(taskRejection) : loadedDocument ? Promise.resolve(loadedDocument) : new Promise(() => {}),
      destroy: () => Promise.resolve(),
    };
  },
}));

const { default: PdfPane } = await import("./PdfPane");
const { ArtifactPreviewHost } = await import("./ArtifactPreviewHost");
const { openArtifactPreview } = await import("./previewBus");

/* The pane draws the pages an observer reports near the view, in a room this DOM does not measure. */
let observers: { target: Element; report: (near: boolean) => void }[] = [];
class TestIntersectionObserver {
  constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(target: Element) { observers.push({ target, report: (near) => this.callback([{ isIntersecting: near }]) }); }
  disconnect() { observers = observers.filter(({ target }) => target.isConnected); }
}
const ROOM = { clientWidth: 800, clientHeight: 600 };
for (const side of ["clientWidth", "clientHeight"] as const) Object.defineProperty(dom.HTMLElement.prototype, side, { configurable: true, get: () => ROOM[side] });

let root: Root | null = null;
let failures: ArtifactFailure[] = [];
const onFailure = (code: ArtifactFailure) => failures.push(code);
const ignore = () => {};

beforeEach(() => {
  setLocale("en");
  getDocumentCalls.length = 0;
  taskRejection = null;
  loadedDocument = null;
  observers = [];
  ROOM.clientWidth = 800;
  Object.assign(globalThis, { IntersectionObserver: TestIntersectionObserver });
  spyOn(dom.HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);
  failures = [];
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  dom.document.body.replaceChildren();
  mock.restore();
  Reflect.deleteProperty(globalThis, "ResizeObserver");
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  dom.history.replaceState(null, "", "/");
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const flush = async () => {
  await act(async () => {
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  });
};

async function render(): Promise<void> {
  await act(async () => {
    root!.render(<PdfPane path="~/fixtures/report.pdf" etag='"p1"' mobile={false} onFailure={onFailure} onStep={ignore} onZoom={ignore} onFacts={ignore} />);
  });
  await flush();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function pdfPage(width = 100, promise = Promise.resolve()) {
  const cancel = mock(() => {});
  const render = mock(() => ({ promise, cancel }));
  return {
    page: { getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: width * 2 * scale }), render } as unknown as PDFPageProxy,
    render,
    cancel,
  };
}

/** Three pages. The first one also gives the others their size before they are drawn. */
function documentWith(getPage: (page: number) => Promise<PDFPageProxy>) {
  loadedDocument = { numPages: 3, getPage } as PDFDocumentProxy;
}

const sheetOf = (page: number) => dom.document.querySelector(`[data-pdf-page="${page}"]`) as unknown as HTMLElement | null;
const canvasOf = (page: number) => sheetOf(page)?.querySelector("canvas") ?? null;
/** The reader scrolls so that `page` comes near the view, or leaves it. */
async function near(page: number, isNear: boolean): Promise<void> {
  await act(async () => { for (const { target, report } of observers) if (target === sheetOf(page)) report(isNear); });
  await flush();
}

async function openHost() {
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(JSON.stringify({
    name: "report.pdf", kind: "pdf", mime: "application/pdf", size: 200000, etag: '"p1"',
  })), { preconnect: () => {} }));
  await act(async () => root!.render(<ArtifactPreviewHost mobile={false} />));
  await act(async () => openArtifactPreview("~/fixtures/report.pdf"));
  await flush();
}
const hostState = () => dom.document.querySelector("[data-artifact-preview]")?.getAttribute("data-artifact-state");

test("the document loads with every pdf.js request bound to the meta validator", async () => {
  await render();
  expect(getDocumentCalls.length).toBe(1);
  const params = getDocumentCalls[0];
  expect(String(params.url)).toContain("/api/artifact");
  expect((params.httpHeaders as Record<string, string>)["if-match"]).toBe('"p1"');
});

test("a stale validator (file replaced mid-load) surfaces the changed state", async () => {
  taskRejection = Object.assign(new Error("stale validator"), { status: 412 });
  await render();
  expect(failures).toEqual(["changed"]);
});

test("every page stands in the column, and only the ones near the view are drawn", async () => {
  const pages = [pdfPage(), pdfPage(), pdfPage()];
  documentWith((page) => Promise.resolve(pages[page - 1]!.page));
  await render();
  expect(dom.document.querySelectorAll("[data-pdf-page]").length).toBe(3);
  /* A page keeps its place before it is drawn, so the scroll does not jump. */
  expect(sheetOf(3)!.style.height).toBe(sheetOf(1)!.style.height);
  expect(pages.map(({ render: drawn }) => drawn.mock.calls.length)).toEqual([1, 0, 0]);
  await near(2, true);
  expect(pages[1]!.render).toHaveBeenCalledTimes(1);
  expect(canvasOf(2)).not.toBeNull();
  await near(1, false);
  expect(canvasOf(1)).toBeNull();
});

for (const phase of ["initial load", "lazy page"] as const) {
  test(`${phase} 412 exposes the real host changed state and a working retry`, async () => {
    const pending = deferred<PDFPageProxy>();
    const first = pdfPage();
    if (phase === "initial load") taskRejection = { status: 412 };
    else documentWith((page) => page === 1 ? Promise.resolve(first.page) : pending.promise);
    await openHost();
    if (phase === "lazy page") {
      expect(first.render).toHaveBeenCalledTimes(1);
      await near(2, true);
      await act(async () => pending.reject({ status: 412 }));
      await flush();
    }
    expect(hostState()).toBe("changed");
    const retry = Array.from(dom.document.querySelectorAll("button")).find((button) => button.textContent === "Try again");
    expect(retry).toBeDefined();
    taskRejection = null;
    documentWith(() => Promise.resolve(first.page));
    await act(async () => retry!.click());
    await flush();
    expect(getDocumentCalls).toHaveLength(2);
    expect(hostState()).toBe("ready");
    expect(dom.document.querySelector("canvas")).not.toBeNull();
  });
}

for (const teardown of ["scrolling away", "unmount"] as const) {
  for (const settlement of ["reject", "resolve"] as const) {
    test(`late getPage ${settlement} after ${teardown} cannot report or paint`, async () => {
      const pending = deferred<PDFPageProxy>();
      const first = pdfPage();
      const stale = pdfPage(900);
      documentWith((page) => page === 2 ? pending.promise : Promise.resolve(first.page));
      await render();
      await near(2, true);
      if (teardown === "scrolling away") await near(2, false);
      else await act(async () => { root!.unmount(); root = null; });
      await act(async () => {
        if (settlement === "reject") pending.reject({ status: 412 });
        else pending.resolve(stale.page);
      });
      expect(failures).toEqual([]);
      expect(stale.render).not.toHaveBeenCalled();
      if (teardown === "scrolling away") expect(first.cancel).not.toHaveBeenCalled();
    });
  }

  test(`an active render is cancelled on ${teardown} and its rejection is ignored`, async () => {
    const pending = deferred<void>();
    const first = pdfPage();
    const stale = pdfPage(100, pending.promise);
    documentWith((page) => Promise.resolve(page === 2 ? stale.page : first.page));
    await render();
    await near(2, true);
    expect(stale.render).toHaveBeenCalledTimes(1);
    if (teardown === "scrolling away") await near(2, false);
    else await act(async () => { root!.unmount(); root = null; });
    expect(stale.cancel).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(new Error("render cancelled")));
    expect(failures).toEqual([]);
  });
}

for (const error of [{ status: 403 }, new Error("page unavailable"), null]) {
  test(`current lazy failure maps honestly: ${JSON.stringify(error)}`, async () => {
    const first = pdfPage();
    documentWith((page) => page === 2 ? Promise.reject(error) : Promise.resolve(first.page));
    await render();
    await near(2, true);
    expect(failures).toEqual([error && "status" in error ? "denied" : "error"]);
  });
}

test("a current render failure is surfaced", async () => {
  const pending = deferred<void>();
  documentWith(() => Promise.resolve(pdfPage(100, pending.promise).page));
  await render();
  await act(async () => pending.reject(new Error("render failed")));
  await flush();
  expect(failures).toEqual(["error"]);
});

test("a narrower pane redraws its page once the width rests, and drops the drawing it replaces", async () => {
  let resize!: () => void;
  Object.assign(globalThis, { ResizeObserver: class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  } });
  const page = pdfPage();
  documentWith(() => Promise.resolve(page.page));
  await render();
  const before = sheetOf(1)!.style.width;
  ROOM.clientWidth = 420;
  await act(async () => resize());
  expect(sheetOf(1)!.style.width).not.toBe(before);
  expect(page.render).toHaveBeenCalledTimes(1);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  await flush();
  expect(page.render).toHaveBeenCalledTimes(2);
  expect(page.cancel).toHaveBeenCalledTimes(1);
  expect(failures).toEqual([]);
});

for (const settlement of ["reject", "resolve"] as const) {
  test(`switching files ignores the old page's late ${settlement}`, async () => {
    const pending = deferred<PDFPageProxy>();
    const stale = pdfPage(900);
    const current = pdfPage(200);
    documentWith(() => pending.promise);
    await openHost();
    documentWith(() => Promise.resolve(current.page));
    await act(async () => openArtifactPreview("~/fixtures/another.pdf"));
    await flush();
    await act(async () => {
      if (settlement === "reject") pending.reject({ status: 412 });
      else pending.resolve(stale.page);
    });
    expect(hostState()).toBe("ready");
    expect(stale.render).not.toHaveBeenCalled();
    expect(current.render).toHaveBeenCalledTimes(1);
  });
}
