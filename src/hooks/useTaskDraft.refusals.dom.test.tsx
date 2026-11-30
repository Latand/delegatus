import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { TaskComposer } from "@/components/tasks/TaskComposer";
import { sendTask } from "@/components/tasks/taskApi";
import { useTaskDraft, type UseTaskDraftReturn } from "@/hooks/useTaskDraft";
import { setLocale, translate } from "@/lib/i18n";
import { MAX_INBOX_IMAGE_BYTES } from "@/lib/imagePolicy";

/*
 * Issue #1224 round-3 finding 2: the task composer re-lost what the pane
 * composer had already learned. `ComposerBar` hands EVERY file to
 * `onAttachFiles`, and the task path wrote one `setStatus` per refused file into
 * a slot that holds exactly one message — so every refusal but the last
 * vanished unnamed, which is the silent discard this issue exists to remove.
 *
 * The fix is not a second copy of the pane composer's accumulator: both
 * composers now consume ONE refusal contract (`@/lib/attachmentIntake`), and
 * these cases pin that from the outside — through the real composer, the real
 * drop handler and the real draft. Fixtures are invented names and bytes.
 */

const dom = new Window({ url: "http://localhost/" });
const G = globalThis as Record<string, unknown>;
const DomFile = (dom as unknown as { File: typeof File }).File;

const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  File: DomFile,
  FormData: (dom as unknown as { FormData: typeof FormData }).FormData,
  Blob: (dom as unknown as { Blob: typeof Blob }).Blob,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  matchMedia: (q: string) => ({ matches: false, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
const tick = async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

/** An invented file of a declared size — the bytes never matter here, only
    whether the screen admits it and what the operator is told when it does not. */
function fileOf(name: string, type: string, size = 12): File {
  const file = new DomFile(["invented bytes"], name, { type });
  Object.defineProperty(file, "size", { value: size, configurable: true });
  return file;
}

/** What a create would have taken: the text and the stored images. */
let created: { text: string; images: string[] }[] = [];
const held: { draft: UseTaskDraftReturn | null } = { draft: null };
const current = () => held.draft!;

function Harness() {
  const draft = useTaskDraft("orbit-api", (text) => {
    created.push({ text: text ?? current().composer.textRef.current, images: current().stagedAttachments().map((att) => att.id) });
  });
  /* eslint-disable-next-line react-hooks/immutability -- test harness exposing the hook return for assertions */
  held.draft = draft;
  return (
    <form onSubmit={(event) => { event.preventDefault(); void draft.composer.submit(); }}>
      <TaskComposer draft={draft} placeholder="What needs doing?" createLabel="Create" />
    </form>
  );
}

let roots: Root[] = [];
let uploadAttempts = 0;

beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
  (dom as unknown as { matchMedia: unknown }).matchMedia = OVERRIDES.matchMedia;
});
afterAll(async () => {
  await tick();
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});
beforeEach(() => {
  dom.document.body.replaceChildren();
  roots = [];
  uploadAttempts = 0;
  created = [];
  setLocale("en");
  dom.localStorage.clear();
});
afterEach(async () => { for (const r of roots) flushSync(() => r.unmount()); roots = []; setLocale("en"); delete G.fetch; await tick(); });

function mount(): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Harness />));
  roots.push(root);
  return host as unknown as HTMLElement;
}

/** Drop files on the composer's own textarea handler — the path a real drag
    takes, including the `onAttachFiles` hand-off the task composer supplies. */
function drop(host: HTMLElement, files: File[]): void {
  const textarea = host.querySelector("textarea")!;
  const key = Object.keys(textarea).find((k) => k.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, { onDrop(event: unknown): void }>)[key]!;
  flushSync(() => props.onDrop({ dataTransfer: { files }, preventDefault() {}, stopPropagation() {} }));
}

const statusText = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('[role="status"]')).map((node) => node.textContent ?? "").join("\n");

test("round-3 finding 2: every file the task composer refuses is named, not only the last one", async () => {
  const host = mount();
  drop(host, [
    fileOf("budget.xlsx", "application/vnd.ms-excel"),
    fileOf("architecture.svg", "image/svg+xml"),
    fileOf("wallpaper.png", "image/png", MAX_INBOX_IMAGE_BYTES + 1),
  ]);
  await tick();

  /* Three refusals, one status slot. Written one at a time, only the last file
     would have a name on screen and the other two would disappear. */
  const status = statusText(host);
  expect(status).toContain("budget.xlsx");
  expect(status).toContain("architecture.svg");
  expect(status).toContain("wallpaper.png");
  /* This composer has no by-path road for a document, so it says so — the two
     files refused for the same reason are named together, once. */
  expect(status).toContain("images only");
  expect(status).toContain("too large");
});

test("round-3 finding 2: a failed upload is named beside its own place and erases no refusal before it", async () => {
  const host = mount();
  G.fetch = async () => {
    uploadAttempts += 1;
    return {
      ok: false,
      status: 503,
      json: async () => ({ error: "the attachment store is unavailable" }),
    } as unknown as Response;
  };
  try {
    drop(host, [fileOf("notes.pdf", "application/pdf"), fileOf("diagram.png", "image/png")]);
    await tick();
    await tick();
  } finally {
    delete G.fetch;
  }

  /* The upload is the one refusal that happens after the screen. It used to
     overwrite everything the screen had already said; both files are named. */
  expect(uploadAttempts).toBe(1);
  const status = statusText(host);
  expect(status).toContain("notes.pdf");
  expect(status).toContain("diagram.png");
  expect(status).toContain(translate("en", "attach.refusedUnavailable"));
});

test("an accepted image still stages as a durable ref and says nothing about refusals", async () => {
  const host = mount();
  G.fetch = async () => {
    uploadAttempts += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ attachment: { id: "att-invented", name: "diagram.png", mime: "image/png", bytes: 12, sha256: "a".repeat(64) } }),
    } as unknown as Response;
  };
  try {
    drop(host, [fileOf("diagram.png", "image/png")]);
    await tick();
    await tick();
  } finally {
    delete G.fetch;
  }

  expect(uploadAttempts).toBe(1);
  expect(statusText(host)).toBe("");
  expect(host.querySelectorAll("img")).toHaveLength(1);
});

const stored = (id: string) => ({ id, sha256: "a".repeat(64), ext: "png", mime: "image/png", bytes: 12, createdAt: "2026-01-01T00:00:00.000Z" });

/** Each upload request is held until the test answers it. */
function heldUploads() {
  const requests: { url: string; answer(status: number, body: unknown): Promise<void> }[] = [];
  G.fetch = (input: string) => new Promise((resolve) => {
    requests.push({
      url: String(input),
      async answer(status, body) {
        resolve({ ok: status < 300, status, json: async () => body } as unknown as Response);
        await tick();
        await tick();
      },
    });
  });
  return requests;
}

const sendButton = (host: HTMLElement) => host.querySelector('button[data-composer-send]') as HTMLButtonElement;
const places = (host: HTMLElement) => Array.from(host.querySelectorAll("[data-task-upload]"));
const button = (host: HTMLElement, label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

/** Every way the draft can be handed to its create. */
async function tryToCreate(host: HTMLElement): Promise<void> {
  flushSync(() => sendButton(host).click());
  flushSync(() => host.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event));
  /* Dictation's path: it calls the composer's submit itself. */
  await current().composer.submit("spoken words");
  const textarea = host.querySelector("textarea")!;
  const key = Object.keys(textarea).find((k) => k.startsWith("__reactProps$"))!;
  flushSync(() => (textarea as unknown as Record<string, { onKeyDown(event: unknown): void }>)[key]!.onKeyDown({ key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} }));
  await tick();
}

test.each(["en", "uk"] as const)("[%s] a failed upload keeps the text and the image, says why, and creates nothing until a retry stores it", async (locale) => {
  setLocale(locale);
  const requests = heldUploads();
  const host = mount();
  flushSync(() => current().composer.setText("fix the layout"));
  drop(host, [fileOf("diagram.png", "image/png")]);
  await tick();
  expect(requests[0]!.url).toBe("/api/task-attachments?project=orbit-api");

  /* On its way up: already held back, and said so. */
  expect(places(host).map((node) => node.getAttribute("data-task-upload"))).toEqual(["uploading"]);
  expect(host.textContent).toContain(translate(locale, "attach.uploadingNamed", { name: "diagram.png" }));
  expect(host.textContent).toContain(translate(locale, "img.blockedReading"));
  await tryToCreate(host);
  expect(created).toEqual([]);

  /* The server's English answer is said in the reader's language. */
  await requests[0]!.answer(403, { error: "workspace access denied", code: "workspace_forbidden" });
  expect(places(host).map((node) => node.getAttribute("data-task-upload"))).toEqual(["failed"]);
  expect(places(host)[0]!.textContent).toBe(`diagram.png: ${translate(locale, "attach.refusedAccess")}`);
  expect(host.textContent).toContain(translate(locale, "img.blockedFailed"));
  expect(sendButton(host).getAttribute("aria-disabled")).toBe("true");
  await tryToCreate(host);
  expect(created).toEqual([]);
  expect(current().composer.textRef.current).toBe("fix the layout");
  expect(places(host)).toHaveLength(1);

  flushSync(() => button(host, translate(locale, "attach.retryAria", { name: "diagram.png" }))!.click());
  await requests[1]!.answer(200, { ok: true, attachment: stored("att-retried") });
  expect(places(host)).toHaveLength(0);
  expect(host.querySelector("img")!.getAttribute("src")).toContain("&project=orbit-api");
  flushSync(() => sendButton(host).click());
  await tick();
  expect(created).toEqual([{ text: "fix the layout", images: ["att-retried"] }]);
});

test("removing a failed image is the way to create without it, and the other images stay", async () => {
  const requests = heldUploads();
  const host = mount();
  flushSync(() => current().composer.setText("fix the layout"));
  drop(host, [fileOf("first.png", "image/png"), fileOf("second.png", "image/png")]);
  await tick();
  await requests[0]!.answer(200, { ok: true, attachment: stored("att-first") });
  await requests[1]!.answer(503, {});
  await tryToCreate(host);
  expect(created).toEqual([]);

  flushSync(() => button(host, translate("en", "attach.removeAria", { name: "second.png" }))!.click());
  expect(places(host)).toHaveLength(0);
  flushSync(() => sendButton(host).click());
  await tick();
  expect(created).toEqual([{ text: "fix the layout", images: ["att-first"] }]);
});

test("an image removed while uploading never comes back", async () => {
  const requests = heldUploads();
  const host = mount();
  drop(host, [fileOf("diagram.png", "image/png")]);
  await tick();
  flushSync(() => button(host, translate("en", "attach.removeAria", { name: "diagram.png" }))!.click());
  await requests[0]!.answer(200, { ok: true, attachment: stored("att-late") });
  expect(places(host)).toHaveLength(0);
  expect(current().stagedAttachments()).toEqual([]);
});

test("closing and reopening the composer keeps saying which image is missing, and still creates nothing", async () => {
  const requests = heldUploads();
  const host = mount();
  flushSync(() => current().composer.setText("fix the layout"));
  drop(host, [fileOf("diagram.png", "image/png")]);
  await tick();
  await requests[0]!.answer(503, {});
  flushSync(() => roots.pop()!.unmount());

  const reopened = mount();
  expect(current().composer.textRef.current).toBe("fix the layout");
  expect(places(reopened)[0]!.textContent).toBe(`diagram.png: ${translate("en", "attach.notRestored")}`);
  /* Its bytes are gone, so there is nothing to retry. */
  expect(button(reopened, translate("en", "attach.retryAria", { name: "diagram.png" }))).toBeNull();
  await tryToCreate(reopened);
  expect(created).toEqual([]);
  flushSync(() => button(reopened, translate("en", "attach.removeAria", { name: "diagram.png" }))!.click());
  flushSync(() => sendButton(reopened).click());
  await tick();
  expect(created).toEqual([{ text: "fix the layout", images: [] }]);
});

/* A composer that closed with an upload on its way writes nothing of its own
   when it settles: the draft may have been edited in the reopened one. */
for (const [outcome, status, body] of [
  ["success", 200, { ok: true, attachment: stored("att-late") }],
  ["failure", 503, {}],
] as const) test.each(["while reopened", "while closed"] as const)(`a late upload ${outcome} %s keeps the current draft`, async (when) => {
  const requests = heldUploads();
  const first = mount();
  flushSync(() => current().composer.setText("fix the layout"));
  drop(first, [fileOf("diagram.png", "image/png")]);
  await tick();
  flushSync(() => roots.pop()!.unmount());

  const reopened = mount();
  flushSync(() => current().composer.setText("fix the layout and the header"));
  if (when === "while closed") flushSync(() => roots.pop()!.unmount());
  await requests[0]!.answer(status, body);
  const draft = JSON.parse(dom.localStorage.getItem("llvTaskDraft:orbit-api")!) as { text: string; attachments: { id: string }[]; unsent?: { name: string }[] };
  expect(draft.text).toBe("fix the layout and the header");
  if (when === "while reopened") {
    /* The open composer still says the picture is missing and creates nothing. */
    expect(places(reopened).map((node) => node.getAttribute("data-task-upload"))).toEqual(["failed"]);
    await tryToCreate(reopened);
    expect(created).toEqual([]);
    expect(current().composer.textRef.current).toBe("fix the layout and the header");
    return;
  }
  const next = mount();
  expect(current().composer.textRef.current).toBe("fix the layout and the header");
  expect(current().stagedAttachments().map((att) => att.id)).toEqual(outcome === "success" ? ["att-late"] : []);
  expect(places(next)).toHaveLength(outcome === "success" ? 0 : 1);
});

test("a late upload of a picture the reopened draft removed never comes back", async () => {
  const requests = heldUploads();
  const first = mount();
  drop(first, [fileOf("diagram.png", "image/png")]);
  await tick();
  flushSync(() => roots.pop()!.unmount());
  const reopened = mount();
  flushSync(() => current().composer.setText("without the picture"));
  flushSync(() => button(reopened, translate("en", "attach.removeAria", { name: "diagram.png" }))!.click());
  flushSync(() => roots.pop()!.unmount());
  await requests[0]!.answer(200, { ok: true, attachment: stored("att-late") });
  mount();
  expect(current().composer.textRef.current).toBe("without the picture");
  expect(current().stagedAttachments()).toEqual([]);
});

test.each(["en", "uk"] as const)("[%s] a task send refused for another person's image says so in the reader's language", async (locale) => {
  setLocale(locale);
  G.window = dom;
  G.fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: "this task has an image someone else uploaded", code: "attachment_not_yours" }) } as unknown as Response);
  expect(await sendTask("task-fixture", ["/fixture/session.jsonl"])).toEqual({ error: translate(locale, "tasks.sendImageNotYours") });
});
