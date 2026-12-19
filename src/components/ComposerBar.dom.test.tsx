import { afterEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { LucideIcon } from "lucide-react";
import { act, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { useComposer } from "@/hooks/useComposer";
import { setLocale, translate } from "@/lib/i18n";
import { createFakeTimers } from "@/lib/audio/fakeTimers.fixture";
import type { RuntimeImageCapability } from "@/lib/runtime/structuredContent";

import { ComposerBar, RECEIPTS_FIRST_ROW_CLOSING, RECEIPTS_FIRST_ROW_CLOSING_PHONE } from "./ComposerBar";
import { ImagePreviewStrip, type PendingImage } from "./imageAttachments";

/* A settle-on-demand FileReader: an intake's read is resolved inside the test's
   own flush, so a staged slot can be observed in its settled state. */
class QueuedReader {
  static queue: QueuedReader[] = [];
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  readAsDataURL() { QueuedReader.queue.push(this); }
  static settleAll(dataUrl: string) {
    for (const reader of QueuedReader.queue.splice(0, QueuedReader.queue.length)) {
      reader.result = dataUrl;
      reader.onload?.();
    }
  }
}

const dom = new Window();
let mobileViewport = false;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  FileReader: QueuedReader,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query) => ({
  matches: mobileViewport && query.includes("max-width"),
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

afterEach(() => {
  document.body.replaceChildren();
  QueuedReader.queue = [];
  mobileViewport = false;
  setLocale("en");
});

function Harness({ onRecover }: { onRecover?: () => void } = {}) {
  const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
  return <ComposerBar
    composer={composer}
    placeholder="Prompt"
    textareaAriaLabel="Prompt"
    imageAriaLabel="Add images"
    leftSlot={null}
    sendLabelIdle="Send"
    sendLabelRecording="Stop"
    sendIdleClassName="bg-accent"
    imageDisabled
    imageDisabledReason="Capability unavailable"
    sendDisabledReason={onRecover ? "Resolving conversation host…" : undefined}
    onSendBlockedRecover={onRecover}
  />;
}

test("the agent composer does not invoke native spelling on pasted transcripts", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<Harness />));
    expect(host.querySelector("textarea")!.getAttribute("spellcheck")).toBe("false");
  } finally {
    flushSync(() => root.unmount());
  }
});

function AdditiveVoiceHarness() {
  const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
  return (
    <ComposerBar
      composer={composer}
      placeholder="Prompt"
      textareaAriaLabel="Prompt"
      imageAriaLabel="Add images"
      leftSlot={null}
      sendLabelIdle="Send"
      sendLabelRecording="Stop"
      sendIdleClassName="bg-accent"
      voiceControl={<button type="button" data-testid="voice-call-button">Voice call</button>}
    />
  );
}

function MobileAttachmentHarness() {
  const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    composer.attachments.replace([
      { base64: "AA==", mime: "image/png", preview: "data:image/png;base64,AA==" },
      { base64: "AQ==", mime: "image/png", preview: "data:image/png;base64,AQ==" },
      { base64: "Ag==", mime: "image/png", preview: "data:image/png;base64,Ag==" },
    ]);
  }, [composer.attachments]);
  return (
    <form>
      <ComposerBar
        composer={composer}
        placeholder="Prompt"
        textareaAriaLabel="Prompt"
        imageAriaLabel="Add images"
        leftSlot={null}
        sendLabelIdle="Send"
        sendLabelRecording="Stop"
        sendIdleClassName="bg-accent"
      />
    </form>
  );
}

test("390px staged images occupy the first compact row inside the composer (#440)", async () => {
  mobileViewport = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<MobileAttachmentHarness />));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const form = host.querySelector("form")!;
  const tray = form.querySelector('[data-testid="attachment-tray"]') as HTMLElement | null;
  const inputSurface = form.querySelector("textarea")!.parentElement!;
  expect(tray).not.toBeNull();
  expect(tray!.className).toContain("overflow-x-auto");
  expect(tray!.className).toContain("max-h-16");
  /* Still the first bounded row above the input, now as a surface of the
     composer's accessory region — one budget and one scrollport for everything
     above the field (#1629), rather than a sibling of the form with a bound of
     its own. */
  const region = form.querySelector('[data-testid="composer-accessories"]') as HTMLElement;
  const unit = form.querySelector('[data-testid="composer-input-unit"]') as HTMLElement;
  expect(region.contains(tray!)).toBe(true);
  expect(unit.contains(inputSurface)).toBe(true);
  const rows = [...form.children];
  expect(rows.indexOf(region)).toBeLessThan(rows.indexOf(unit));
  expect(tray!.querySelectorAll('[data-testid="attachment-tile"]')).toHaveLength(3);
  expect(tray!.querySelectorAll('button[aria-label^="Remove image"]')).toHaveLength(3);

  flushSync(() => root.unmount());
});

test("an unavailable image capability leaves paste, drop and the picker agreeing: the image stages and Send blocks with the reason", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<Harness />));

  /* This composer has no by-path road for a general file, so its picker stays
     closed with the reason — the images-only surfaces are unchanged (#1224). */
  const picker = host.querySelector('button[aria-label="Add images"]') as HTMLButtonElement;
  expect(picker.disabled).toBe(true);
  expect(picker.title).toBe("Capability unavailable");
  const textarea = host.querySelector("textarea")!;
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, {
    onPaste(event: unknown): void;
    onDragOver(event: unknown): void;
    onDrop(event: unknown): void;
  }>)[propsKey]!;
  let pastePrevented = false;
  let dragOverPrevented = false;
  let dropPrevented = false;
  flushSync(() => props.onPaste({
    clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => ({ name: "pasted.png", type: "image/png", size: 12 }) }] },
    preventDefault: () => { pastePrevented = true; },
  }));
  const dragTransfer = { items: [{ kind: "file", type: "image/png" }], dropEffect: "" };
  flushSync(() => props.onDragOver({
    dataTransfer: dragTransfer,
    preventDefault: () => { dragOverPrevented = true; },
  }));
  flushSync(() => props.onDrop({
    dataTransfer: { files: [{ name: "dropped.png", type: "image/png", size: 12 }] },
    preventDefault: () => { dropPrevented = true; },
    stopPropagation: () => {},
  }));
  flushSync(() => QueuedReader.settleAll("data:image/png;base64,cmVhZHk="));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(pastePrevented).toBe(true);
  expect(dragOverPrevented).toBe(true);
  /* The drag is claimed whatever it carries: waving it away with a rejection
     cursor is a file the browser never delivers, explained by nothing but a
     pointer — and it made a drop behave unlike the picker, which stages the
     same image and lets the send-time gate speak (#1224 round-2 finding 3). */
  expect(dragTransfer.dropEffect).toBe("copy");
  expect(dropPrevented).toBe(true);

  /* Both intakes staged, visibly, and the send-time gate is what refuses. */
  const tiles = Array.from(host.querySelectorAll('[data-testid="attachment-tile"]'));
  expect(tiles).toHaveLength(2);
  expect(tiles.map((tile) => tile.getAttribute("data-status"))).toEqual(["ready", "ready"]);
  const send = host.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  expect(host.textContent).toContain("Capability unavailable");
  flushSync(() => root.unmount());
});

test("continuous voice is additive and preserves the original dictation input", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<AdditiveVoiceHarness />));

  expect(host.querySelector('[data-testid="voice-call-button"]')).toBeTruthy();
  const dictation = host.querySelector('button[aria-label="Dictate"]') as HTMLButtonElement | null;
  expect(dictation).toBeTruthy();
  expect(dictation?.disabled).toBe(false);
  flushSync(() => root.unmount());
});

test("an enabled image dragover is claimed so the drop delivers the files exactly once", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const delivered: File[][] = [];
  const composerHarness = () => {
    function EnabledHarness() {
      const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
      return <ComposerBar
        composer={composer}
        placeholder="Prompt"
        textareaAriaLabel="Prompt"
        imageAriaLabel="Add images"
        leftSlot={null}
        sendLabelIdle="Send"
        sendLabelRecording="Stop"
        sendIdleClassName="bg-accent"
        onAttachFiles={(files) => { delivered.push(files); }}
      />;
    }
    return <EnabledHarness />;
  };
  flushSync(() => root.render(composerHarness()));

  const textarea = host.querySelector("textarea")!;
  const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, {
    onDragOver(event: unknown): void;
    onDrop(event: unknown): void;
  }>)[propsKey]!;

  /* The enabled image dragover must be cancelled — otherwise the browser
     never fires the drop and navigates to the image instead. */
  const imageDrag = { items: [{ kind: "file", type: "image/png" }], dropEffect: "" };
  let dragOverPrevented = false;
  props.onDragOver({
    dataTransfer: imageDrag,
    preventDefault: () => { dragOverPrevented = true; },
  });
  expect(dragOverPrevented).toBe(true);
  expect(imageDrag.dropEffect).toBe("copy");

  /* The drop consumes the event (no parent double-handling) and delivers the
     image files exactly once. */
  const imageFile = { name: "shot.png", type: "image/png" } as File;
  const notesFile = { name: "notes.txt", type: "text/plain" } as File;
  let dropPrevented = false;
  let dropStopped = false;
  props.onDrop({
    dataTransfer: { files: [imageFile, notesFile] },
    preventDefault: () => { dropPrevented = true; },
    stopPropagation: () => { dropStopped = true; },
  });
  expect(dropPrevented).toBe(true);
  expect(dropStopped).toBe(true);
  /* #1224: the document rides along instead of being filtered out of the batch
     on its way to the handler — a silent discard is the defect, not the rule. */
  expect(delivered).toEqual([[imageFile, notesFile]]);

  /* A dragged FILE of any type is claimed too, so the drop affordance appears
     for a PDF or a log and the browser never navigates to it (#1224). */
  const documentDrag = { items: [{ kind: "file", type: "application/pdf" }], dropEffect: "" };
  let documentDragPrevented = false;
  props.onDragOver({
    dataTransfer: documentDrag,
    preventDefault: () => { documentDragPrevented = true; },
  });
  expect(documentDragPrevented).toBe(true);
  expect(documentDrag.dropEffect).toBe("copy");

  /* Dragged TEXT is not a file and keeps its default behavior end to end. */
  let textDragPrevented = false;
  props.onDragOver({
    dataTransfer: { items: [{ kind: "string", type: "text/plain" }], dropEffect: "" },
    preventDefault: () => { textDragPrevented = true; },
  });
  let textDropPrevented = false;
  props.onDrop({
    dataTransfer: { files: [] },
    preventDefault: () => { textDropPrevented = true; },
    stopPropagation: () => {},
  });
  expect(textDragPrevented).toBe(false);
  expect(textDropPrevented).toBe(false);
  expect(delivered).toHaveLength(1);
  flushSync(() => root.unmount());
});

const LIMIT_CAPABILITY: RuntimeImageCapability = {
  supported: true,
  reason: null,
  formats: ["image/png"],
  maxImages: 2,
  maxRawBytesPerImage: 3,
  maxEncodedBytesPerRequest: 8,
};

function LimitHarness({
  images,
  onSubmit,
  capability = LIMIT_CAPABILITY,
}: {
  images: PendingImage[];
  onSubmit: () => void;
  capability?: RuntimeImageCapability;
}) {
  const composer = useComposer({
    initialText: () => "",
    persistText: () => {},
    submit: () => {
      if (composer.attachments.validate()) onSubmit();
    },
    imageCapability: capability,
  });
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    composer.attachments.replace(images);
  }, [composer.attachments, images]);
  return <form onSubmit={(event) => { event.preventDefault(); void composer.submit(); }}>
    <ComposerBar
      composer={composer}
      placeholder="Prompt"
      textareaAriaLabel="Prompt"
      imageAriaLabel="Add images"
      leftSlot={null}
      sendLabelIdle="Send"
      sendLabelRecording="Stop"
      sendIdleClassName="bg-accent"
    />
  </form>;
}

test("structured attachment restoration and submit accept the exact count and encoded boundary", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let submits = 0;
  const images: PendingImage[] = [
    { base64: "AAAA", mime: "image/png", preview: "data:image/png;base64,AAAA" },
    { base64: "AQID", mime: "image/png", preview: "data:image/png;base64,AQID" },
  ];
  flushSync(() => root.render(<LimitHarness images={images} onSubmit={() => { submits += 1; }} />));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const send = host.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  flushSync(() => send.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event));
  expect(submits).toBe(1);
  flushSync(() => root.unmount());
});

test("structured attachment restoration rejects an over-count batch before submit", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let submits = 0;
  const images = Array.from({ length: 3 }, (_, index): PendingImage => ({
    base64: "AA==",
    mime: "image/png",
    preview: `data:image/png;base64,${index}`,
  }));
  flushSync(() => root.render(<LimitHarness images={images} onSubmit={() => { submits += 1; }} />));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const send = host.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  expect(host.textContent).toContain("Up to 2 images");
  flushSync(() => send.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event));
  expect(submits).toBe(0);
  flushSync(() => root.unmount());
});

test("structured picker, paste, and drop reject an over-count batch before submit", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let submits = 0;
  flushSync(() => root.render(<LimitHarness images={[]} onSubmit={() => { submits += 1; }} />));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const files = Array.from({ length: 3 }, (_, index) => ({
    name: `image-${index}.png`,
    type: "image/png",
    size: 1,
  })) as File[];
  const textarea = host.querySelector("textarea")!;
  const textareaPropsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"))!;
  const textareaProps = (textarea as unknown as Record<string, {
    onPaste(event: unknown): void;
    onDrop(event: unknown): void;
  }>)[textareaPropsKey]!;

  flushSync(() => textareaProps.onPaste({
    clipboardData: { items: files.map((file) => ({ type: file.type, getAsFile: () => file })) },
    preventDefault() {},
  }));
  expect(host.textContent).toContain("Up to 2 images");
  flushSync(() => textareaProps.onDrop({ dataTransfer: { files }, preventDefault() {}, stopPropagation() {} }));
  expect(host.textContent).toContain("Up to 2 images");

  const picker = host.querySelector('input[type="file"]')!;
  const pickerPropsKey = Object.keys(picker).find((key) => key.startsWith("__reactProps$"))!;
  const pickerProps = (picker as unknown as Record<string, { onChange(event: unknown): void }>)[pickerPropsKey]!;
  flushSync(() => pickerProps.onChange({ target: { files, value: "selected" } }));
  expect(host.textContent).toContain("Up to 2 images");
  expect((host.querySelector('button[aria-label="Send"]') as HTMLButtonElement).disabled).toBe(true);
  expect(submits).toBe(0);
  flushSync(() => root.unmount());
});

test("structured restoration enforces raw and aggregate byte ceilings", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const rawCapability = { ...LIMIT_CAPABILITY, maxImages: 3, maxEncodedBytesPerRequest: 20 };
  flushSync(() => root.render(<LimitHarness
    images={[{ base64: "AAAAAA==", mime: "image/png", preview: "raw-over" }]}
    capability={rawCapability}
    onSubmit={() => {}}
  />));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.textContent).toContain("Image exceeds this host's");
  flushSync(() => root.unmount());

  const aggregateHost = document.createElement("div");
  document.body.append(aggregateHost);
  const aggregateRoot = createRoot(aggregateHost);
  const aggregateCapability = { ...LIMIT_CAPABILITY, maxImages: 3, maxEncodedBytesPerRequest: 7 };
  flushSync(() => aggregateRoot.render(<LimitHarness
    images={[
      { base64: "AAAA", mime: "image/png", preview: "aggregate-one" },
      { base64: "AQID", mime: "image/png", preview: "aggregate-two" },
    ]}
    capability={aggregateCapability}
    onSubmit={() => {}}
  />));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(aggregateHost.textContent).toContain("request limit");
  flushSync(() => aggregateRoot.unmount());
});

test("structured limit feedback is available in English and Ukrainian", () => {
  expect(translate("en", "img.tooManyStructured", { max: 2 })).toBe("Up to 2 images can be sent at once");
  expect(translate("uk", "img.tooManyStructured", { max: 2 })).toBe("За один раз можна надіслати до 2 картинок");
  expect(translate("en", "img.structuredAggregateTooLarge", { max: 24 })).toContain("24 MB request limit");
  expect(translate("uk", "img.structuredAggregateTooLarge", { max: 24 })).toContain("24 МБ");
});

test("attachment preview copy remains accurate for structured and tmux delivery in both locales", () => {
  const attachment = {
    id: "att-copy",
    status: "ready" as const,
    name: "shot.png",
    mime: "image/png",
    preview: "data:image/png;base64,AA==",
    base64: "AA==",
    file: new dom.File([new Uint8Array([0])], "shot.png", { type: "image/png" }) as unknown as File,
    ownsPreview: false,
    kind: "image" as const,
  };
  for (const [locale, expected] of [["en", "attached to the message"], ["uk", "додано до повідомлення"]] as const) {
    setLocale(locale);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(<ImagePreviewStrip attachments={[attachment]} onRemove={() => {}} onRetry={() => {}} onClearAll={() => {}} />));
    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toContain("file paths");
    expect(host.textContent).not.toContain("шляхами до файлів");
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("desktop blocked-send recovery keeps its compact control and invokes recovery once", () => {
  let recovered = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<Harness onRecover={() => { recovered += 1; }} />));
  const reason = host.querySelector('[data-testid="composer-send-blocked"]')!;
  const recover = reason.querySelector("button") as HTMLButtonElement;
  expect(reason.textContent).toContain("Resolving conversation host…");
  expect(recover.textContent).toBe("Re-check");
  expect(recover.type).toBe("button");
  expect(recover.className).toContain("min-h-8");
  expect(recover.className).not.toContain("min-h-11");
  expect(recover.className).not.toContain("min-w-11");
  expect(recover.className).toContain("bg-card");
  expect(recover.children).toHaveLength(0);
  flushSync(() => recover.click());
  expect(recovered).toBe(1);
  flushSync(() => root.unmount());
});

function ReceiptsHarness({ minHeight, hidden = false, refuse = false }: { minHeight?: number | null; hidden?: boolean; refuse?: boolean }) {
  const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
  const refused = refuse ? { ...composer, status: { kind: "err" as const, text: "Refused for a reason" } } : composer;
  return <ComposerBar
    composer={refused}
    placeholder="Prompt"
    textareaAriaLabel="Prompt"
    imageAriaLabel="Add images"
    leftSlot={null}
    sendLabelIdle="Send"
    sendLabelRecording="Stop"
    sendIdleClassName="bg-accent"
    receipts={<span>receipt rows</span>}
    receiptsHidden={hidden}
    receiptsMinHeight={minHeight}
    sendDisabledReason={refuse ? "Not now" : undefined}
  />;
}

test("the open receipts list keeps the height its first row asked for; closed or unasked it keeps the region's equal share", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const wrapper = () => host.querySelector<HTMLElement>('[data-testid="composer-receipts"]')!;
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} />));
  expect(wrapper().style.minHeight).toBe("142px");
  /* Only that surface asks: every other child of the region still yields. */
  expect(host.querySelector('[data-testid="composer-accessories"]')!.className).toContain("[&>*]:min-h-0");
  const region = () => host.querySelector('[data-testid="composer-accessories"]')!.className;
  /* The desktop pane keeps the region's equal shares. */
  expect(region()).not.toContain("native-queue-panel");
  flushSync(() => root.render(<ReceiptsHarness minHeight={null} />));
  expect(wrapper().style.minHeight).toBe("");
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} hidden />));
  expect(wrapper().style.minHeight).toBe("");
  flushSync(() => root.unmount());
});

test("on the phone the open list's room is paid for by the queue panel down to a floor that goes with the room; the staged strip never yields below its tiles", () => {
  mobileViewport = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const region = () => host.querySelector('[data-testid="composer-accessories"]')!.className;
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} />));
  /* The queue panel keeps its header line, the strip its row of tiles. */
  expect(region()).toContain("[&>[data-testid=native-queue-panel]]:min-h-[1.625rem]");
  expect(region()).toContain("[&>[data-testid=attachment-tray]]:min-h-16");
  /* The list's own floor keeps the first row's controls whole and 4 px of the
     card's closing under them (the desktop keeps the full 11), so the three
     floors in a 390 x 844 region leave its closing frame inside it. */
  const wrapper = () => host.querySelector<HTMLElement>('[data-testid="composer-receipts"]')!;
  expect(wrapper().style.minHeight).toBe(`${142 - RECEIPTS_FIRST_ROW_CLOSING + RECEIPTS_FIRST_ROW_CLOSING_PHONE}px`);
  flushSync(() => root.render(<ReceiptsHarness minHeight={null} />));
  expect(region()).not.toContain("native-queue-panel");
  /* A strip squeezed below its row of tiles shows a sliver of each picture
     and no remove control, so its floor does not depend on the list. */
  expect(region()).toContain("[&>[data-testid=attachment-tray]]:min-h-16");
  expect(wrapper().style.minHeight).toBe("");
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} hidden />));
  expect(region()).not.toContain("native-queue-panel");
  expect(wrapper().style.minHeight).toBe("");
  flushSync(() => root.unmount());
});

test("on the desktop pane a line below the field gives the queue panel a floor of its own while the list is open, and only then", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const region = () => host.querySelector('[data-testid="composer-accessories"]')!.className;
  /* No line below the field: the equal shares stay as they were. */
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} />));
  expect(region()).not.toContain("native-queue-panel");
  /* A refusal is drawn: the panel keeps at least its header line (the
     region's height, zero here, cannot hold its row's controls as well). */
  flushSync(() => root.render(<ReceiptsHarness minHeight={142} refuse />));
  expect(region()).toContain("[&>[data-testid=native-queue-panel]]:min-h-[1.625rem]");
  expect(region()).toContain("[&>[data-testid=native-queue-panel]]:max-h-[1.625rem]");
  expect(region()).not.toContain("[&>[data-testid=native-queue-panel]]:min-h-14");
  /* The list closed: the floor goes with the room. */
  flushSync(() => root.render(<ReceiptsHarness minHeight={null} refuse />));
  expect(region()).not.toContain("native-queue-panel");
  flushSync(() => root.unmount());
});

test("a refusal and a blocked-send reason never shrink out of the bounded form", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<ReceiptsHarness refuse />));
  expect(host.querySelector('[data-testid="composer-status"]')!.className).toContain("shrink-0");
  expect(host.querySelector('[data-testid="composer-send-blocked"]')!.className).toContain("shrink-0");
  flushSync(() => root.unmount());
});

test("Send options has a visible keyboard and pointer opener without submitting", () => {
  let selected = 0;
  function MenuHarness() {
    const composer = useComposer({ initialText: () => "context", persistText: () => {}, submit: () => { throw new Error("unexpected send"); } });
    return <ComposerBar composer={composer} placeholder="Prompt" textareaAriaLabel="Prompt"
      imageAriaLabel="Attach" leftSlot={null} sendLabelIdle="Send" sendLabelRecording="Stop"
      sendIdleClassName="bg-accent" sendMenuLabel="Send options"
      sendMenuActions={[{ id: "inject", label: "Add to context", onSelect: () => { selected++; } }]} />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(<MenuHarness />));
  const opener = container.querySelector<HTMLButtonElement>('button[aria-label="Send options"]');
  expect(opener).not.toBeNull();
  expect(opener!.type).toBe("button");
  expect(opener!.getAttribute("aria-haspopup")).toBe("menu");
  flushSync(() => opener!.click());
  expect(opener!.getAttribute("aria-expanded")).toBe("true");
  const item = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  expect(item.textContent).toContain("Add to context");
  flushSync(() => item.click());
  expect(selected).toBe(1);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  flushSync(() => root.unmount());
});

test("Send with nothing to send swallows its click, and its hint still closes on it", async () => {
  let reachedAbove = false;
  function MenuHarness() {
    const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => { throw new Error("unexpected send"); } });
    return <div onClick={() => { reachedAbove = true; }}>
      <ComposerBar composer={composer} placeholder="Prompt" textareaAriaLabel="Prompt"
        imageAriaLabel="Attach" leftSlot={null} sendLabelIdle="Send" sendLabelRecording="Stop"
        sendIdleClassName="bg-accent" sendMenuLabel="Send options"
        sendMenuActions={[{ id: "inject", label: "Add to context", onSelect: () => {} }]} />
    </div>;
  }
  const hints = () => [...document.querySelectorAll('[role="tooltip"]')].map((node) => node.textContent);
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  const timers = createFakeTimers(0);
  const timeout = spyOn(dom, "setTimeout").mockImplementation((callback, delay = 0, ...args) =>
    timers.schedule(() => callback(...args), delay) as ReturnType<typeof dom.setTimeout>);
  const clearTimeout = spyOn(dom, "clearTimeout").mockImplementation((id) => timers.cancel(id));
  const settle = () => act(async () => { timers.advance(200); });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MenuHarness />); });
    const sendButton = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    /* The send menu keeps the control enabled; it only says it cannot send. */
    expect(sendButton.disabled).toBe(false);
    expect(sendButton.getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      for (const type of ["pointerover", "pointermove"]) sendButton.dispatchEvent(new dom.Event(type, { bubbles: true }) as unknown as Event);
    });
    await settle();
    expect(hints()).toEqual(["Send"]);

    /* The control stops the click's propagation; the pointer stays on it. */
    await act(async () => { sendButton.click(); });
    await settle();
    expect(reachedAbove).toBe(false);
    expect(hints()).toEqual([]);

    /* Leaving and arriving anew shows it again. */
    await act(async () => {
      sendButton.dispatchEvent(new dom.Event("pointerout", { bubbles: true }) as unknown as Event);
      for (const type of ["pointerover", "pointermove"]) sendButton.dispatchEvent(new dom.Event(type, { bubbles: true }) as unknown as Event);
    });
    await settle();
    expect(hints()).toEqual(["Send"]);
  } finally {
    try { await act(async () => { root.unmount(); }); }
    finally {
      timeout.mockRestore();
      clearTimeout.mockRestore();
      if (previousActEnvironment === undefined) delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
      else actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    }
  }
});

test("a checked send-menu action is a checkbox that leaves the menu open, and a plain one still closes it", () => {
  let auto = true;
  let plain = 0;
  function MenuHarness() {
    const composer = useComposer({ initialText: () => "context", persistText: () => {}, submit: () => {} });
    return <ComposerBar composer={composer} placeholder="Prompt" textareaAriaLabel="Prompt"
      imageAriaLabel="Attach" leftSlot={null} sendLabelIdle="Send" sendLabelRecording="Stop"
      sendIdleClassName="bg-accent" sendMenuLabel="Send options"
      sendMenuActions={[
        { id: "auto", label: "Switch with the agent's turn", checked: auto, onSelect: () => { auto = !auto; } },
        { id: "plain", label: "Add to context", onSelect: () => { plain++; } },
      ]} />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(<MenuHarness />));
  flushSync(() => container.querySelector<HTMLButtonElement>('button[aria-label="Send options"]')!.click());

  const box = document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!;
  expect(box).not.toBeNull();
  expect(box.getAttribute("aria-checked")).toBe("true");
  expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1);
  flushSync(() => box.click());
  expect(auto).toBe(false);
  expect(document.querySelector('[role="menu"]')).not.toBeNull();

  flushSync(() => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
  expect(plain).toBe(1);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  flushSync(() => root.unmount());
});

const CustomGlyph = ((props: { className?: string }) => <svg data-glyph="custom" className={props.className} />) as unknown as LucideIcon;

test("the send control takes its glyph from sendIcon, and the input box carries the mode", () => {
  function ModeHarness({ mode }: { mode?: "context" }) {
    const composer = useComposer({ initialText: () => "", persistText: () => {}, submit: () => {} });
    return <ComposerBar composer={composer} placeholder="Prompt" textareaAriaLabel="Prompt"
      imageAriaLabel="Attach" leftSlot={null} sendLabelIdle="Send" sendLabelRecording="Stop"
      sendIdleClassName="bg-accent" sendMenuLabel="Send options" mode={mode}
      sendIcon={mode === "context" ? CustomGlyph : undefined} />;
  }
  for (const mobile of [false, true]) {
    mobileViewport = mobile;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() => root.render(<ModeHarness />));
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
    expect(container.querySelector('[data-glyph="custom"]')).toBeNull();
    expect(container.querySelector("[data-composer-send]")!.hasAttribute("data-composer-send-tone")).toBe(false);
    flushSync(() => root.render(<ModeHarness mode="context" />));
    expect(container.querySelector("[data-composer-send]")!.getAttribute("data-composer-send-tone")).toBe("info");
    const box = container.querySelector("[data-composer-mode]")!;
    expect(box.getAttribute("data-composer-mode")).toBe("context");
    expect(box.className).toContain("border-dashed");
    expect(container.querySelector('[data-glyph="custom"]')).not.toBeNull();
    flushSync(() => root.unmount());
    container.remove();
  }
});
