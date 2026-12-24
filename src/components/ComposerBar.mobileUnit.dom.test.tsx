import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { useComposer } from "@/hooks/useComposer";
import { setLocale } from "@/lib/i18n";

import { ComposerBar, type ComposerQueue } from "./ComposerBar";

/*
 * The phone's composer unit (docs/design/conversation-rewrite, "The field"):
 * the text on top and ONE row of tools under it, the model at its left edge,
 * attach, dictate, Stop and Send at its right. Nothing stands under that row
 * and there is no disclosure to find. Sizes are the browser cases'.
 */

const dom = new Window();
let mobile = false;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({
  matches: mobile,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

afterEach(() => {
  document.body.replaceChildren();
  setLocale("en");
  mobile = false;
});

function Harness({ onAttachFiles, sendDisabledReason, onSendBlockedRecover, queue, stopControl, showImage = true, leftSlot = <span data-testid="left-marker">runtime</span> }: {
  onAttachFiles?: (files: File[]) => void;
  sendDisabledReason?: string;
  onSendBlockedRecover?: () => void;
  queue?: ComposerQueue | null;
  stopControl?: React.ReactNode;
  showImage?: boolean;
  leftSlot?: React.ReactNode;
}) {
  const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
  return (
    <ComposerBar
      composer={composer}
      placeholder="Prompt"
      textareaAriaLabel="Prompt"
      imageAriaLabel="Add images"
      leftSlot={leftSlot}
      queue={queue}
      stopControl={stopControl}
      showImage={showImage}
      sendLabelIdle="Send"
      sendLabelRecording="Stop"
      onAttachFiles={onAttachFiles}
      sendDisabledReason={sendDisabledReason}
      onSendBlockedRecover={onSendBlockedRecover}
    />
  );
}

function mount(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(node));
  return { host, root };
}

test("desktop keeps the model/attachment second row inline with no disclosure toggle", () => {
  mobile = false;
  const { host, root } = mount(<Harness />);
  expect(host.querySelector('[data-testid="composer-options-row"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="left-marker"]')).toBeTruthy();
  expect(host.querySelector('button[aria-label="Add images"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="composer-options-toggle"]')).toBeNull();
  /* And no phone hooks leak onto the desktop composer. */
  expect(host.querySelector("[data-mobile2-composer]")).toBeNull();
  flushSync(() => root.unmount());
});

test("the phone composer is ONE box: the field, then one tools row inside it", () => {
  mobile = true;
  const { host, root } = mount(<Harness />);
  const box = host.querySelector("[data-mobile2-composer]")!;
  expect(box).toBeTruthy();
  const field = host.querySelector("[data-mobile2-field]")!;
  const tools = host.querySelector("[data-mobile2-tools]")!;
  /* Both inside the same box, the field first. */
  expect(box.contains(field)).toBe(true);
  expect(box.contains(tools)).toBe(true);
  expect(field.compareDocumentPosition(tools) & 4 /* DOCUMENT_POSITION_FOLLOWING */).toBeTruthy();
  /* The chip is a cell of that row — not a row of its own under the box. */
  expect(tools.querySelector('[data-testid="left-marker"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="composer-runtime-row"]')).toBeNull();
  /* The attachment picker is on the row too: nothing to disclose, no toggle. */
  expect(tools.querySelector('button[aria-label="Add images"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="composer-options-toggle"]')).toBeNull();
  expect(host.querySelector('[data-testid="composer-options-row"]')).toBeNull();
  flushSync(() => root.unmount());
});

test("the model holds the row's left edge and the actions its right edge (#1484)", () => {
  mobile = true;
  const { host, root } = mount(<Harness stopControl={<button type="button" data-composer-interrupt="">stop</button>} />);
  const tools = host.querySelector("[data-mobile2-tools]")!;
  const order = [...tools.querySelectorAll('[data-testid="left-marker"], .fld-spacer, button')]
    .map((part) => part.getAttribute("data-testid") ?? (part.className === "fld-spacer" ? "spacer" : part.getAttribute("aria-label") ?? part.textContent));
  expect(order).toEqual(["left-marker", "spacer", "Add images", "Dictate", "stop", "Send"]);
  flushSync(() => root.unmount());
});

test("Send is the ordinary submit", () => {
  mobile = true;
  const { host, root } = mount(<Harness />);
  const send = host.querySelector("[data-mobile2-send]") as HTMLButtonElement;
  expect(send.getAttribute("data-mobile2-send")).toBe("send");
  expect(send.getAttribute("type")).toBe("submit");
  flushSync(() => root.unmount());
});

test("offline, Send says Queue and still submits", () => {
  mobile = true;
  const queue = mount(<Harness queue={{ label: "Queue — delivers when reconnected", text: "Queue" }} />);
  const queueBtn = queue.host.querySelector('[data-mobile2-send="queue"]') as HTMLButtonElement;
  expect(queueBtn.textContent).toContain("Queue");
  expect(queueBtn.getAttribute("type")).toBe("submit");
  flushSync(() => queue.root.unmount());
});

test("a blocked Send explains itself inline and offers the recovery action", () => {
  mobile = true;
  let recovered = 0;
  const { host, root } = mount(
    <Harness sendDisabledReason="Resolving conversation host…" onSendBlockedRecover={() => { recovered += 1; }} />,
  );
  /* The reason is visible text in a live region — never tooltip-only, which a
     phone cannot hover (issue #499). */
  const reason = host.querySelector('[data-testid="composer-send-blocked"]')!;
  expect(reason).toBeTruthy();
  expect(reason.getAttribute("role")).toBe("status");
  expect(reason.textContent).toContain("Resolving conversation host…");
  /* And it carries a recovery route, not just an explanation. */
  const recover = reason.querySelector("button") as HTMLButtonElement;
  expect(recover).toBeTruthy();
  expect(recover.textContent).toContain("Re-check");
  expect(recover.type).toBe("button");
  expect(recover.disabled).toBe(false);
  expect(recover.className).toContain("min-h-11");
  expect(recover.className).toContain("min-w-11");
  const visual = recover.firstElementChild as HTMLElement;
  expect(visual.className).toContain("h-8");
  expect(visual.className).toContain("border");
  flushSync(() => recover.click());
  expect(recovered).toBe(1);
  flushSync(() => root.unmount());
});

test("the phone textarea still owns paste, with the picker on the row beside it", () => {
  mobile = true;
  const delivered: File[][] = [];
  const { host, root } = mount(<Harness onAttachFiles={(files) => delivered.push(files)} />);
  const textarea = host.querySelector("textarea")!;
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, { onPaste(event: unknown): void }>)[propsKey]!;
  const imageFile = { name: "shot.png", type: "image/png" } as File;
  props.onPaste({
    clipboardData: { items: [{ type: "image/png", getAsFile: () => imageFile }] },
    preventDefault() {},
  });
  expect(delivered).toEqual([[imageFile]]);
  flushSync(() => root.unmount());
});

test("with images off, the tools row is the model, the mic and Send", () => {
  mobile = true;
  const { host, root } = mount(<Harness showImage={false} />);
  const tools = host.querySelector("[data-mobile2-tools]")!;
  expect(tools.querySelector('[data-testid="left-marker"]')).toBeTruthy();
  expect(host.querySelector('button[aria-label="Add images"]')).toBeNull();
  expect(host.querySelector("[data-mobile2-send]")).toBeTruthy();
  flushSync(() => root.unmount());
});
