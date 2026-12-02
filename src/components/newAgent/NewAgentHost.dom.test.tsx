import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { FileEntry } from "@/lib/types";

/*
 * «New agent» of the sidebar (docs/design/new-agent-window, variant 2): where
 * the launch starts, what a closed window keeps, and what a second press opens.
 * The launch form is the product's own; the conversation after it is
 * `BranchPane`, recorded here by its file, and the browser driver draws it.
 */

const dom = new Window({ url: "http://localhost/" });
let narrow = false;
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: narrow && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
});
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, location: dom.location,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLSelectElement: dom.HTMLSelectElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, MutationObserver: dom.MutationObserver,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => dom.setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: number) => dom.clearTimeout(id as never),
  IS_REACT_ACT_ENVIRONMENT: true,
});

mock.module("@/components/BranchPane", () => ({
  BranchPane: ({ file, chrome }: { file: FileEntry; chrome?: { header: unknown } }) => <section data-fake-pane={file.conversationId}>{chrome?.header as never}<textarea /></section>,
}));

const { NewAgentHost } = await import("./NewAgentHost");
type Handle = import("./NewAgentHost").NewAgentHandle;
const { READER_STORAGE_PREFIX, ReaderMemory } = await import("@/components/kanban/readerMemory");
const { getMobileNav, topScreen, useMobileNav } = await import("@/components/mobile/mobileNav");
const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
const { setLocale } = await import("@/lib/i18n");

const IMAGES = { supported: true, reason: null, formats: ["image/png"], maxImages: 2, maxRawBytesPerImage: 3, maxEncodedBytesPerRequest: 8 };
const HOME = { project: "dir-home", displayName: "home-demo" };
let home: typeof HOME | null = HOME;
const launches: Record<string, unknown>[] = [];
/** Each POST /api/spawn waits for the test to answer it. */
const answers: ((response: { status: number; body: unknown }) => void)[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  home = HOME;
  narrow = false;
  launches.length = 0;
  answers.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/spawn" && init?.method === "POST") {
      launches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const { status, body } = await new Promise<{ status: number; body: unknown }>((resolve) => answers.push(resolve));
      return Response.json(body, { status });
    }
    if (url.startsWith("/api/spawn?")) return Response.json({ dirs: [], cwd: null, home, spawnTransport: "structured", imageInput: { claude: IMAGES, codex: IMAGES } });
    if (url === "/api/accounts") return Response.json({ claude: { active: "main", accounts: [] }, codex: { active: "main", accounts: [] } });
    return Response.json({});
  }) as typeof fetch;
});
const launched = (n: number) => ({ status: 202, body: { ok: true, launched: true, transport: "structured", state: "path-pending", path: null, target: null, launchId: `launch-${n}`, conversationId: `conversation_${n}`, initialMessage: "queued" } });

let mounted: { root: Root; host: HTMLElement } | null = null;
const handle = createRef<Handle>();
const opened: FileEntry[] = [];
function Page({ phone }: { phone: boolean }) {
  const nav = useMobileNav();
  useEffect(() => getMobileNav().attach(), []);
  return (
    <NewAgentHost
      ref={handle} files={[]} now={1_790_000_000} phone={phone} phoneScreen={phone && topScreen(nav).kind === "new-agent"} mobileShell={null}
      projects={[{ project: "clinic-site", name: "Clinic site" }, { project: "no-folder", name: "No folder" }, { project: "dir-home", name: "home-demo" }]}
      projectName={(key) => ({ "clinic-site": "Clinic site", "no-folder": "No folder" })[key] ?? key}
      projectFolder={(key) => (key === "clinic-site" ? "/work/clinic-site" : "")}
      onPhoneLaunched={(file) => { opened.push(file); getMobileNav().back(); }}
    />
  );
}
async function mount(phone = false) {
  narrow = phone;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<Page phone={phone} />));
}
async function unmount() {
  if (!mounted) return;
  const { root, host } = mounted;
  mounted = null;
  await act(async () => root.unmount());
  host.remove();
}
afterEach(async () => {
  /* Answer what is still in flight, so no launch of one test settles inside the next. */
  await act(async () => { for (const answer of answers) answer({ status: 400, body: { error: "over" } }); });
  await unmount();
  sessionStorage.clear();
  localStorage.clear();
  opened.length = 0;
  getMobileNav().home();
  setLocale("en");
  globalThis.fetch = realFetch;
  resetFilesClientCacheForTests();
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const state = () => document.querySelector("[data-new-agent-window]")?.getAttribute("data-new-agent-window") ?? null;
const frame = () => document.querySelector("[data-agent-window-frame]");
const field = () => document.querySelector<HTMLTextAreaElement>("[data-agent-window-frame] textarea, [data-new-agent-screen] textarea")!;
const press = async () => { await act(async () => handle.current!.open()); await settle(); };
const click = async (selector: string) => { await act(async () => document.querySelector<HTMLElement>(selector)!.click()); await settle(); };
const escape = async () => { await act(async () => { field().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); }); await settle(); };
/* React's own onChange: happy-dom's input event does not reach a controlled textarea. */
const type = async (value: string) => {
  const input = field();
  const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
  await act(async () => (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[key]!.onChange({ target: { value } }));
  await settle();
};
const enter = async () => { await act(async () => { field().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event); }); await settle(); };
const answer = async (n: number, response: { status: number; body: unknown }) => { await act(async () => answers[n]!(response)); await settle(); };
const pick = async (id: string) => { await click("[data-new-agent-project-open]"); await click(`[data-menu-item="${id}"]`); };
const remembered = (project: string) => JSON.parse(localStorage.getItem(READER_STORAGE_PREFIX + project) ?? "[]") as { key: string }[];

test("the press opens one question over the page; with nothing picked Enter starts the agent in the home folder and its conversation goes on in the window", async () => {
  await mount();
  expect(frame()).toBeNull();
  await press();
  expect(state()).toBe("question");
  expect(frame()!.getAttribute("aria-label")).toBe("New agent");
  expect(frame()!.querySelectorAll("textarea")).toHaveLength(1);
  expect(frame()!.querySelector(".aw-list")).toBeNull();
  expect(document.activeElement).toBe(field());

  await type("Why does the mail not arrive?\nIt worked last week.");
  await enter();
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({ cwd: "~", prompt: "Why does the mail not arrive?\nIt worked last week." });
  expect(launches[0]).not.toHaveProperty("taskId");
  expect(state()).toBe("starting");
  expect(frame()!.querySelector("[data-open-agent] .or-name")!.textContent).toBe("Why does the mail not arrive?");
  expect(frame()!.querySelector("[data-open-agent] .or-card")!.textContent).toBe("Home folder");

  await answer(0, launched(1));
  expect(state()).toBe("agent");
  expect(frame()!.querySelector("[data-fake-pane]")!.getAttribute("data-fake-pane")).toBe("conversation_1");
  expect(frame()!.querySelector(".ch-title")!.textContent).toBe("Why does the mail not arrive?");
  expect(document.querySelector("[data-draft-pane]")).toBeNull();
});

test("a picked project gives the launch that project's folder, the list starts with the home folder and goes back to it", async () => {
  await mount();
  await press();
  await click("[data-new-agent-project-open]");
  expect([...document.querySelectorAll("[data-menu-item]")].map((row) => [row.getAttribute("data-menu-item"), row.getAttribute("aria-checked")]))
    /* The home folder's own project is the first row and is not listed twice. */
    .toEqual([["home", "true"], ["clinic-site", "false"], ["no-folder", "false"]]);
  await click('[data-menu-item="clinic-site"]');
  expect(document.querySelector("[data-new-agent-project-open]")!.getAttribute("aria-label")).toBe("The agent's project: Clinic site");
  await pick("home");
  expect(document.querySelector("[data-new-agent-project]")!.getAttribute("data-new-agent-project")).toBe("none");
  await pick("clinic-site");
  await type("Fix the booking form");
  await enter();
  expect(launches[0]).toMatchObject({ cwd: "/work/clinic-site" });
  await answer(0, launched(1));
  /* Closing the window leaves the agent open on that project's board. */
  await click("[data-agent-window-frame] [data-reader-close]");
  expect(frame()).toBeNull();
  expect(remembered("clinic-site").map((reader) => reader.key)).toEqual(["conversation_1"]);
});

test("a project whose folder is unknown starts nothing, and the home folder never stands in for it", async () => {
  await mount();
  await press();
  await pick("no-folder");
  await type("Anything");
  await enter();
  expect(launches).toHaveLength(0);
  expect(frame()!.textContent).toContain("folder");
});

test("a person who may not start an agent in the home folder has to pick a project", async () => {
  home = null;
  await mount();
  await press();
  await type("Anything");
  await enter();
  expect(launches).toHaveLength(0);
  expect(frame()!.textContent).toContain("Choose the project the agent starts in.");
  expect(document.querySelector("[data-new-agent-home-default]")).toBeNull();
  await click("[data-new-agent-project-open]");
  expect(document.querySelector('[data-menu-item="home"]')).toBeNull();
  await click('[data-menu-item="clinic-site"]');
  /* The cursor comes back to the field with its text. */
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  await enter();
  expect(launches[0]).toMatchObject({ cwd: "/work/clinic-site" });
});

test("unsent text and its project are there at the next press, after Esc and after a reload", async () => {
  await mount();
  await press();
  await pick("clinic-site");
  await type("Half a question");
  await escape();
  expect(frame()).toBeNull();
  await press();
  expect(field().value).toBe("Half a question");
  expect(document.querySelector("[data-new-agent-project]")!.getAttribute("data-new-agent-project")).toBe("clinic-site");
  await unmount();
  await mount();
  expect(frame()).toBeNull();
  await press();
  expect(field().value).toBe("Half a question");
  expect(document.querySelector("[data-new-agent-project]")!.getAttribute("data-new-agent-project")).toBe("clinic-site");
});

test("a press while the first agent works, or is still starting, opens a clean window; the first launch is sent once and stays on its board", async () => {
  await mount();
  await press();
  await type("First");
  await enter();
  await click("[data-agent-window-frame] [data-reader-close]");
  await press();
  expect([state(), field().value]).toEqual(["question", ""]);
  /* The board of that project is on screen: it takes the agent at once. */
  const board = new ReaderMemory("dir-home", localStorage);
  const stop = board.subscribe(() => {});
  await type("Second");
  await answer(0, launched(1));
  expect([state(), field().value]).toEqual(["question", "Second"]);
  expect(board.snapshot().map((reader) => reader.key)).toEqual(["conversation_1"]);
  stop();
  await enter();
  await answer(1, launched(2));
  expect(state()).toBe("agent");
  await press();
  expect([state(), field().value]).toEqual(["question", ""]);
  expect(remembered("dir-home").map((reader) => reader.key)).toEqual(["conversation_1", "conversation_2"]);
  expect(launches.map((launch) => launch.prompt)).toEqual(["First", "Second"]);
  expect(new Set(launches.map((launch) => launch.clientAttemptId)).size).toBe(2);
});

test("a refused launch gives the text back with the reason; refused with the window closed, the next press shows it", async () => {
  await mount();
  await press();
  await type("Refuse me");
  await enter();
  await answer(0, { status: 422, body: { error: "No account takes work now" } });
  expect([state(), field().value]).toEqual(["question", "Refuse me"]);
  expect(frame()!.textContent).toContain("No account takes work now");
  expect(document.activeElement).toBe(field());

  await enter();
  await click("[data-agent-window-frame] [data-reader-close]");
  await press();
  expect(field().value).toBe("");
  await type("Another");
  await answer(1, { status: 422, body: { error: "Still none" } });
  /* What is being written stays in front. */
  expect(field().value).toBe("Another");
  await escape();
  await press();
  expect(field().value).toBe("Refuse me");
  expect(frame()!.textContent).toContain("Still none");
  await escape();
});

test("on the phone the question is a screen of the stack, its projects are a sheet, and the launched conversation is handed to its own screen", async () => {
  await mount(true);
  await press();
  expect(topScreen(getMobileNav().getState()).kind).toBe("new-agent");
  expect(document.querySelector("[data-agent-window-frame]")).toBeNull();
  await click("[data-new-agent-project-open]");
  expect(getMobileNav().getState().sheet).toBe("switch");
  await click('[data-new-agent-choice="clinic-site"]');
  await type("From the phone");
  await click('[data-composer-send]');
  expect(launches[0]).toMatchObject({ cwd: "/work/clinic-site", prompt: "From the phone" });
  await answer(0, launched(7));
  expect(opened.map((file) => [file.conversationId, file.project])).toEqual([["conversation_7", "clinic-site"]]);
  expect(topScreen(getMobileNav().getState()).kind).toBe("board");
});
