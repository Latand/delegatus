import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { useAutosizePinned } from "./useAutosizePinned";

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
    const lines = this.value ? Math.ceil(this.value.length / COLUMNS) : Number(this.getAttribute("data-placeholder-lines") ?? 1);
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
    expect(written).toEqual([Number.MAX_SAFE_INTEGER]);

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
