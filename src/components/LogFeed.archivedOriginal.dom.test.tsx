import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { FileEntry, LogChunk } from "@/lib/types";
import { setLocale } from "@/lib/i18n";
import { emptyStore } from "@/components/runtime/runtimeModel";
import { archivedTranscriptLines } from "@/lib/search/archivedTranscript";

/**
 * A conversation whose original file is gone is read from the search index
 * (`/api/log` answers with `archived`). The feed renders those rows like any
 * other and says plainly, above them, that this is the archive's copy.
 */

const dom = new HappyWindow({ width: 1280, height: 800 });
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
});
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, {
  ResizeObserver: TestResizeObserver,
  window: dom,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  IntersectionObserver: undefined,
});

const ARCHIVED_AT = Date.parse("2026-12-19T12:00:00.000Z");
const lines = archivedTranscriptLines({
  engine: "codex",
  messages: [
    { speaker: "user", body: "Check the saffron build", timestamp: Date.parse("2026-11-02T08:00:01.000Z") / 1000, lineNumber: 2 },
    { speaker: "assistant", body: "The saffron build fails in make", timestamp: Date.parse("2026-11-02T08:00:08.000Z") / 1000, lineNumber: 7 },
  ],
});
let archived: LogChunk["archived"] | null = { archivedAt: ARCHIVED_AT };

const actualRuntimeHooks = await import("@/hooks/useRuntime");
const actualLogTail = await import("@/hooks/useLogTail");
const actualToolCues = await import("@/hooks/useToolActivityCues");
const inertRuntime = { enabled: false, connection: "offline" as const, resyncedAt: null, store: emptyStore() };
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ ...inertRuntime, lastEventAt: null }),
  useRuntime: () => inertRuntime,
  useRuntimeSession: () => null,
  useRuntimeSessionForConversation: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
}));
mock.module("@/hooks/useLogTail", () => ({
  ...actualLogTail,
  useLogTail: () => ({
    lines, linesStart: 0, size: lines.join("\n").length, loading: false, error: null, tickTime: null,
    paused: false, setPaused: () => undefined, clear: () => undefined, hasMore: false, loadingOlder: false,
    loadOlder: async () => 0, prependGen: 0, archived,
  }),
}));
mock.module("@/hooks/useToolActivityCues", () => ({ ...actualToolCues, useToolActivityCues: () => undefined }));

const { LogFeed } = await import("./LogFeed");

const roots = new Set<Root>();
beforeEach(() => {
  setLocale("en");
  archived = { archivedAt: ARCHIVED_AT };
  dom.sessionStorage.clear();
});
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots.clear();
  dom.document.body.replaceChildren();
});
afterAll(() => {
  setLocale("en");
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
  mock.module("@/hooks/useLogTail", () => actualLogTail);
  mock.module("@/hooks/useToolActivityCues", () => actualToolCues);
});

const file = {
  path: "/archive/rollout-gone.jsonl", root: "codex-sessions", name: "rollout-gone.jsonl", project: "project",
  title: "Check the saffron build", engine: "codex", kind: "session", fmt: "codex", parent: null,
  mtime: ARCHIVED_AT / 1000, size: 1, activity: "idle", proc: null, pid: null, model: null,
  pendingQuestion: null, waitingInput: null,
} as FileEntry;

function render(): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => {
    root.render(<LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => undefined} paused follow={false} setFollow={() => undefined} />);
  });
  return host as unknown as HTMLElement;
}

test("an archived conversation renders its messages under a notice that names the archive", () => {
  const host = render();
  const note = host.querySelector("[data-feed-archived]");
  expect(note?.getAttribute("role")).toBe("note");
  expect(note?.textContent).toBe("Archived copy: the original file is gone, so this conversation is read from the search index. Only user and assistant messages are kept.");
  const text = host.textContent ?? "";
  expect(text.indexOf("Check the saffron build")).toBeGreaterThan(text.indexOf("Archived copy"));
  expect(text.indexOf("The saffron build fails in make")).toBeGreaterThan(text.indexOf("Check the saffron build"));
});

test("the notice says when the oldest messages were left out, in the operator's language", () => {
  setLocale("uk");
  archived = { archivedAt: ARCHIVED_AT, truncated: true };
  const note = render().querySelector("[data-feed-archived]");
  expect(note?.textContent).toBe("Архівна копія: оригінального файлу вже немає, тож розмову прочитано з пошукового індексу. Збережено лише повідомлення користувача й асистента. Найстаріші повідомлення сюди не ввійшли, щоб копія лишалася невеликою.");
});

test("a conversation read from its original shows no archive notice", () => {
  archived = null;
  const host = render();
  expect(host.querySelector("[data-feed-archived]")).toBeNull();
  expect(host.textContent).toContain("Check the saffron build");
});
