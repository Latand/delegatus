import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { emptyStore } from "@/components/runtime/runtimeModel";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";
import type { BoardTask } from "@/lib/tasks/types";
import { buildBranchGroups } from "@/components/projectModel";
import { setLocale, translate } from "@/lib/i18n";

/*
 * The phone's CONVERSATION SCREEN (docs/design/mobile-v2/README.md §3.2, §3.3,
 * §4.2; issue #1439 lane 3), on the real component inside the real shell.
 *
 * What the screen replaced: a 56 px strip carrying the pinned seat, a scroller
 * of engine-labelled chips ("Claude · Claude · Claude"), the pipeline hop chips
 * and a right cluster of map and task buttons — and, under it, a pane header
 * with five to six 44 px controls that left the title one to four characters.
 *
 * What must hold in its place:
 *  - the bar carries the title on one line and a meta line under it whose state
 *    phrase never truncates, with `stage k/n` only while this conversation is
 *    the stage its pipeline is on;
 *  - the title cell is the switcher, and a row REPLACES the top of the stack,
 *    so ‹ still leaves the way the operator came in;
 *  - a swipe across the bar walks the switcher's order and bumps at its ends;
 *  - ‹ from a stage conversation returns to the pipeline it came from.
 */

const actualRuntimeHooks = await import("@/hooks/useRuntime");
const actualLogTail = await import("@/hooks/useLogTail");
const liveRuntime = { enabled: false, connection: "live" as const, resyncedAt: null, store: emptyStore() };
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ ...liveRuntime, lastEventAt: null }),
  useRuntimeSelector: (selector: (state: unknown) => unknown) => selector({ ...liveRuntime, lastEventAt: null }),
  useRuntime: () => liveRuntime,
  useRuntimeSession: () => null,
  useRuntimeSessionByArtifact: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
}));
mock.module("@/hooks/useLogTail", () => ({
  useLogTail: () => ({
    lines: [], linesStart: 0, size: 0, loading: false, error: null, tickTime: null,
    paused: false, setPaused: () => undefined, clear: () => undefined,
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }),
}));

const { MobileFocusView, ChatBarTitle, BUMP_MS } = await import("./MobileFocusView");
const { resetOrchestratorSeatCacheForTests } = await import("../orchestrator/useOrchestratorSeat");
const { resetConversationEntriesForTests } = await import("../orchestrator/useSeatFile");
const { resetOrchestratorIncumbentCacheForTests } = await import("../orchestrator/useOrchestratorIncumbent");
import type { MobileNav, MobileNavHost } from "./mobileNav";

const { MobileNavContext, createMobileNav, topScreen } = await import("./mobileNav");
const { fakeHistory } = await import("./mobileNavTestHistory");

const dom = new Window({ url: "http://localhost/#p=demo" });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  /* The phone layout: useIsMobile must answer true. */
  matchMedia: (q: string) => ({ matches: true, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  /* Every route the screen reads answers empty; the seat tests below swap
     `seatBody` for a project that has one. */
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") posts.push(url);
    if (url.startsWith("/api/conversations/entry") && entryStatus !== 200) return new Response(null, { status: entryStatus });
    const body = url.startsWith("/api/orchestrator/seat/status") ? incumbentBody
      : url.startsWith("/api/orchestrator/seat") ? seatBody
        : url.startsWith("/api/conversations/entry") ? { file: seatEntry, attention: { complete: attentionComplete } }
          : {};
    /* The seat read also reads its revision header (#4545), so the double carries headers. */
    return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
  }) as unknown as typeof fetch,
};
/** The seat's conversation, as `GET /api/conversations/entry` answers it. */
let seatEntry: FileEntry | null = null;
let entryStatus = 200;
let attentionComplete = true;
/** Everything the screen asked a route to do. */
let posts: string[] = [];
/** The project's seat, as `GET /api/orchestrator/seat` answers it. */
let seatBody: unknown = { seat: null, pending: null, exists: false };
/** Its slower status read, for the sheet's identity block. */
let incumbentBody: unknown = {};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };

beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
  (dom.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
});
afterAll(async () => {
  await settle();
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
  mock.module("@/hooks/useLogTail", () => actualLogTail);
});

let roots: Root[] = [];
let detach: (() => void) | null = null;
beforeEach(() => {
  dom.document.body.replaceChildren();
  roots = [];
  seatBody = { seat: null, pending: null, exists: false };
  incumbentBody = {};
  entryStatus = 200;
  attentionComplete = true;
  posts = [];
  resetOrchestratorSeatCacheForTests();
  resetConversationEntriesForTests();
  resetOrchestratorIncumbentCacheForTests();
});
afterEach(async () => {
  for (const r of roots) flushSync(() => r.unmount());
  roots = [];
  detach?.();
  detach = null;
  await settle();
  dom.sessionStorage.clear();
});

/** A model of the browser's same-document history, so a pop is a real pop. */
function browser(): { host: MobileNavHost; depth: () => number } {
  const history = fakeHistory("http://localhost/#p=demo");
  return { host: history.host, depth: history.length };
}

function entry(over: Partial<FileEntry> & Pick<FileEntry, "path" | "title">): FileEntry {
  return {
    root: "claude-projects", name: over.path.slice(1), project: "demo", engine: "claude", kind: "session",
    fmt: "claude", parent: null, mtime: 1_000, size: 1, activity: "idle", proc: null, pid: null,
    conversationId: null, model: "Opus", effort: "high", pendingQuestion: null, waitingInput: null,
    ...over,
  } as FileEntry;
}

const stageConversation = entry({
  path: "/implement.jsonl",
  title: "Rebuild the board status projection",
  conversationId: "conv-implement",
  activity: "live",
  mtime: 9_000,
});
const sibling = entry({ path: "/other.jsonl", title: "Fix the flaky reseat test", conversationId: "conv-other", activity: "live", mtime: 8_000 });
const blocked = entry({
  path: "/export.jsonl",
  title: "Implement the export endpoint",
  conversationId: "conv-export",
  activity: "live",
  mtime: 7_000,
  pendingQuestion: { toolUseId: "q1" } as FileEntry["pendingQuestion"],
});

const pipeline = {
  id: "p1", task: "Fast conversation switching", project: "demo", repoDir: "/r", worktreeDir: "/w",
  branch: "b", baseBranch: "main", baseRef: "a", lastPassedCommit: "a",
  stages: [
    { id: "design", kind: "run", prompt: "", next: "implement" },
    { id: "implement", kind: "run", prompt: "", next: null },
  ],
  runs: [{ stageId: "implement", attempts: [{ n: 1, state: "running", agentPath: stageConversation.path, flowId: null }] }],
  cursor: { stageId: "implement", state: "running", input: null, activatedBy: null },
  state: "running", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
  createdAt: "2026-09-01T00:00:00Z", closedAt: null,
} as unknown as Pipeline;

/** Hand-off drafts the screen asked the board for, by conversation path. */
const handoffs: string[] = [];

function mount(nav: MobileNav, files: FileEntry[], focus: string | null, pipelines: Pipeline[] = [], boardTasks: BoardTask[] = [], onOpenTask?: (task: BoardTask) => void, grouped = false, project = "demo"): void {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  flushSync(() => root.render(
    <MobileNavContext.Provider value={nav}>
      <MobileFocusView
        project={project}
        projectName={project === "demo" ? "atlas" : "Legatus"}
        groups={grouped ? buildBranchGroups(files, "demo") : []}
        manual={files}
        files={files}
        flows={[]}
        pipelines={pipelines}
        surfacePipelines={pipelines}
        tasks={boardTasks}
        onOpenTask={onOpenTask}
        drafts={[]}
        loaded
        focus={focus}
        onHandoff={(file) => handoffs.push(file.path)}
        onSelect={() => {}}
        onClose={() => {}}
        onDraftClose={() => {}}
        onDraftSpawned={() => {}}
      />
    </MobileNavContext.Provider>,
  ));
}

const barTitle = () => dom.document.querySelector("[data-mobile2-title-text]")?.textContent ?? "";
const metaState = () => dom.document.querySelector("[data-mobile2-chat-state]")?.textContent ?? "";
const bar = () => dom.document.querySelector("[data-mobile2-bar]") as unknown as HTMLElement;

function swipe(zone: HTMLElement, dx: number): void {
  const start = new dom.Event("touchstart", { bubbles: true });
  Object.assign(start, { touches: [{ clientX: 300, clientY: 200 }] });
  const end = new dom.Event("touchend", { bubbles: true });
  Object.assign(end, { touches: [], changedTouches: [{ clientX: 300 + dx, clientY: 200 }] });
  flushSync(() => { zone.dispatchEvent(start as unknown as Event); });
  flushSync(() => { zone.dispatchEvent(end as unknown as Event); });
}

test("the bar carries the title on one line and a meta line under it, with `stage k/n` on the current stage", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  const pane = () => dom.document.querySelector('[data-testid="mobile-focused-pane"]');
  const previous = G.IS_REACT_ACT_ENVIRONMENT;
  G.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => {
      mount(nav, [stageConversation], stageConversation.path, [pipeline]);
      // The title is in the first commit, before the reader and composer.
      expect(barTitle()).toBe("Rebuild the board status projection");
      expect(pane()).toBeNull();
    });
  } finally {
    G.IS_REACT_ACT_ENVIRONMENT = previous;
  }
  expect(pane()).not.toBeNull();

  expect(barTitle()).toBe("Rebuild the board status projection");
  /* The state phrase leads the meta line and is the one thing on it that survives any width, its
     leading word first (2026-08 findings 3 and 4). */
  const state = dom.document.querySelector("[data-mobile2-chat-state]") as unknown as HTMLElement;
  /* The state phrase is the last cell to yield: it ends in an ellipsis rather than leave the line. */
  expect(state.className).toContain("truncate");
  expect(state.className).toContain("text-success");
  /* The model and its reasoning tier are ONE reading (#1795); on a line too narrow they end in an
     ellipsis, so the line's edge never slices a word.
     The account is not on this line at all: at 390 px the state phrase and the
     model leave it nothing, so it rides the title line above. */
  const model = state.parentElement!.querySelector("[data-mobile2-chat-model]") as unknown as HTMLElement;
  expect(model.textContent).toContain("Opus");
  expect(model.textContent).toContain("high");
  expect(model.className).toContain("min-w-0");
  expect(model.className).toContain("truncate");
  expect(model.className).not.toContain("shrink-0");
  /* The full line is reachable when the cell ends in an ellipsis: its title carries it whole. */
  expect(model.getAttribute("title")).toContain(model.textContent!);
  expect(state.getAttribute("title")).toBe(state.textContent);
  /* The identity is one group the line wraps out whole when it has no room for its floor. */
  expect(model.parentElement!.hasAttribute("data-mobile2-chat-identity")).toBe(true);
  expect(state.parentElement!.className).toContain("flex-wrap");
  expect(state.parentElement!.querySelector("[data-mobile2-chat-account]")).toBeNull();
  const accountCell = dom.document.querySelector("[data-mobile2-chat-account]") as unknown as HTMLElement;
  /* Beside the title, which is the elastic cell there. */
  expect(accountCell.previousElementSibling?.hasAttribute("data-mobile2-title-text")).toBe(true);
  expect(accountCell.className).toContain("shrink-0");
  expect(accountCell.className).toContain("truncate");
  expect(dom.document.querySelector("[data-mobile2-chat-stage]")?.textContent).toBe("stage 2/2");
  /* The engine rides the line as a MARK, never as a word (§3.2): spelling it
     out is what made the strip read "Claude · Claude · Claude", and the model
     beside it already carries the identity the operator reads. */
  const mark = state.parentElement!.querySelector("[data-mobile2-engine]");
  expect(mark?.getAttribute("data-mobile2-engine")).toBe("claude");
  expect(mark!.getAttribute("aria-hidden")).toBe("true");
  expect(dom.document.querySelector("[data-mobile2-chat-title]")?.textContent).not.toContain("Claude");
});

test("a cloud agent wears only the cloud glyph, on the meta line, and the header keeps a local agent's lines", async () => {
  const long = {
    title: "Rebuild the board status projection and every surface that reads it, on the phone and on the desktop",
    model: "claude-sonnet-with-a-very-long-preview-model-name",
  };
  const local = entry({ path: "/long.jsonl", conversationId: "conv-long", activity: "live", mtime: 9_000, ...long });
  const cloud = entry({
    path: "cloud:p1:implement:1", conversationId: "conv-cloud", activity: "live", mtime: 9_000, ...long,
    cloudAttempt: { pipelineId: "p1", stageId: "implement", attempt: 1, runtime: "claude-cloud", accountId: null, taskUrl: null },
  } as unknown as FileEntry);
  const header = () => dom.document.querySelector("[data-mobile2-chat-title]") as unknown as HTMLElement;
  const lines = async (file: FileEntry) => {
    dom.document.body.replaceChildren();
    const nav = createMobileNav(browser().host);
    detach?.();
    detach = nav.attach();
    mount(nav, [file], file.path);
    await settle();
    return header().children.length;
  };
  try {
    for (const lang of ["en", "uk"] as const) {
      setLocale(lang);
      const name = translate(lang, "kanban.identity.inCloud");
      const localLines = await lines(local);
      expect(header().querySelector("[data-cloud-label]")).toBeNull();
      expect(await lines(cloud)).toBe(localLines);
      const glyph = header().querySelector("[data-cloud-label]") as unknown as HTMLElement;
      expect(glyph.textContent).toBe("");
      expect(glyph.querySelector("svg")).not.toBeNull();
      expect([glyph.getAttribute("role"), glyph.getAttribute("aria-label"), glyph.getAttribute("title")]).toEqual(["img", name, name]);
      /* Beside the run that wraps and truncates, on its row, and it never gives width away. */
      const run = header().querySelector("[data-mobile2-chat-state]")!.parentElement as unknown as HTMLElement;
      expect(glyph.parentElement === run.parentElement).toBe(true);
      expect(glyph.className).toContain("shrink-0");
      /* The model gives up the glyph's width, so the stage does not wrap away sooner than a local agent's. */
      expect(header().querySelector("[data-mobile2-chat-identity]")!.className).toContain("min-w-[calc(14px_-_0.5rem_+_6.5ch)]");

      /* A line that takes the meta line's place keeps the glyph beside it. */
      const host = dom.document.createElement("div");
      dom.document.body.appendChild(host);
      const root = createRoot(host as unknown as Element);
      roots.push(root);
      flushSync(() => root.render(<ChatBarTitle file={cloud} offline={false} stage={null} bump={null} taskChange="Another task" />));
      const change = host.querySelector("[data-mobile2-chat-task-change]")!;
      expect(change.parentElement!.querySelector("[data-cloud-label]")?.getAttribute("aria-label")).toBe(name);
      expect(change.parentElement!.parentElement!.hasAttribute("data-mobile2-chat-title")).toBe(true);
    }
  } finally { setLocale("en"); }
});

/* #1795: the phone had no card header to carry the account badge, so nothing
   on the phone said which account a conversation was running on — the meta
   line does now, read off the transcript path like every other surface, and it
   names the legacy home too, with the same word the runtime sheet uses. */
test("the meta line names the account the conversation runs on, managed or the legacy home", async () => {
  const managed = entry({
    path: "/state/agent-log-viewer/shared/accounts/claude/spare/projects/demo/managed.jsonl",
    title: "Rebuild the board status projection",
    conversationId: "conv-managed",
    activity: "live",
    mtime: 9_000,
  });
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [managed], managed.path);
  await settle();
  const account = dom.document.querySelector("[data-mobile2-chat-account]");
  expect(account?.textContent).toBe("@ spare");
  /* It does not yield to the state phrase or the model: it is beside the title,
     which is the cell that gives way. A very long id yields at its own cap. */
  expect((account as unknown as HTMLElement).className).toContain("shrink-0");
  expect((account as unknown as HTMLElement).className).toContain("max-w-[45%]");

  /* The legacy home is an answer too, and the sheet gives the same one. */
  dom.document.body.replaceChildren();
  const { host: second } = browser();
  const legacy = createMobileNav(second);
  detach = legacy.attach();
  mount(legacy, [stageConversation], stageConversation.path);
  await settle();
  expect(dom.document.querySelector("[data-mobile2-chat-account]")?.textContent).toBe("@ default");

  /* A conversation still starting has no transcript to read: its launch record names the account it was
     launched on, so the header does not say the legacy home between Send and the transcript. */
  dom.document.body.replaceChildren();
  const starting = entry({
    path: "spawn:launch-spare",
    title: "Rebuild the board status projection",
    conversationId: "conv-starting",
    activity: "live",
    mtime: 9_000,
    spawn: { launchId: "launch-spare", clientAttemptId: null, accountId: "spare", conversationId: "conv-starting", generation: 1, state: "starting", initialMessage: "queued", retrySafe: false, error: null },
  });
  const { host: third } = browser();
  const launching = createMobileNav(third);
  detach = launching.attach();
  mount(launching, [starting], starting.path);
  await settle();
  expect(dom.document.querySelector("[data-mobile2-chat-account]")?.textContent).toBe("@ spare");
});

/* #1846: a pick on the runtime sheet (or any account surface) names the account the next message goes to
   on the header too, in the same frame, so the conversation says it with the sheet closed. */
test("the title line says where the next message goes the moment an account is picked", async () => {
  const { setPickedAccount, resetPickedAccountsForTests } = await import("@/lib/accounts/intendedAccount");
  const managed = entry({
    path: "/state/agent-log-viewer/shared/accounts/claude/spare/projects/demo/managed.jsonl",
    title: "Rebuild the board status projection",
    conversationId: "conv-picked",
    activity: "live",
    mtime: 9_000,
  });
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [managed], managed.path);
  await settle();
  const account = () => dom.document.querySelector("[data-mobile2-chat-account]") as unknown as HTMLElement;
  expect(account().textContent).toBe("@ spare");
  flushSync(() => { setPickedAccount("conv-picked", "relief"); });
  /* The next account is laid first and the running one is drawn before it (row-reverse). */
  expect(account().textContent).toBe("→ relief@ spare");
  expect(account().getAttribute("data-mobile2-chat-account-next")).toBe("relief");
  expect(account().getAttribute("title")).toBe("runs on spare · next on relief");
  /* #1846 critique P2: while a pick waits, the account the next message goes to is the new information. It
     keeps the tag's one line and truncates only past the whole tag; the running account sits before it when
     both fit, and otherwise wraps onto a second line the one-line tag clips, so no sliver of it shows. */
  const tag = account().className;
  /* The title keeps at least 6rem beside it (critique round 4 P3): the tag stops short of it. */
  for (const rule of ["max-w-[min(64%,calc(100%-6rem-0.375rem))]", "h-[1lh]", "overflow-hidden", "flex-wrap", "flex-row-reverse"]) expect(tag).toContain(rule);
  const runs = account().querySelector("[data-mobile2-chat-account-runs]") as unknown as HTMLElement;
  const to = account().querySelector("[data-mobile2-chat-account-to]") as unknown as HTMLElement;
  expect(to.nextElementSibling).toBe(runs);
  expect(runs.className).toContain("whitespace-nowrap");
  expect(to.className).toContain("max-w-full");
  expect(to.className).toContain("truncate");
  /* Taken back: the header returns to the one account. */
  flushSync(() => { setPickedAccount("conv-picked", null); });
  expect(account().textContent).toBe("@ spare");
  resetPickedAccountsForTests();
});

test("offline is screen-level: the meta line says so instead of the last state, and drops the identity", async () => {
  mock.module("@/hooks/useRuntime", () => ({
    ...actualRuntimeHooks,
    useRuntimeBusState: () => ({ enabled: true, connection: "offline", resyncedAt: null, lastEventAt: null, store: emptyStore() }),
    useRuntimeSelector: (selector: (state: unknown) => unknown) => selector({ enabled: true, connection: "offline", resyncedAt: null, lastEventAt: null, store: emptyStore() }),
    useRuntime: () => ({ enabled: true, connection: "offline", resyncedAt: null, store: emptyStore() }),
    useRuntimeSession: () => null,
    useRuntimeSessionByArtifact: () => null,
    useRuntimeReceiptsForArtifact: () => [],
    useRuntimeFlow: () => null,
  }));
  const { MobileFocusView: Offline } = await import("./MobileFocusView");
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as Element);
  roots.push(root);
  flushSync(() => root.render(
    <MobileNavContext.Provider value={nav}>
      <Offline
        project="demo" projectName="atlas" groups={[]} manual={[stageConversation]} files={[stageConversation]}
        flows={[]} pipelines={[pipeline]} surfacePipelines={[pipeline]} tasks={[]} drafts={[]} loaded
        focus={stageConversation.path} onSelect={() => {}} onClose={() => {}} onDraftClose={() => {}} onDraftSpawned={() => {}}
      />
    </MobileNavContext.Provider>,
  ));
  await settle();

  expect(metaState()).toBe("offline · reconnecting");
  /* Nothing else shares the line: the model, the reasoning and `stage k/n` are
     not facts the phone can still vouch for while the host is gone. */
  expect(dom.document.querySelector("[data-mobile2-chat-stage]")).toBeNull();
  expect(dom.document.querySelector("[data-mobile2-chat-title]")?.textContent).not.toContain("Opus");

  mock.module("@/hooks/useRuntime", () => ({
    ...actualRuntimeHooks,
    useRuntimeBusState: () => ({ ...liveRuntime, lastEventAt: null }),
    useRuntimeSelector: (selector: (state: unknown) => unknown) => selector({ ...liveRuntime, lastEventAt: null }),
    useRuntime: () => liveRuntime,
    useRuntimeSession: () => null,
    useRuntimeSessionByArtifact: () => null,
    useRuntimeReceiptsForArtifact: () => [],
    useRuntimeFlow: () => null,
  }));
});

test("the title cell is the switcher, its sections are the board's, and a row REPLACES the top of the stack", async () => {
  const model = browser();
  const nav = createMobileNav(model.host);
  detach = nav.attach();
  mount(nav, [stageConversation, sibling, blocked], stageConversation.path);
  await settle();

  const cell = dom.document.querySelector('[data-mobile2-open="switch"]') as unknown as HTMLButtonElement;
  expect(cell).not.toBeNull();
  flushSync(() => cell.click());
  await settle();
  const sheet = dom.document.querySelector('[data-mobile2-sheet="switch"]') as unknown as HTMLElement;
  expect(sheet).not.toBeNull();
  /* The switcher mirrors the board: the blocked conversation is under Needs
     you, the running ones under Working, and Needs you comes first. */
  const sections = [...sheet.querySelectorAll("[data-mobile2-section]")].map((row) => row.getAttribute("data-mobile2-section"));
  expect(sections).toEqual(["needs", "working", "working"]);
  /* The current one is checked, and only it. */
  const current = [...sheet.querySelectorAll("[data-mobile2-conversation]")].filter((row) => row.getAttribute("aria-current") === "true");
  expect(current.map((row) => row.getAttribute("data-mobile2-conversation"))).toEqual(["conv-implement"]);
  /* Every row identifies its engine the way the bar does — a mark beside the
     model, never the engine's word, which is what the chip strip spent its
     width on. */
  const rows = [...sheet.querySelectorAll("[data-mobile2-conversation]")];
  expect(rows.every((row) => row.querySelector('[data-mobile2-engine="claude"]') !== null)).toBe(true);
  expect(rows.every((row) => !(row.textContent ?? "").includes("Claude"))).toBe(true);

  const depthBefore = model.depth();
  const row = sheet.querySelector('[data-mobile2-conversation="conv-export"]') as unknown as HTMLButtonElement;
  flushSync(() => row.click());
  await settle();
  expect(barTitle()).toBe("Implement the export endpoint");
  /* A sibling switch REPLACES: it never grows the history, so ‹ still leaves
     the way the operator came in (§3.3). */
  expect(model.depth()).toBe(depthBefore);
  expect(dom.document.querySelector('[data-mobile2-sheet="switch"]')).toBeNull();
});

test("a swipe across the bar walks the switcher's order and bumps at its ends", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [stageConversation, sibling, blocked], blocked.path);
  await settle();
  /* The switcher's order is Needs you, then Working — so the blocked one is
     first, and there is nothing to its left. */
  expect(barTitle()).toBe("Implement the export endpoint");

  swipe(bar(), 120);
  await settle();
  expect(barTitle()).toBe("Implement the export endpoint");
  expect(dom.document.querySelector("[data-mobile2-title]")?.getAttribute("data-mobile2-bump")).toBe("left");

  swipe(bar(), -120);
  await settle();
  expect(barTitle()).toBe("Rebuild the board status projection");
  expect(dom.document.querySelector("[data-mobile2-title]")?.getAttribute("data-mobile2-bump")).toBeNull();

  swipe(bar(), -120);
  await settle();
  expect(barTitle()).toBe("Fix the flaky reseat test");

  swipe(bar(), -120);
  await settle();
  expect(barTitle()).toBe("Fix the flaky reseat test");
  expect(dom.document.querySelector("[data-mobile2-title]")?.getAttribute("data-mobile2-bump")).toBe("right");
  /* The marker OUTLIVES the displacement. The 12 px shift springs back after
     BUMP_MS, but a reader arriving after the gesture settled — the capture's
     swipe flow does, a quarter of a second later — must still find the end of
     the list recorded, exactly as the prototype leaves its class on. */
  await new Promise((resolve) => setTimeout(resolve, BUMP_MS + 60));
  expect(dom.document.querySelector("[data-mobile2-title]")?.getAttribute("data-mobile2-bump")).toBe("right");
  /* And the cell itself is back at rest. */
  expect((dom.document.querySelector("[data-mobile2-chat-title]") as unknown as HTMLElement).className).not.toContain("translate-x-3");
});

test("a vertical drag, and a touch outside the bar and dock, never switch the conversation", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [stageConversation, sibling], stageConversation.path);
  await settle();

  /* Mostly-vertical: the operator is scrolling, not switching. */
  const start = new dom.Event("touchstart", { bubbles: true });
  Object.assign(start, { touches: [{ clientX: 300, clientY: 200 }] });
  const end = new dom.Event("touchend", { bubbles: true });
  Object.assign(end, { touches: [], changedTouches: [{ clientX: 200, clientY: 500 }] });
  flushSync(() => { bar().dispatchEvent(start as unknown as Event); });
  flushSync(() => { bar().dispatchEvent(end as unknown as Event); });
  await settle();
  expect(barTitle()).toBe("Rebuild the board status projection");

  /* And the feed keeps its own gestures: only the bar and the dock switch. */
  const pane = dom.document.querySelector('[data-testid="mobile-focused-pane"]') as unknown as HTMLElement;
  swipe(pane, -120);
  await settle();
  expect(barTitle()).toBe("Rebuild the board status projection");
});

test("‹ from a stage conversation returns to the pipeline it came from", async () => {
  const model = browser();
  const nav = createMobileNav(model.host);
  detach = nav.attach();
  /* The route the operator took: board → pipeline → the stage's conversation. */
  nav.push({ kind: "pipeline", id: "p1" });
  nav.push({ kind: "chat", id: "conv-implement" });
  mount(nav, [stageConversation, sibling], stageConversation.path, [pipeline]);
  await settle();

  const back = dom.document.querySelector("[data-mobile2-back]") as unknown as HTMLButtonElement;
  expect(back).not.toBeNull();
  flushSync(() => back.click());
  await settle();
  expect(topScreen(nav.getState())).toEqual({ kind: "pipeline", id: "p1" });
  expect(nav.getState().motion).toBe("pop");

  /* And the switcher's header offers the same way out, so a sibling switch
     followed by ‹ still lands on the pipeline rather than on a sheet. */
  const cell = dom.document.querySelector('[data-mobile2-open="switch"]') as unknown as HTMLButtonElement;
  flushSync(() => cell.click());
  expect(dom.document.querySelector('[data-mobile2-sheet="switch"] [data-mobile2-go="board"]')).not.toBeNull();
});

test("a stage conversation reaches its own pipeline from the menu's first row (P2-9)", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [stageConversation], stageConversation.path, [pipeline]);
  await settle();

  const more = dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement;
  flushSync(() => more.click());
  await settle();
  const row = dom.document.querySelector('[data-testid="mobile-menu-pipeline"]') as unknown as HTMLElement;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Fast conversation switching");
  expect(row.textContent).toContain("stage 2/2");
  /* It is the FIRST row: the pipeline a stage belongs to outranks every
     identity action in the menu. */
  const rows = [...dom.document.querySelectorAll("[data-mobile2-menu-row]")].map((node) => node.getAttribute("data-mobile2-menu-row"));
  expect(rows[0]).toBe("pipeline");
});

test("Hand off is a labelled row in the menu, between Crown and Compact context", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  handoffs.length = 0;
  mount(nav, [stageConversation], stageConversation.path, [pipeline]);
  await settle();

  const more = dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement;
  flushSync(() => more.click());
  await settle();
  /* The identity group is behind «Conversation», which opens in place. */
  expect(dom.document.querySelector('[data-mobile2-menu-row="handoff"]')).toBeNull();
  flushSync(() => (dom.document.querySelector('[data-mobile2-menu-section="manage"]') as unknown as HTMLButtonElement).click());
  /* §4.2's order for the identity group: Rename · Crown · Hand off, then the
     host rows. Crown needs a favorites host this mount has none of, so the
     row it follows here is Rename. The control the phone used to reach only
     through the folded bottom shelf is a row with a word on it, like every
     other former header control (2026-08 audit finding 18). */
  const rows = [...dom.document.querySelectorAll("[data-mobile2-menu-row]")].map((node) => node.getAttribute("data-mobile2-menu-row"));
  expect(rows.indexOf("handoff")).toBe(rows.indexOf("rename") + 1);
  expect(rows.indexOf("handoff")).toBeLessThan(rows.indexOf("host"));

  const row = dom.document.querySelector('[data-mobile2-menu-row="handoff"]') as unknown as HTMLElement;
  expect(row.textContent).toContain("Hand off");
  /* It acts on the tap and takes the sheet with it: the draft lands under the
     conversation, so nothing is left covering it (§2 rule 9). */
  flushSync(() => (row as HTMLButtonElement).click());
  await settle();
  expect(handoffs).toEqual([stageConversation.path]);
  expect(dom.document.querySelector('[data-mobile2-sheet="menu"]')).toBeNull();
});

test("a focused draft keeps the switcher on the bar and names itself there", async () => {
  /* Every switcher row is a place the screen can BE, drafts included — the
     lane's own «Hand off to a new agent» row lands on one directly. Reading
     the bar's cell off the focused file (which a draft has none of) put the
     project's name on the bar and swapped the switcher for the project sheet,
     so the leaf the operator had just been handed could not be left. */
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  const dom_host = dom.document.createElement("div");
  dom.document.body.appendChild(dom_host);
  const root = createRoot(dom_host as unknown as Element);
  roots.push(root);
  flushSync(() => root.render(
    <MobileNavContext.Provider value={nav}>
      <MobileFocusView
        project="demo" projectName="atlas" groups={[]} manual={[stageConversation]} files={[stageConversation]}
        flows={[]} pipelines={[]} surfacePipelines={[]} tasks={[]} drafts={["d1"]} loaded
        focus="draft::d1" onSelect={() => {}} onClose={() => {}} onDraftClose={() => {}} onDraftSpawned={() => {}}
      />
    </MobileNavContext.Provider>,
  ));
  await settle();

  expect(dom.document.querySelector('[data-mobile2-open="switch"]')).not.toBeNull();
  expect(dom.document.querySelector('[data-mobile2-open="projects"]')).toBeNull();
  expect(barTitle()).toBe("New agent");
  expect(metaState()).toBe("draft · not sent yet");
  expect(dom.document.querySelector("[data-mobile2-screen]")?.getAttribute("data-mobile2-screen")).toBe("chat");
});

test("a pending self-wake shows on the phone, on the bar's state line (#165)", async () => {
  /* #165's contract is that a scheduled wake shows on EVERY surface, the phone
     included: a conversation that reads as idle is asleep until a known time.
     The pane header that used to carry the chip is gone, so it rides the one
     line the phone states this conversation on — costing the transcript
     nothing, and never a row of its own. */
  const sleeping = entry({
    path: "/sleeping.jsonl",
    title: "Watch the deploy",
    conversationId: "conv-sleeping",
    mtime: 9_500,
    pendingWakeup: { fireAt: Date.now() + 12 * 60_000, reason: "check the rollout" },
  });
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [sleeping], sleeping.path);
  await settle();

  const chip = dom.document.querySelector("[data-mobile2-chat-title] [data-wakeup]") as unknown as HTMLElement | null;
  expect(chip).not.toBeNull();
  expect(chip!.textContent).toContain("12 min");
  /* Passive: the cell around it is already the switcher's button, and a
     control inside a control is one nobody can reach. */
  expect(chip!.tagName).toBe("SPAN");
  expect(dom.document.querySelector("[data-mobile2-chat-title] button")).toBeNull();
});

test("the seat's own conversation reaches the seat from the menu's first row (§4.2)", async () => {
  /* §4.2 gives the `⋯` two first-group rows, and this is the one that applies
     on the seat's conversation. It is also the only route the seat has left on
     this screen: the pinned row that carried the ⚙ went with the strip. */
  const seatFile = entry({
    path: "/orchestrator.jsonl",
    title: "Run the demo board",
    conversationId: "conv-seat",
    activity: "live",
    mtime: 9_900,
  });
  seatEntry = seatFile;
  seatBody = {
    seat: {
      project: "demo", seatEpoch: 3, conversationId: "conv-seat", path: seatFile.path,
      mandate: "Run the demo board and tell me what needs me.", promptVersion: 3,
      predecessorConversationId: null, state: "active",
      intent: { clientRequestId: "seat-req-1", mode: "spawn", launchId: null, error: null },
      designatedAt: "2026-09-01T10:00:00.000Z", activatedAt: "2026-09-01T10:00:02.000Z",
    },
    pending: null,
    exists: true,
  };
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [seatFile, sibling], seatFile.path);
  await settle();
  await settle();

  const more = dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement;
  flushSync(() => more.click());
  await settle();
  const rows = [...dom.document.querySelectorAll("[data-mobile2-menu-row]")].map((node) => node.getAttribute("data-mobile2-menu-row"));
  expect(rows[0]).toBe("seat");
  const row = dom.document.querySelector('[data-testid="mobile-menu-seat"]') as unknown as HTMLButtonElement;
  expect(row.textContent).toContain("Orchestrator seat");

  /* One tap opens the seat sheet — the same one the board's card opens, a
     bottom sheet with the mandate on it and Rotate at the thumb — and takes
     the menu with it. */
  flushSync(() => row.click());
  await settle();
  await settle();
  expect(dom.document.querySelector('[data-mobile2-sheet="menu"]')).toBeNull();
  const sheet = dom.document.querySelector('[data-testid="mobile-orchestrator-sheet"]') as unknown as HTMLElement;
  expect(sheet).not.toBeNull();
  expect(sheet.querySelector("[data-orchestrator-mandate-view]")).not.toBeNull();
  const bottom = dom.document.querySelector('[data-mobile2-sheet="seat"]') as unknown as HTMLElement;
  expect(bottom).not.toBeNull();
  /* Rotate is the sheet's FOOTER, outside its scrolling body. */
  expect(bottom.querySelector("[data-orchestrator-rotate]")).not.toBeNull();
});

/* The orchestrator's conversation on the phone: the bar names the role, whole; the account stays under ⋯; the field
   asks what to do in the project, as the desktop does; and a finished turn with a decision form open reads «waiting». */
async function mountSeatConversation(): Promise<FileEntry> {
  const seatFile = entry({
    path: "/orchestrator.jsonl",
    title: "Run the demo board",
    conversationId: "conv-seat",
    activity: "idle",
    mtime: Math.floor(Date.now() / 1000) - 30,
  });
  seatEntry = seatFile;
  seatBody = {
    seat: {
      project: "demo", seatEpoch: 3, conversationId: "conv-seat", path: seatFile.path,
      mandate: "Run the demo board and tell me what needs me.", promptVersion: 3,
      predecessorConversationId: null, state: "active",
      intent: { clientRequestId: "seat-req-1", mode: "spawn", launchId: null, error: null },
      designatedAt: "2026-09-01T10:00:00.000Z", activatedAt: "2026-09-01T10:00:02.000Z",
    },
    pending: null,
    exists: true,
  };
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [seatFile, sibling], seatFile.path);
  await settle();
  await settle();
  return seatFile;
}

test("the seat's conversation names the role without the account tag, asks what to do in the project, and waits while a form is open", async () => {
  const { publishPrototypeNotices, resetPrototypeReviewStoreForTests } = await import("../prototypeReview/prototypeReviewStore");
  resetPrototypeReviewStoreForTests();
  try {
    await mountSeatConversation();
    expect(barTitle()).toBe("Orchestrator");
    expect(bar().querySelector("img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("orchestrator");
    expect(dom.document.querySelector("[data-mobile2-chat-account]")).toBeNull();
    const field = dom.document.querySelector("textarea") as unknown as HTMLTextAreaElement;
    expect(field.getAttribute("placeholder")).toBe("what should get done in atlas?");
    expect(metaState()).toMatch(/^done/);
    /* A decision form of this project is open. */
    flushSync(() => publishPrototypeNotices([{ id: "pr_1", reviewId: "pr_1", title: "What should I do first?", roundTitle: "What should I do first?", project: "demo", undelivered: false } as never]));
    await settle();
    expect(metaState()).toMatch(/^waiting/);
  } finally {
    resetPrototypeReviewStoreForTests();
  }
});

/** Everything a person reads or hears from the page: text, accessible names, tooltips and placeholders. */
const spoken = () => {
  const body = dom.document.body as unknown as HTMLElement;
  const named = [...body.querySelectorAll("[aria-label],[title],[placeholder]")]
    .flatMap((node) => ["aria-label", "title", "placeholder"].map((name) => node.getAttribute(name) ?? ""));
  return [body.textContent ?? "", ...named].join("\n");
};

/** The placeholder of the conversation's composer. */
const composerPlaceholder = () => (dom.document.querySelector("textarea") as unknown as HTMLTextAreaElement).getAttribute("placeholder");

/** Opens the conversation of the seat of `project`, then its ⋯ menu. */
async function openSeatMenu(project: string): Promise<HTMLButtonElement> {
  const seatFile = entry({ path: "/holder.jsonl", title: "Watch every seat", conversationId: "conv-holder", activity: "idle", project, mtime: Math.floor(Date.now() / 1000) - 30 });
  seatEntry = seatFile;
  seatBody = {
    seat: {
      project, seatEpoch: 2, conversationId: "conv-holder", path: seatFile.path,
      mandate: "Coordinate the seats.", promptVersion: 3, predecessorConversationId: "conv-before", state: "active",
      intent: { clientRequestId: "holder-req-1", mode: "spawn", launchId: null, error: null },
      designatedAt: "2026-09-01T10:00:00.000Z", activatedAt: "2026-09-01T10:00:02.000Z",
    },
    pending: null,
    exists: true,
    previous: [{ conversationId: "conv-before", path: null, title: null, engine: "claude", heldFrom: "2026-08-30T10:00:00.000Z", heldTo: "2026-09-01T10:00:00.000Z", taskId: null, hasNotes: false }],
  };
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  /* The dashboard that draws a conversation is its own project's. */
  mount(nav, [seatFile, { ...sibling, project }], seatFile.path, [], [], undefined, false, project);
  await settle();
  await settle();
  flushSync(() => (dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement).click());
  await settle();
  return dom.document.querySelector('[data-testid="mobile-menu-seat"]') as unknown as HTMLButtonElement;
}

test("Legatus's own seat conversation is named and drawn as Legatus on the phone, never as the orchestrator", async () => {
  await openSeatMenu("legatus:install-1");
  expect(barTitle()).toBe("Legatus");
  expect(bar().querySelector("img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
  expect(dom.document.querySelector('[data-role-host="phone"]')!.getAttribute("data-role")).toBe("legatus");
});

for (const locale of ["en", "uk"] as const) {
  test(`Legatus's ⋯ menu, seat sheet and previous seats name Legatus (${locale})`, async () => {
    setLocale(locale);
    try {
      const row = await openSeatMenu("legatus:install-1");
      /* The composer asks what Legatus should do, never what to do «in» it or in the raw project key. */
      expect(composerPlaceholder()).toBe(locale === "uk" ? "що має зробити Легат?" : "what should Legatus get done?");
      expect(dom.document.querySelector('[data-mobile2-sheet="menu"] h2')!.textContent).toBe(translate(locale, "legatus.title"));
      expect(row.textContent).toBe(locale === "uk" ? "Місце Легата" : "Legatus seat");
      expect(row.querySelector("img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
      expect(spoken()).not.toMatch(/orchestrator|оркестр/i);
      flushSync(() => row.click());
      await settle();
      await settle();
      const sheet = dom.document.querySelector('[data-mobile2-sheet="seat"]') as unknown as HTMLElement;
      expect(sheet.textContent).toContain(translate(locale, "legatus.title"));
      expect(sheet.textContent).toContain(locale === "uk" ? "Попередні легати" : "Previous Legatus seats");
      expect(spoken()).not.toMatch(/orchestrator|оркестр/i);
      flushSync(() => (sheet.querySelector("[data-mobile-previous-seats]") as HTMLButtonElement).click());
      await settle();
      expect(dom.document.querySelector("[data-mobile-previous-list]")).not.toBeNull();
      expect(spoken()).not.toMatch(/orchestrator|оркестр/i);
    } finally {
      setLocale("en");
    }
  });

  test(`a project seat's menu row and sheet keep the orchestrator's words (${locale})`, async () => {
    setLocale(locale);
    try {
      const row = await openSeatMenu("demo");
      /* A project seat's composer keeps its project's name. */
      expect(composerPlaceholder()).toBe(translate(locale, "composer.placeholderOrchestrator", { project: "atlas" }));
      /* A project seat's menu keeps the conversation's own title. */
      expect(dom.document.querySelector('[data-mobile2-sheet="menu"] h2')!.textContent).toBe("Watch every seat");
      expect(row.textContent).toBe(translate(locale, "mobile2.chat.menuSeat"));
      expect(row.querySelector("img[data-role-avatar]")).toBeNull();
      flushSync(() => row.click());
      await settle();
      await settle();
      const sheet = dom.document.querySelector('[data-mobile2-sheet="seat"]') as unknown as HTMLElement;
      expect(sheet.textContent).toContain(translate(locale, "mobile2.seat.sheetTitle", { project: "atlas" }));
      expect(sheet.textContent).toContain(translate(locale, "orchPanel.previousSeats"));
    } finally {
      setLocale("en");
    }
  });
}

test("the board's row for the seat offers nothing to act with until the entry is open, and keeps the draft", async () => {
  const draftKey = "llvDraft:conv-seat";
  for (const [status, state] of [[409, "opening"], [503, "unavailable"], [404, "missing"], [403, "unavailable"]] as const) {
    entryStatus = status;
    posts = [];
    resetConversationEntriesForTests();
    dom.sessionStorage.setItem(draftKey, "First words");
    await mountSeatConversation();
    expect(dom.document.querySelector("[data-seat-not-open]")?.getAttribute("data-seat-not-open")).toBe(state);
    expect(dom.document.querySelector("textarea")).toBeNull();
    expect(dom.document.querySelector("[data-composer-send], form")).toBeNull();
    expect(dom.document.querySelector('[data-mobile2-open="reports"]')).toBeNull();
    for (const button of dom.document.querySelectorAll('[data-testid="mobile-focused-pane"] button')) flushSync(() => (button as unknown as HTMLButtonElement).click());
    await settle();
    expect(posts).toEqual([]);
    expect(dom.sessionStorage.getItem(draftKey)).toBe("First words");
    // A refusal also takes the transcript away.
    expect(dom.document.querySelector("[data-conversation-body]") === null).toBe(status === 403);
    for (const root of roots) flushSync(() => root.unmount());
    roots = [];
    detach?.();
    dom.document.body.replaceChildren();
    await settle();
  }
});

test("an ordinary pin keeps its composer while the seat cannot be opened", async () => {
  entryStatus = 403;
  await mountSeatConversation();
  const { host } = browser();
  const nav = createMobileNav(host);
  for (const root of roots) flushSync(() => root.unmount());
  roots = [];
  detach?.();
  detach = nav.attach();
  mount(nav, [sibling], sibling.path);
  await settle();
  expect(dom.document.querySelector("textarea")).not.toBeNull();
  expect(dom.document.querySelector("[data-seat-not-open]")).toBeNull();
});

test("a seat whose attention cannot be read says so, and Check again settles it in place", async () => {
  attentionComplete = false;
  await mountSeatConversation();
  const notice = () => dom.document.querySelector('[data-seat-attention="unavailable"]');
  expect(notice()).not.toBeNull();
  const field = dom.document.querySelector("textarea");
  expect(field).not.toBeNull();
  attentionComplete = true;
  flushSync(() => (notice()!.querySelector("button") as unknown as HTMLButtonElement).click());
  await settle();
  expect(notice()).toBeNull();
  expect(dom.document.querySelector("textarea")).toBe(field);
});

test("a conversation that is not the seat keeps its own title and account tag", async () => {
  const { browserHost } = { browserHost: browser() };
  const nav = createMobileNav(browserHost.host);
  detach = nav.attach();
  mount(nav, [sibling], sibling.path);
  await settle();
  expect(barTitle()).toBe("Fix the flaky reseat test");
  expect(dom.document.querySelector("[data-mobile2-chat-account]")).not.toBeNull();
  expect((dom.document.querySelector("textarea") as unknown as HTMLTextAreaElement | null)?.getAttribute("placeholder") ?? "").not.toContain("what should get done in");
});

test("a conversation that does not hold the seat has no seat row", async () => {
  seatBody = {
    seat: {
      project: "demo", seatEpoch: 3, conversationId: "conv-seat", path: "/orchestrator.jsonl",
      mandate: "Run the demo board.", promptVersion: 3, predecessorConversationId: null, state: "active",
      intent: { clientRequestId: "seat-req-1", mode: "spawn", launchId: null, error: null },
      designatedAt: "2026-09-01T10:00:00.000Z", activatedAt: "2026-09-01T10:00:02.000Z",
    },
    pending: null,
    exists: true,
  };
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [sibling], sibling.path);
  await settle();
  await settle();

  const more = dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement;
  flushSync(() => more.click());
  await settle();
  expect(dom.document.querySelector('[data-testid="mobile-menu-seat"]')).toBeNull();
});

/*
 * The pinned message and the background tasks leave the column (2026-10-02):
 * 0 px under the bar, a row each in the `⋯` menu, and no speech control on the
 * bar (read-aloud sits beside each message).
 */
const backgroundTask = (index: number) => entry({
  path: `/tmp/claude/demo/session/tasks/bg${index}.output`, title: `Background task bg${index}`, root: "claude-tasks", engine: "shell" as FileEntry["engine"],
  kind: "background" as FileEntry["kind"], parent: stageConversation.path, activity: "live", proc: "running", pid: 7_000 + index, mtime: 9_500,
  cmd: `sleep ${index}`, cmdDesc: `Wait ${index}`,
});
const pinnedTask = {
  id: "task-pin", project: "demo", status: "assigned", text: "Keep every lane owned.\nReport what changed.", placement: "unplaced", board: "shown",
  assignments: [{ path: stageConversation.path, conversationId: "conv-implement", panePid: null, state: "delivered", error: null, at: "2026-10-02T10:00:00Z", engine: "claude" }],
  createdAt: "2026-10-02T09:00:00Z", updatedAt: "2026-10-02T10:00:00Z",
} as unknown as BoardTask;
const menuRows = () => [...dom.document.querySelectorAll("[data-mobile2-menu-row]")].map((node) => node.getAttribute("data-mobile2-menu-row"));

test("with tasks and a pinned message nothing sits under the bar, the bar carries no speech control, and the menu leads with both rows", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  const opened: string[] = [];
  mount(nav, [stageConversation, backgroundTask(1), backgroundTask(2), backgroundTask(3)], stageConversation.path, [], [pinnedTask], (task) => opened.push(task.id), true);
  await settle();

  expect(dom.document.querySelector("[data-task-relations]")).toBeNull();
  expect(dom.document.querySelector("[data-task-relations-slot]")).toBeNull();
  expect(dom.document.querySelector('[data-testid="mobile-focused-pane"] [data-flip-key]')).toBeNull();
  expect(dom.document.querySelector('[data-testid="mobile-focused-pane"] [aria-label^="Expand background task"]')).toBeNull();
  /* The bar keeps its four-icon budget: no read-aloud control, no badge. */
  expect(bar().querySelector("[data-tts-trigger]")).toBeNull();
  expect(bar().querySelector("[data-tts-header]")).toBeNull();

  flushSync(() => (dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement).click());
  await settle();
  expect(menuRows().slice(0, 2)).toEqual(["pinned", "background"]);
  expect(dom.document.querySelector('[data-mobile2-menu-row="background"]')?.textContent).toContain("Background tasks · 3");

  /* The tasks row swaps the menu for the tasks sheet. */
  flushSync(() => (dom.document.querySelector('[data-mobile2-menu-row="background"]') as unknown as HTMLButtonElement).click());
  await settle();
  expect(dom.document.querySelector('[data-mobile2-sheet="menu"]')).toBeNull();
  expect(dom.document.querySelectorAll('[data-mobile2-sheet="background"] [data-mobile2-task]')).toHaveLength(3);

  /* ...and the pinned row opens the pinned sheet, whose button opens the card. */
  flushSync(() => nav.openSheet("menu"));
  await settle();
  flushSync(() => (dom.document.querySelector('[data-mobile2-menu-row="pinned"]') as unknown as HTMLButtonElement).click());
  await settle();
  expect(dom.document.querySelector('[data-mobile2-sheet="pinned"]')?.textContent).toContain("Report what changed.");
  flushSync(() => (dom.document.querySelector('[data-mobile2-pinned-open="task-pin"]') as unknown as HTMLButtonElement).click());
  await settle();
  expect(opened).toEqual(["task-pin"]);
});

test("with no tasks and no pinned message the menu has neither row", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [stageConversation], stageConversation.path);
  await settle();
  flushSync(() => (dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement).click());
  await settle();
  expect(menuRows()).not.toContain("pinned");
  expect(menuRows()).not.toContain("background");
});

test("a tasks or pinned sheet with nothing behind it closes instead of standing invisible", async () => {
  const { host } = browser();
  const nav = createMobileNav(host);
  detach = nav.attach();
  mount(nav, [stageConversation], stageConversation.path);
  await settle();
  flushSync(() => nav.openSheet("background"));
  await settle();
  expect(nav.getState().sheet).toBeNull();
  flushSync(() => nav.openSheet("pinned"));
  await settle();
  expect(nav.getState().sheet).toBeNull();
});

test("two taps from the chat open the first request, read from the start of the transcript", async () => {
  const words = "Rebuild the board status projection.\nKeep the old one until the new one is proven.";
  const data = `${JSON.stringify({ type: "user", uuid: "first", timestamp: "2026-12-20T09:00:00Z", message: { role: "user", content: words } })}\n`;
  const answered = globalThis.fetch;
  const read: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith("/api/log?")) return answered(input, init);
    const query = new URL(String(input), "http://localhost").searchParams;
    if (query.has("lineage")) return Response.json({ paths: ["/repo/archived-predecessor.jsonl", query.get("path")], complete: true });
    read.push(query.get("path")!);
    return Response.json({ start: 0, offset: 0, size: Buffer.byteLength(data), data });
  }) as typeof fetch;
  try {
    const { host } = browser();
    const nav = createMobileNav(host);
    detach = nav.attach();
    mount(nav, [stageConversation], stageConversation.path);
    await settle();
    expect(read).toEqual([]);
    flushSync(() => (dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement).click());
    await settle();
    flushSync(() => (dom.document.querySelector('[data-mobile2-menu-row="first-request"]') as unknown as HTMLButtonElement).click());
    await settle();
    await settle();
    expect(nav.getState().sheet).toBe("first-request");
    expect(dom.document.querySelector("[data-mobile2-first-request] p")?.textContent).toBe(words);
    /* The file an account switch left behind, which the loaded feed does not hold. */
    expect(read).toEqual(["/repo/archived-predecessor.jsonl"]);
  } finally {
    globalThis.fetch = answered;
  }
});

test("a conversation with no transcript of its own offers no first request, and a sheet left open closes", async () => {
  for (const file of [
    entry({ path: "spawn:launch-1", title: "Starting" }),
    { ...stageConversation, cloudAttempt: { pipelineId: "p1", stageId: "implement", attempt: 1, runtime: "claude-cloud" as const, accountId: null, taskUrl: null } },
  ]) {
    dom.document.body.replaceChildren();
    const { host } = browser();
    const nav = createMobileNav(host);
    detach?.();
    detach = nav.attach();
    mount(nav, [file], file.path);
    await settle();
    flushSync(() => (dom.document.querySelector('[data-mobile2-open="menu"]') as unknown as HTMLButtonElement).click());
    await settle();
    expect(menuRows()).not.toContain("first-request");
    flushSync(() => nav.openSheet("first-request"));
    await settle();
    expect(nav.getState().sheet).toBeNull();
  }
});
