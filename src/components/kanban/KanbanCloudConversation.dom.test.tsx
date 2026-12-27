import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import { translate } from "@/lib/i18n";
import { cloudConversationPath } from "@/lib/pipelines/cloudStage";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { cardMenuDom } from "./cardMenuDom.fixture";
import type { TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* A cloud stage attempt on the board is one more conversation: the same ways in
 * as a local one, the same window, rail and Stages pane, and reads from the
 * provider only while it is on screen. The route's answers are scripted and
 * every request is kept; time stands still unless a case moves it. */

setKanbanCardsOpenByDefault(true);

class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
Object.assign(dom, {
  setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms), clearTimeout: (id: Timer) => clearTimeout(id),
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms), clearInterval: (id: Timer) => clearInterval(id),
  requestAnimationFrame: (run: (at: number) => void) => setTimeout(() => run(performance.now()), 16), cancelAnimationFrame: (id: Timer) => clearTimeout(id),
});
const globals: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, FocusEvent: dom.FocusEvent, PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  File: dom.File, FileReader: dom.FileReader, getComputedStyle: dom.getComputedStyle.bind(dom), IntersectionObserver: undefined, ResizeObserver: TestResizeObserver,
  requestAnimationFrame: dom.requestAnimationFrame, cancelAnimationFrame: dom.cancelAnimationFrame,
};
Object.assign(globalThis, globals);
const boardWidth = 1672;
const rect = dom.HTMLElement.prototype.getBoundingClientRect;
dom.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  if (this.classList.contains("kb")) return { x: 0, y: 0, left: 0, top: 0, right: boardWidth, bottom: 900, width: boardWidth, height: 900, toJSON() {} } as DOMRect;
  return rect.call(this);
} as typeof rect;
dom.HTMLElement.prototype.scrollIntoView = function () {} as typeof dom.HTMLElement.prototype.scrollIntoView;

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard } = await import("./KanbanBoard");
const { READER_STORAGE_PREFIX } = await import("./readerMemory");
const { timelineStorageKey } = await import("./boardTimelineStore");

const NOW = 1_800_000_000;
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();
const REV = "task-v1:00000000:0000:4000:8000:000000000001";

let requests: string[] = [];
/** What the route answers about the turn, and the refusal it gives instead when set. */
let remoteLive = true, refusal: string | null = null;
const roots: Root[] = [];
beforeEach(() => {
  jest.useFakeTimers({ now: NOW * 1000 });
  requests = [];
  remoteLive = true;
  refusal = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    let body: unknown = {};
    if (url.includes("/transcript?")) {
      requests.push(url);
      if (refusal) return Response.json({ code: refusal }, { status: 409 });
      body = { steps: [{ id: "1", kind: "step", lines: [JSON.stringify({ timestamp: iso(60), type: "assistant", uuid: "e1", message: { role: "assistant", content: [{ type: "text", text: "Reading the brief." }] } })] }], before: null, live: remoteLive };
    } else if (url.startsWith("/api/logs")) {
      const { reqs } = JSON.parse(String(init?.body ?? "{}")) as { reqs: Array<{ id: string }> };
      body = { chunks: Object.fromEntries(reqs.map((req) => [req.id, { data: "", start: 0, offset: 0, size: 0 }])) };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  jest.useRealTimers();
});

/* A response body is read on the event loop, which fake timers do not hold. */
const drain = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); await new Promise<void>((resolve) => setImmediate(resolve)); };
/** Moves the clock a frame at a time and lets what each step released finish. */
async function pass(ms = 80, step = 16) {
  for (let left = ms; left > 0; left -= step) { jest.advanceTimersByTime(Math.min(step, left)); await drain(); flushSync(() => {}); }
}

const role = () => ({ roleId: "builder", engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null });
const local: FileEntry = {
  path: "/fixture/implement.jsonl", conversationId: "conversation_implement", title: "Keep the old index serving", name: "implement", project: "fixture", root: "claude-projects",
  kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 600, size: 0, activity: "idle", proc: null, pid: null, parent: null, model: "opus", effort: "high", pendingQuestion: null, waitingInput: null,
} as FileEntry;
const stage = (id: string, next: string | null, runtime?: string) => ({ id, kind: "run", role: { roleId: "builder" }, prompt: `Stage ${id}.`, next, onFail: null, effectiveRole: role(), ...(runtime ? { runtime } : {}) });
const cloud = (n: number, state: string, over: Record<string, unknown> = {}) => ({
  n, state, effectiveRole: role(), launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: iso(1200), completedAt: state === "running" ? null : iso(300),
  input: null, activatedBy: null, output: null, verdict: null, error: null, accountId: "account-a", definition: { runtime: "claude-cloud" },
  cloud: { phase: state === "running" ? "polling" : "completed", taskId: `cse_${n}`, taskUrl: `https://claude.ai/code/session_${n}`, thread: { threadId: `cse_${n}`, turnId: "t" }, model: "claude-opus-5-6" }, ...over,
});
function lane(): Pipeline {
  return {
    id: "p-cloud", task: "Restore search results", taskIds: ["t-search"], project: "fixture", state: "running", branch: "pipeline/search",
    stages: [stage("implement", "verify"), stage("verify", null, "claude-cloud")],
    runs: [
      { stageId: "implement", attempts: [{ n: 1, state: "passed", effectiveRole: role(), launchId: null, conversationId: local.conversationId, sessionId: null, agentPath: local.path, paneId: null, flowId: null, startedAt: iso(7200), completedAt: iso(5000), input: null, activatedBy: null, output: null, verdict: null, error: null }] },
      { stageId: "verify", attempts: [cloud(1, "failed"), cloud(2, "running")] },
    ],
    cursor: { stageId: "verify", state: "running", input: null, activatedBy: null },
    worktreeDir: "/fixture/worktree", createdAt: iso(9000),
  } as unknown as Pipeline;
}
const second = cloudConversationPath("p-cloud", "verify", 2), first = cloudConversationPath("p-cloud", "verify", 1);

const TASKS: BoardTask[] = [{
  id: "t-search", project: "fixture", text: "Restore search results after the index rebuild", status: "assigned", placement: "unplaced",
  assignments: [{ path: local.path, conversationId: local.conversationId, panePid: null, state: "handoff", error: null, at: iso(9000) }],
  createdAt: iso(9000), updatedAt: iso(600), revision: REV,
} as BoardTask];
const idlePorts: TaskMutationPorts = { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} };

const board = (pipeline: Pipeline) => (
  <KanbanBoard project="fixture" seatRefs={null} groups={[]} manual={[local]} files={[local]} flows={[]} pipelines={[pipeline]} tasks={[]} allTasks={TASKS} drafts={[]}
    now={NOW} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} mutationPorts={idlePorts} />
);
/** The last mounted board's next poll: the same board over a newer record. */
let update: (pipeline: Pipeline) => Promise<void>;
async function mount(pipeline: Pipeline = lane()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(board(pipeline)));
  update = async (next) => { flushSync(() => root.render(board(next))); await pass(); };
  await pass();
  return host;
}

const q = <T extends Element = HTMLElement>(selector: string, from: ParentNode = document) => from.querySelector<T>(selector as never) as unknown as T | null;
const click = (target: Element | null | undefined) => { flushSync(() => { target!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event); }); };
const { openStages } = cardMenuDom(click);
const press = (target: Element, key: string) => flushSync(() => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); });
const card = (host: HTMLElement) => q(`.card[data-id="task:t-search"]`, host)!;
const windowReader = () => q(".agent-window [data-kanban-reader]");
const transcripts = () => requests.map((url) => new URL(url, "http://localhost").searchParams.get("attempt"));

test("a click on the stage's node opens the cloud conversation in the agent window, with the local header and no composer", async () => {
  const host = await mount();
  expect(requests).toEqual([]);
  click(card(host).querySelector('[data-stage="verify"]'));
  await pass(1_400);
  const reader = windowReader()!;
  expect(reader.getAttribute("data-kanban-reader")).toBe(second);
  const head = q(".conv-head", reader)!;
  expect(head.textContent).toContain("Verify · 2");
  expect(head.textContent).toContain("Restore search results after the index rebuild");
  expect(q("[data-cloud-label]", head)!.textContent).toBe(translate("en", "kanban.identity.inCloud"));
  expect(q(".ch-engine", head)!.textContent).toContain("Claude");
  expect(q(".ch-effort", head)!.textContent).toBe("high");
  expect(q("[data-account-static]", head)).not.toBeNull();
  /* The card marks the stage whose conversation is open, as for a local one. */
  expect(q('.wk-row[data-stage="verify"]', card(host))!.getAttribute("aria-current") === "true").toBe(true);
  expect(q('.wk-row[data-stage="implement"]', card(host))!.getAttribute("aria-current") === "true").toBe(false);
  expect(q(".ch-state", head)!.textContent).toStartWith(translate("en", "kanban.memberState.working"));
  expect(q("textarea, [contenteditable='true']", reader)).toBeNull();
  expect(reader.textContent).toContain("Reading the brief.");
  expect(transcripts()).toEqual(["2"]);
});

test("Escape closes the window, focus goes to the pill, and the rail brings the cloud agent back beside a local one", async () => {
  const host = await mount();
  click(card(host).querySelector('[data-stage="verify"]'));
  await pass(1_400);
  const node = windowReader()!;
  press(node, "Escape");
  await pass();
  expect(windowReader()).toBeNull();
  expect(document.activeElement).toBe(q("[data-open-agents-pill]", host));
  click(q("[data-open-agents-pill]", host));
  await pass(1_400);
  expect(windowReader()!.getAttribute("data-kanban-reader")).toBe(second);
  click(card(host).querySelector('[data-stage="implement"]'));
  await pass(1_400);
  expect(windowReader()!.getAttribute("data-kanban-reader")).toBe(local.conversationId!);
  expect(q(".agent-window .conv-head [data-cloud-label]")).toBeNull();
  const rows = [...document.querySelectorAll<HTMLElement>(".aw-list [data-open-agent-jump]")];
  expect(rows.map((row) => row.dataset.openAgentJump)).toEqual([second, local.conversationId!]);
  click(rows[0]!);
  await pass(1_400);
  expect(windowReader()!.getAttribute("data-kanban-reader")).toBe(second);
  /* × closes the window the way it does for a local agent; the agent stays open. */
  click(q(`.agent-window [data-reader-close="${second}"]`));
  await pass();
  expect(windowReader()).toBeNull();
  expect(document.activeElement).toBe(q("[data-open-agents-pill]", host));
  expect(q("[data-open-agents-pill]", host)!.getAttribute("data-open-agents-pill")).toBe("2");
});

test("the Stages pane holds the cloud conversation itself, the earlier attempt included, and «Open agent» takes it to the window", async () => {
  const host = await mount();
  openStages(host, card(host));
  await pass();
  const pane = () => q('.gsheet .pane[data-stage="verify"]', host)!;
  click(q('[data-tab-stage="verify"]', host));
  await pass();
  expect(q("[data-kanban-reader]", pane())!.getAttribute("data-kanban-reader")).toBe(second);
  expect(q("[data-cloud-label]", pane())).not.toBeNull();
  expect(q("[data-open-cloud], [data-open-cloud-conversation]", pane())).toBeNull();
  expect(q('[data-open-conversation="verify"]', pane())!.textContent).toBe(translate("en", "pipelineStage.openAgent"));
  click(q('[data-attempt="1"]', pane()));
  await pass();
  expect(q("[data-kanban-reader]", pane())!.getAttribute("data-kanban-reader")).toBe(first);
  expect(transcripts()).toContain("1");
  click(q('[data-open-conversation="verify"]', pane()));
  await pass(1_400);
  expect(q(".gsheet", host)).toBeNull();
  expect(windowReader()!.getAttribute("data-kanban-reader")).toBe(second);
});

test("a stage row of the chronology opens the cloud conversation in the agent window", async () => {
  localStorage.setItem(timelineStorageKey("fixture"), JSON.stringify({ view: "timeline", hours: 24, expanded: { "t-search": true, "group:still": true } }));
  const host = await mount();
  const rows = [...host.querySelectorAll<HTMLElement>('.bt-stage[data-openable]')].filter((row) => row.textContent!.includes("Verify"));
  expect(rows.length).toBeGreaterThan(0);
  click(rows.at(-1)!);
  await pass(1_400);
  expect(windowReader()!.getAttribute("data-kanban-reader")).toBe(second);
});

test("nothing reads while the conversation is remembered but not on screen", async () => {
  localStorage.setItem(`${READER_STORAGE_PREFIX}fixture`, JSON.stringify([{ key: second, path: second, folded: false }]));
  await mount();
  await pass(60_000, 500);
  expect(requests).toEqual([]);
});

test("the reading stops when the window moves to another agent and when it is closed, and starts again on return", async () => {
  const host = await mount();
  click(card(host).querySelector('[data-stage="verify"]'));
  await pass(12_000, 500);
  const read = requests.length;
  expect(read).toBeGreaterThan(1);
  click(card(host).querySelector('[data-stage="implement"]'));
  await pass(1_400);
  const parked = requests.length;
  await pass(60_000, 500);
  expect(requests).toHaveLength(parked);
  click(card(host).querySelector('[data-stage="verify"]'));
  await pass(12_000, 500);
  expect(requests.length).toBeGreaterThan(parked);
  press(windowReader()!, "Escape");
  await pass();
  const left = requests.length;
  await pass(60_000, 500);
  expect(requests).toHaveLength(left);
});

test("the … menu holds the provider's page and no control that cannot work", async () => {
  const host = await mount();
  click(card(host).querySelector('[data-stage="verify"]'));
  await pass(1_400);
  const opened: string[] = [];
  (dom as unknown as { open: (url: string) => void }).open = (url: string) => { opened.push(url); };
  click(q(`.agent-window [data-reader-menu="${second}"]`));
  await pass();
  const items = [...document.querySelectorAll<HTMLElement>("[role='menu'] [role^='menuitem']")];
  expect(items.map((item) => item.textContent)).toEqual([translate("en", "pipelineStage.openCloudTask")]);
  click(items[0]!);
  expect(opened).toEqual(["https://claude.ai/code/session_2"]);
});

/** The lane after its cloud stage reached its limit: parked on the operator, the same attempt ended. */
function parked(): Pipeline {
  const running = lane();
  return {
    ...running, state: "needs_decision", cursor: { ...running.cursor!, state: "needs_decision" },
    runs: [running.runs[0]!, { stageId: "verify", attempts: [cloud(1, "failed"), cloud(2, "failed", { cloud: { ...cloud(2, "running").cloud, phase: "failed" }, error: "observation limit" })] }],
  } as unknown as Pipeline;
}

for (const place of ["agent window", "Stages pane"] as const) test(`«Retry» starts the reading again in the ${place} that stayed open`, async () => {
  const host = await mount();
  if (place === "agent window") {
    click(card(host).querySelector('[data-stage="verify"]'));
  } else {
    openStages(host, card(host));
    await pass();
    click(q('[data-tab-stage="verify"]', host));
  }
  await pass(1_400);
  const reader = () => q(place === "agent window" ? ".agent-window [data-kanban-reader]" : '.gsheet .pane[data-stage="verify"] [data-kanban-reader]')!;
  const node = reader();
  remoteLive = false;
  await update(parked());
  await pass(12_000, 500);
  const ended = requests.length;
  await pass(120_000, 500);
  expect(requests).toHaveLength(ended);
  /* `retry-stage` resumes the same attempt: the same reader, the record running again. */
  remoteLive = true;
  await update(lane());
  await pass(12_000, 500);
  expect(reader()).toBe(node);
  expect(requests.length).toBeGreaterThan(ended + 1);
  expect(new Set(transcripts())).toEqual(new Set(["2"]));
});

test("a refused cloud conversation is asked for again when it is opened again, by the stage and by the pill", async () => {
  refusal = "login_changed";
  const host = await mount();
  const open = () => click(card(host).querySelector('[data-stage="verify"]'));
  const notice = () => q(".agent-window [data-feed-notice]");
  open();
  await pass(1_400);
  await pass(60_000, 500);
  expect(requests).toHaveLength(1);
  /* Escape, and the stage again. */
  press(windowReader()!, "Escape");
  await pass(2_000, 500);
  open();
  await pass(2_000, 500);
  expect(requests).toHaveLength(2);
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
  /* Closed with ×, the sign-in restored meanwhile, and reopened from the pill. */
  click(q(`.agent-window [data-reader-close="${second}"]`));
  await pass(2_000, 500);
  refusal = null;
  click(q("[data-open-agents-pill]", host));
  await pass(2_000, 500);
  expect(requests).toHaveLength(3);
  expect(notice()).toBeNull();
  expect(windowReader()!.textContent).toContain("Reading the brief.");
});
