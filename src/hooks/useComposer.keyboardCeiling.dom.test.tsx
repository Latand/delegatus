import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { useComposer } from "@/hooks/useComposer";
import { PHONE_LINE_PX } from "@/lib/composerScroll";

import { ComposerBar } from "@/components/ComposerBar";

/*
 * Issue #983 — the phone's field must budget against the VISIBLE viewport.
 * iOS Safari ignores interactive-widget=resizes-content: with the on-screen
 * keyboard open, window.innerHeight keeps the full screen height and only
 * window.visualViewport reports the shrunken visible area. A field sized at the
 * full screen pushes the model and the send controls under the keyboard.
 *
 * This bar stands in no conversation (a draft, a task's form): the field grows
 * with its text there and the room is the visible screen under the one bar. A
 * conversation's own two heights are `phoneField`'s cases in
 * composerScroll.test.ts, and the painted ones are the browser driver's.
 */

/* A minimal visualViewport stand-in — happy-dom does not provide one. Resize
   listeners are collected so a test can play the keyboard opening/closing. */
function makeVisualViewport(height: number) {
  const listeners = new Set<() => void>();
  return {
    height,
    scale: 1,
    offsetTop: 0,
    addEventListener(type: string, cb: () => void) { if (type === "resize") listeners.add(cb); },
    removeEventListener(type: string, cb: () => void) { if (type === "resize") listeners.delete(cb); },
    resizeTo(next: number) {
      this.height = next;
      for (const cb of [...listeners]) cb();
    },
  };
}

const dom = new Window({ width: 390, height: 800 });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});
/* Phone layout: the width-based media query matches. */
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({
  matches: query.includes("max-width"),
  media: query,
  addEventListener() {},
  removeEventListener() {},
});
/* Text always overflows: every measurement hits the grow ceiling exactly. */
const proto = dom.HTMLElement.prototype as unknown as Record<string, unknown>;
Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 2000 });

const G = globalThis as { visualViewport?: unknown } & Record<string, unknown>;

/** Put the layout viewport on a real phone frame before mounting: the box
    budget is written in `dvh`, so the LAYOUT height is half the input. */
function layoutViewport(width: number, height: number): void {
  dom.happyDOM.setViewport({ width, height });
}

let roots: Root[] = [];
afterEach(() => {
  for (const r of roots) flushSync(() => r.unmount());
  roots = [];
  dom.document.body.replaceChildren();
  delete (dom as unknown as Record<string, unknown>).visualViewport;
  delete G.visualViewport;
  layoutViewport(390, 800);
});
afterAll(() => {
  delete (proto as { scrollHeight?: unknown }).scrollHeight;
});

function Harness() {
  const composer = useComposer({
    initialText: () => "line\n".repeat(40),
    persistText: () => {},
    submit: () => {},
  });
  return (
    <ComposerBar
      composer={composer}
      placeholder="Prompt"
      textareaAriaLabel="Prompt"
      imageAriaLabel="Add images"
      /* The model-picker stand-in: on the phone ComposerBar renders leftSlot as
         the first cell of the composer box's tools row — the control the
         operator lost, now inside the box (mobile v2 §2 rule 8). */
      leftSlot={<button type="button">model picker</button>}
      sendLabelIdle="Send"
      sendLabelRecording="Stop"
    />
  );
}

function mountComposer(): HTMLTextAreaElement {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  flushSync(() => root.render(<Harness />));
  return host.querySelector("textarea") as unknown as HTMLTextAreaElement;
}

function openKeyboard(visible: number) {
  const vv = makeVisualViewport(visible);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  return vv;
}

/** The one bar over the conversation, the hairline, the row of tools and the
    text's own padding: what stands on the visible screen beside the text. */
const BESIDE = 52 + 1 + 44 + 14;

/** The text rests on whole lines, and what sends it stays above the keyboard. */
function expectReachable(textarea: HTMLTextAreaElement, visible: number, lines: number): void {
  expect(textarea.style.height).toBe(`${lines * PHONE_LINE_PX}px`);
  expect(lines * PHONE_LINE_PX + BESIDE).toBeLessThanOrEqual(visible);
  const row = dom.document.querySelector("[data-mobile2-tools]") as unknown as HTMLElement;
  expect(row.textContent).toContain("model picker");
  expect(row.querySelector('button[aria-label="Send"]')).not.toBeNull();
}

const focus = (textarea: HTMLTextAreaElement) => flushSync(() => textarea.focus());

test("at rest a long draft shows four lines, whatever the phone", () => {
  for (const [width, height] of [[390, 844], [430, 932], [390, 800]] as const) {
    layoutViewport(width, height);
    expectReachable(mountComposer(), height, 4);
  }
});

test("keyboard open: the field budgets against the visual viewport (#983)", () => {
  openKeyboard(400);
  const textarea = mountComposer();
  focus(textarea);
  expect(dom.innerHeight).toBe(800);
  /* 348 px of the screen are left under the bar, not the 748 the layout says. */
  expectReachable(textarea, 400, 5);
});

test("a visualViewport resize gives the room back when the keyboard goes (#983)", () => {
  const vv = openKeyboard(400);
  const textarea = mountComposer();
  focus(textarea);
  expectReachable(textarea, 400, 5);
  flushSync(() => vv.resizeTo(800));
  expectReachable(textarea, 800, 12);
});

test("pinch zoom is not a keyboard: the scale factor cancels out of the budget (#983)", () => {
  const vv = openKeyboard(400);
  vv.scale = 2;
  const textarea = mountComposer();
  focus(textarea);
  expectReachable(textarea, 800, 12);
});

test("an absurdly small visible viewport still shows one line and Send", () => {
  openKeyboard(150);
  const textarea = mountComposer();
  focus(textarea);
  expect(textarea.style.height).toBe(`${PHONE_LINE_PX}px`);
});
