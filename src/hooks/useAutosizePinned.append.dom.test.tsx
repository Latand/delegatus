import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { readingBack, restoreScroll, useAutosizePinned } from "./useAutosizePinned";

/*
 * The field is measured by collapsing it to 0px and reading its scrollHeight,
 * which lays the whole composer out a second time. Typing at the end of the
 * text can only add lines, so it reads the height of the box as it stands; every
 * edit that can shorten the text still collapses.
 */

const dom = new Window({ width: 800, height: 600 });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  MutationObserver: dom.MutationObserver,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});

const LINE_PX = 18;
const COLUMNS = 10;
/* Heights the field had whenever its content height was read: "0px" is a
   collapsed measurement. */
let reads: string[] = [];

/* A borderless box of ten columns: the content is as many lines as the text
   needs; a collapsed box reports its content, a taller one its own height. */
Object.defineProperty(dom.HTMLTextAreaElement.prototype, "scrollHeight", {
  configurable: true,
  get(this: HTMLTextAreaElement) {
    reads.push(this.style.height);
    /* An empty field is as tall as its (possibly wrapped) placeholder. */
    const lines = this.value ? Math.ceil(this.value.length / Number(this.dataset.columns ?? COLUMNS)) : Number(this.getAttribute("data-placeholder-lines") ?? 1);
    const content = Math.max(1, lines) * LINE_PX;
    return Math.max(content, parseFloat(this.style.height) || 0);
  },
});
Object.defineProperty(dom.HTMLTextAreaElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLTextAreaElement) { return parseFloat(this.style.height) || 0; },
});

function Field({ value, maxPx = 200, placeholderLines }: { value: string; maxPx?: number; placeholderLines?: number }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useAutosizePinned(ref, value, { maxPx, pinned: false });
  return <textarea ref={ref} value={value} readOnly rows={1} data-placeholder-lines={placeholderLines} />;
}

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  reads = [];
  dom.document.body.replaceChildren();
});

function mount(value: string, maxPx?: number, placeholderLines?: number) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  flushSync(() => root!.render(<Field value={value} maxPx={maxPx} placeholderLines={placeholderLines} />));
  return { field: host.querySelector("textarea")!, set: (next: string) => flushSync(() => root!.render(<Field value={next} maxPx={maxPx} placeholderLines={placeholderLines} />)) };
}

test("typing at the end of the text never collapses the field and still grows it by a line", () => {
  const { field, set } = mount("");
  expect(field.style.height).toBe(`${LINE_PX + 2}px`);
  let text = "x";
  set(text);
  reads = [];
  for (let key = 1; key < 25; key++) {
    text += "x";
    set(text);
    const lines = Math.ceil(text.length / COLUMNS);
    expect(field.style.height).toBe(`${lines * LINE_PX + 2}px`);
  }
  expect(reads.filter((height) => height === "0px")).toEqual([]);
});

test("a deletion collapses the field and lets it shrink", () => {
  const { field, set } = mount("x".repeat(25));
  expect(field.style.height).toBe(`${3 * LINE_PX + 2}px`);
  reads = [];
  set("x".repeat(9));
  expect(reads).toContain("0px");
  expect(field.style.height).toBe(`${LINE_PX + 2}px`);
});

test("a replacement of equal length collapses the field", () => {
  const { field, set } = mount("x".repeat(25));
  reads = [];
  set("y".repeat(25));
  expect(reads).toContain("0px");
  expect(field.style.height).toBe(`${3 * LINE_PX + 2}px`);
});

test("a changed ceiling is measured afresh and the field never exceeds it", () => {
  const { field, set } = mount("x".repeat(95), 60);
  expect(field.style.height).toBe("60px");
  reads = [];
  set("x".repeat(96));
  expect(reads.filter((height) => height === "0px")).toEqual([]);
  expect(field.style.height).toBe("60px");
});

test("the first character replaces a wrapped placeholder and the field shrinks to the text, after which appends skip the collapse", () => {
  const { field, set } = mount("", 200, 4);
  expect(field.style.height).toBe(`${4 * LINE_PX + 2}px`);
  reads = [];
  set("x");
  expect(reads).toContain("0px");
  expect(field.style.height).toBe(`${LINE_PX + 2}px`);
  reads = [];
  set("xy");
  expect(reads.filter((height) => height === "0px")).toEqual([]);
  expect(field.style.height).toBe(`${LINE_PX + 2}px`);
});

test("a field sized by the browser keeps its cap without reading its content height on edits", () => {
  const sheet = document.createElement("style");
  sheet.textContent = "textarea { field-sizing: content; }";
  document.head.append(sheet);
  try {
    const { field, set } = mount("draft", 60);
    expect(field.style.maxHeight).toBe("60px");
    reads = [];
    set("draft with another line");
    expect(reads).toEqual([]);
    expect(field.style.height).toBe("auto");
  } finally { sheet.remove(); }
});

test("a field sized by the browser rests at its end after an edit at the end, and keeps its place after one in the middle", async () => {
  /* The browser's own caret reveal stops at the caret's glyph, short of the
     last line's box: a draft taller than the field rested mid-line with its
     top line cut (2026-12-01). The write lands on the next frame, so the edit
     itself still reads no layout. */
  const sheet = document.createElement("style");
  sheet.textContent = "textarea { field-sizing: content; }";
  document.head.append(sheet);
  const frame = () => new Promise((resolve) => dom.requestAnimationFrame(() => resolve(undefined)));
  try {
    const { field, set } = mount("draft", 60);
    let written: number[] = [];
    Object.defineProperty(field, "scrollTop", { configurable: true, get: () => 0, set: (top: number) => { written.push(top); } });
    reads = [];
    const longer = "draft with several more lines than the field can hold at once";
    /* Typed into the field: the browser wrote the text and fired `input`
       before React heard of it. */
    field.value = longer;
    field.setSelectionRange(longer.length, longer.length);
    field.dispatchEvent(new dom.Event("input", { bubbles: true }));
    set(longer);
    expect(reads).toEqual([]);
    expect(written).toEqual([]);
    await frame();
    expect(written).toHaveLength(1);
    expect(written[0]! | 0).toBeGreaterThan(1_000_000);

    /* A caret in the middle of the text: the controlled value written here
       would move it to the end, so it is held where the operator left it. */
    written = [];
    Object.defineProperty(field, "selectionStart", { configurable: true, get: () => 3 });
    Object.defineProperty(field, "selectionEnd", { configurable: true, get: () => 3 });
    set(`${longer} and more`);
    await frame();
    expect(written).toEqual([]);
  } finally { sheet.remove(); }
});

/*
 * A field taller than its ceiling, laid out as the two engines do it: the
 * columns follow the width, `scrollTop` is a 32-bit integer kept inside the
 * scrollable range (WebKit's), and every change of it is announced by a scroll
 * event. 150 characters in 18 px lines over a 60 px field are 15 lines at
 * 300 px and 19 at 240 px, so the end moves from 210 to 282.
 */
describe.each(["native", "measured"] as const)("a long draft in a field sized by the %s branch", (branch) => {
  const DRAFT = "x".repeat(150);
  const frame = () => new Promise((resolve) => dom.requestAnimationFrame(() => resolve(undefined)));
  const observers = new Set<() => void>();
  class Resizes {
    constructor(private readonly notify: () => void) {}
    /* A browser reports the size a field starts from too, once it is laid out. */
    observe() {
      observers.add(this.notify);
      dom.requestAnimationFrame(() => { if (observers.has(this.notify)) this.notify(); });
    }
    disconnect() { observers.delete(this.notify); }
  }
  let release: () => void = () => {};
  afterEach(() => release());

  interface Props { value: string; pinned?: boolean; liveTail?: number; maxPx?: number }
  function LongField({ value, pinned = false, liveTail, maxPx = 60 }: Props) {
    const ref = useRef<HTMLTextAreaElement | null>(null);
    useAutosizePinned(ref, value, { maxPx, pinned, liveTail });
    return <textarea ref={ref} defaultValue="" rows={1} />;
  }

  async function open(initial: Props = { value: DRAFT }) {
    const sheet = document.createElement("style");
    sheet.textContent = branch === "native" ? "textarea { field-sizing: content; }" : "";
    document.head.append(sheet);
    const globals = globalThis as { ResizeObserver?: unknown };
    globals.ResizeObserver = Resizes;
    release = () => { sheet.remove(); delete globals.ResizeObserver; observers.clear(); release = () => {}; };
    const host = dom.document.createElement("div");
    dom.document.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
    flushSync(() => root!.render(<LongField value="" />));
    const field = host.querySelector("textarea") as unknown as HTMLTextAreaElement;
    let width = 300;
    let top = 0;
    let room = Infinity;
    const height = () => Math.min(room, branch === "native" ? parseFloat(field.style.maxHeight) : parseFloat(field.style.height) || 0);
    const limit = () => Math.max(0, Math.ceil(field.value.length / Number(field.dataset.columns)) * LINE_PX - height());
    field.dataset.columns = "10";
    Object.defineProperty(field, "clientWidth", { configurable: true, get: () => width });
    Object.defineProperty(field, "clientHeight", { configurable: true, get: height });
    field.getBoundingClientRect = () => ({ width, height: height() }) as DOMRect;
    Object.defineProperty(field, "scrollTop", {
      configurable: true,
      get: () => Math.min(top, limit()),
      set: (next: number) => {
        const before = Math.min(top, limit());
        top = Math.max(0, Math.min(next | 0, limit()));
        if (top !== before) queueMicrotask(() => field.dispatchEvent(new dom.Event("scroll") as unknown as Event));
      },
    });
    const send = (type: string, init: Record<string, unknown> = {}) => field.dispatchEvent(Object.assign(new dom.Event(type, { bubbles: true }), init) as unknown as Event);
    const render = (props: Props) => flushSync(() => root!.render(<LongField {...props} />));
    const type = (value: string, caret = value.length, props: Partial<Props> = {}) => {
      field.value = value;
      field.setSelectionRange(caret, caret);
      send("input");
      render({ value, ...props });
    };
    field.value = initial.value;
    field.setSelectionRange(initial.value.length, initial.value.length);
    render(initial);
    await frame(); await frame();
    return {
      field, send, render, type,
      /** The browser rewraps first and tells the observer after. */
      rewrap(next: number) { width = next; field.dataset.columns = String(next / 30); },
      /** The form around the field gives it only so much height. */
      squeeze(next: number) { room = next; },
      notify() { for (const run of [...observers]) run(); },
      async settle() { await frame(); await frame(); await frame(); },
      /** The operator's finger: a drag to `to`, and where its momentum ends after the finger left. */
      async drag(to: number, coast?: number) {
        send("touchstart"); send("touchmove"); field.scrollTop = to; await frame(); send("touchend");
        if (coast !== undefined) { field.scrollTop = coast; await frame(); }
      },
    };
  }

  test("runs the branch it names", async () => {
    const { field } = await open();
    expect(field.style.height).toBe(branch === "native" ? "auto" : "60px");
    expect(field.style.maxHeight).toBe(branch === "native" ? "60px" : "");
  });

  test("every key typed at the end keeps the end in view where scrollTop is a 32-bit integer", async () => {
    const { field, type } = await open();
    expect(field.scrollTop).toBe(210);
    for (let length = 151; length <= 175; length++) {
      type("x".repeat(length));
      await frame();
      expect(field.scrollTop).toBe(Math.ceil(length / 10) * LINE_PX - 60);
      expect([field.selectionStart, field.selectionEnd]).toEqual([length, length]);
    }
  });

  test("a rewrap keeps the end in view both ways, and the next key follows it", async () => {
    const { field, rewrap, notify, settle, type } = await open();
    rewrap(240);
    expect([field.scrollTop, field.scrollHeight]).toEqual([210, 342]);
    notify();
    await settle();
    expect(field.scrollTop).toBe(282);
    expect([field.selectionStart, field.selectionEnd]).toEqual([150, 150]);
    rewrap(300);
    notify();
    await settle();
    expect(field.scrollTop).toBe(210);
    type("x".repeat(161));
    await settle();
    expect(field.scrollTop).toBe(246);
  });

  test("a form that gives the field less height keeps its end in view, or the place a hand left it", async () => {
    const { field, squeeze, notify, settle, drag } = await open();
    squeeze(42);
    expect([field.scrollTop, field.clientHeight]).toEqual([210, 42]);
    notify();
    await settle();
    expect(field.scrollTop).toBe(228);
    await drag(100);
    squeeze(24);
    notify();
    await settle();
    expect(field.scrollTop).toBe(100);
  });

  test.each(["drag", "End", "wheel", "mouse"])("%s without scrolling keeps following the end when the form shrinks", async gesture => {
    const { field, send, drag, squeeze, notify, settle } = await open();
    expect(field.scrollTop).toBe(210);
    if (gesture === "drag") await drag(field.scrollTop);
    else if (gesture === "wheel") send("wheel", { deltaY: 30 });
    else if (gesture === "mouse") send("pointerdown", { pointerType: "mouse" });
    else {
      send("keydown", { key: "End" });
      send("keyup", { key: "End" });
    }
    squeeze(42);
    notify();
    await settle();
    expect([field.scrollTop, readingBack(field)]).toEqual([228, false]);
  });

  test.each(["released drag", "wheel"])("the first scroll after a %s survives a tighter field", async gesture => {
    const { field, send, squeeze, notify } = await open();
    expect(field.scrollTop).toBe(210);
    if (gesture === "wheel") send("wheel", { deltaY: -166 });
    else { send("touchstart"); send("touchmove"); send("touchend"); }
    field.scrollTop = 44;
    await frame();
    expect(field.scrollTop).toBe(44);
    squeeze(42);
    notify();
    for (let i = 0; i < 2; i++) {
      await frame();
      expect([field.scrollTop, readingBack(field)]).toEqual([44, true]);
    }
  });

  test("a replacement restores the end or the manual position through its first resize", async () => {
    const { field, squeeze, notify, settle } = await open();
    squeeze(42);
    restoreScroll(field, 210, false);
    expect([field.scrollTop, readingBack(field)]).toEqual([228, false]);
    restoreScroll(field, 100, true);
    squeeze(24);
    notify();
    await settle();
    expect([field.scrollTop, readingBack(field)]).toEqual([100, true]);
  });

  test.each(["before", "after"] as const)("a scroll by hand %s the resize is announced keeps its place through it", async (moment) => {
    const { field, rewrap, notify, settle, drag, type } = await open();
    rewrap(240);
    field.scrollTop = 282;
    await frame();
    if (moment === "after") notify();
    /* A finger down and up inside one frame: the frame the resize asked for has not run yet. */
    const moved = drag(210);
    if (moment === "before") notify();
    await moved;
    await settle();
    expect(field.scrollTop).toBe(210);
    rewrap(210);
    notify();
    await settle();
    expect(field.scrollTop).toBe(210);
    expect([field.selectionStart, field.selectionEnd]).toEqual([150, 150]);
    type("x".repeat(151));
    await settle();
    expect(field.scrollTop).toBe(Math.ceil(151 / 7) * LINE_PX - 60);
  });

  test("the momentum after the finger left, and a wheel to the very top, are the operator's too", async () => {
    const { field, rewrap, notify, settle, drag, send, render } = await open();
    await drag(120, 23);
    rewrap(240);
    notify();
    await settle();
    expect(field.scrollTop).toBe(23);
    /* The keyboard or a picture changes the ceiling under the same text. */
    render({ value: DRAFT, maxPx: 96 });
    await settle();
    expect(field.scrollTop).toBe(23);
    send("wheel", { deltaY: -400 });
    field.scrollTop = 0;
    await frame();
    rewrap(300);
    notify();
    await settle();
    expect(field.scrollTop).toBe(0);
  });

  test("scrolled back to the end by hand, the field follows it again", async () => {
    const { field, rewrap, notify, settle, drag } = await open();
    await drag(23);
    await drag(210);
    rewrap(240);
    notify();
    await settle();
    expect(field.scrollTop).toBe(282);
  });

  test("a scroll no hand made, right after an edit, is put back at the end", async () => {
    const { field, type, settle } = await open();
    type("x".repeat(151));
    field.scrollTop = 0;
    await frame();
    expect(field.scrollTop).toBe(228);
    /* WebKit's own can come after the first frame as well. */
    type("x".repeat(152));
    await frame();
    field.scrollTop = 0;
    await settle();
    expect(field.scrollTop).toBe(228);
  });

  test("a selection made before the frame, and an edit in the middle, move nothing", async () => {
    const { field, type, settle } = await open();
    type("x".repeat(151));
    field.scrollTop = 40;
    field.setSelectionRange(3, 9, "backward");
    await settle();
    expect(field.scrollTop).toBe(40);
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([3, 9, "backward"]);
    type("x".repeat(152), 4);
    await settle();
    expect(field.scrollTop).toBe(40);
    expect([field.selectionStart, field.selectionEnd]).toEqual([4, 4]);
  });

  test("a dictation shows its newest words, unless a hand scrolled away or the draft is being edited", async () => {
    const { field, render, settle, drag, type } = await open();
    const speak = (live: string, caret: number) => {
      field.value = `${DRAFT} ${live}`;
      field.setSelectionRange(caret, caret);
      render({ value: field.value, pinned: true, liveTail: live.length });
    };
    const bottom = () => Math.ceil(field.value.length / 10) * LINE_PX - 60;
    field.focus();
    /* The caret at the end of the draft, in front of the words: the usual place while talking. */
    speak("a".repeat(20), 150);
    await settle();
    expect(field.scrollTop).toBe(bottom());
    await drag(23);
    speak("a".repeat(45), 150);
    await settle();
    expect(field.scrollTop).toBe(23);
    type(`${DRAFT}y ${"a".repeat(45)}`, 151, { pinned: true, liveTail: 45 });
    await settle();
    expect(field.scrollTop).toBe(bottom());
    /* Editing the third character of the draft while the words go on. */
    field.scrollTop = 0;
    speak("a".repeat(60), 3);
    await settle();
    expect(field.scrollTop).toBe(0);
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3]);
  });

  test.each(["blur", "compositionstart", "touchstart", "pointerdown", "wheel", "keydown"])("a later %s cancels the queued reveal", async (event) => {
    const { field, type, send, settle } = await open();
    field.focus();
    type(DRAFT + "a");
    await frame();
    send(event, { key: "PageUp" });
    field.scrollTop = 0;
    await settle();
    expect(field.scrollTop).toBe(0);
  });

  test("an IME edit keeps its place through a rewrap until typing resumes", async () => {
    const { field, type, send, rewrap, notify, settle } = await open();
    send("compositionstart");
    field.scrollTop = 23;
    type(DRAFT + "字");
    rewrap(240);
    notify();
    await settle();
    expect(field.scrollTop).toBe(23);
    send("compositionend");
    type(DRAFT + "字!");
    await settle();
    expect(field.scrollTop).toBe(282);
  });

  test("an unmounted field is left alone", async () => {
    const { field, type, settle } = await open();
    type("x".repeat(171));
    flushSync(() => root!.unmount());
    root = null;
    const written: number[] = [];
    Object.defineProperty(field, "scrollTop", { configurable: true, get: () => 0, set: (top: number) => { written.push(top); } });
    await settle();
    expect(written).toEqual([]);
  });
});
