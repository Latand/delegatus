import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { Flow } from "@/lib/flows/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { cardMenuDom } from "./cardMenuDom.fixture";
import type { TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* A card's pipeline on the kanban board (#1695 K5a), rendered by React: the
   stage graph by default on an active workspace card, the summary it toggles
   to, a node opening its stage's conversation, Past attempts, and an edge
   marked live when a new attempt arrives through it. Invented records; fetches
   answer from a stub; no route or state directory is touched. */

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  File: dom.File,
  FileReader: dom.FileReader,
  IntersectionObserver: undefined,
  ResizeObserver: TestResizeObserver,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
/* happy-dom lays nothing out: every graph slot reports the width of a workspace card, so the
   graph takes the left-to-right layout it takes in a browser there. */
Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  let body: unknown = {};
  if (url.startsWith("/api/logs")) {
    const { reqs } = JSON.parse(String(init?.body ?? "{}")) as { reqs: Array<{ id: string }> };
    body = { chunks: Object.fromEntries(reqs.map((req) => [req.id, { data: "", start: 0, offset: 0, size: 0 }])) };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard } = await import("./KanbanBoard");
const { setLocale } = await import("@/lib/i18n");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
});

const NOW = 1_800_000_000;
const REV = (n: number) => ["task-v1:00000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();

function conversation(name: string): FileEntry {
  return {
    path: `/fixture/${name}.jsonl`, conversationId: `conversation_${name}`, title: name, project: "fixture", root: "claude-projects", kind: "session", fmt: "claude",
    engine: "claude", mtime: NOW - 600, size: 0, activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name,
  } as FileEntry;
}

const role = (roleId: string) => ({ roleId, engine: roleId === "reviewer" ? "codex" : "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null });
const stage = (id: string, roleId: string, next: string | null, over: Record<string, unknown> = {}) => ({ id, kind: roleId === "reviewer" ? "review-loop" : "run", role: { roleId }, prompt: `Stage ${id}.`, next, onFail: null, effectiveRole: role(roleId), ...over });
const attempt = (n: number, state: string, file: FileEntry | null, startedAgo: number, over: Record<string, unknown> = {}) => ({
  n, state, effectiveRole: role("builder"), launchId: null, conversationId: file?.conversationId ?? null, sessionId: null, agentPath: file?.path ?? null, paneId: null, flowId: null,
  startedAt: iso(startedAgo), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null, ...over,
});

const implement1 = conversation("implement-1");
const implement2 = conversation("implement-2");
const review1 = conversation("review-1");
const verify1 = conversation("verify-1");
const verify2 = conversation("verify-2");
const files = [implement1, implement2, review1, verify1, verify2];

function searchPipeline(): Pipeline {
  return {
    id: "p-search", task: "Restore search results", taskIds: ["t-search"], project: "fixture", state: "running",
    stages: [stage("implement", "builder", "review"), stage("review", "reviewer", "verify"), stage("verify", "verifier", "merge", { onFail: { to: "implement", maxRounds: 2 } }), stage("merge", "cleaner", null)],
    runs: [
      { stageId: "implement", attempts: [attempt(1, "passed", implement1, 7200), attempt(2, "passed", implement2, 4000, { activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } })] },
      { stageId: "review", attempts: [attempt(1, "passed", review1, 3600, { flowId: "flow-review" })] },
      { stageId: "verify", attempts: [attempt(1, "failed", verify1, 5000), attempt(2, "running", verify2, 1200)] },
    ],
    cursor: { stageId: "verify", state: "running", input: null, activatedBy: null },
    worktreeDir: "/fixture/worktree", createdAt: iso(9000),
  } as unknown as Pipeline;
}

const flows = [{ id: "flow-review", rounds: [{ n: 1, verdict: "APPROVE", reviewerPath: null, reviewerConversationId: null, startedAt: iso(3500) }] }] as unknown as Flow[];

function task(id: string, status: TaskStatus, text: string): BoardTask {
  return { id, project: "fixture", text, status, placement: "unplaced", assignments: [], createdAt: iso(9000), updatedAt: iso(600), revision: REV(1) } as BoardTask;
}

const idlePorts: TaskMutationPorts = { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} };
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(pipelines: Pipeline[], status: TaskStatus = "assigned") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (next: Pipeline[]) => flushSync(() => root.render(
    <KanbanBoard
      project="fixture"
      groups={[]}
      manual={[]}
      files={files}
      flows={flows}
      pipelines={next}
      tasks={[]}
      allTasks={[task("t-search", status, "Restore search results after the index rebuild")]}
      drafts={[]}
      now={NOW}
      loaded
      catalogFailures={0}
      selection={new Set()}
      onOpenConversations={() => {}}
      seatRefs={null}
      mutationPorts={idlePorts}
    />,
  ));
  render(pipelines);
  return { host, render };
}

const card = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".card")].find((element) => element.getAttribute("data-id") === "task:t-search")!;
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};
const { openStages, openTechnical, stage: stageOn } = cardMenuDom(click);

/* The graph stands in the Stages sheet; the card draws none (docs/design/task-card-no-inline-conversations.md §3). */
const openGraph = async (host: HTMLElement) => {
  openStages(host, card(host));
  await tick();
  click(host.querySelector("[data-stages-sheet] [data-sheet-graph]"));
};
const graphView = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-stages-sheet] .gs-graph")!;
const helperAttempt = (n: number, file: FileEntry, startedAgo: number) => attempt(n, "passed", file, startedAgo, { historical: true, activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } });

test("an open card lists its pipeline's stages and draws no graph; the graph stands in the Stages sheet, and the card stays as it was", async () => {
  const { host, render } = mount([searchPipeline()]);
  await tick();
  expect(card(host).querySelector(".pnode, .pgraph, [data-graph]")).toBeNull();
  expect([...card(host).querySelectorAll("[data-full-chain] [data-stage]")].map((chip) => chip.getAttribute("data-stage")).filter((stage, index, all) => all.indexOf(stage) === index)).toEqual(["merge", "verify", "review", "implement"]);
  /* Newest run first, what comes next over it, and the state once: on the run at work. */
  expect([...card(host).querySelectorAll("[data-full-chain] [data-talk]")].map((row) => `${row.getAttribute("data-stage")}:${row.getAttribute("data-state")}`)).toEqual(["verify:run", "review:done", "implement:done", "verify:back", "implement:done"]);
  expect(card(host).querySelector("[data-full-chain] > li")?.hasAttribute("data-ahead")).toBe(true);
  expect(card(host).querySelectorAll("[data-stage-live]")).toHaveLength(1);
  const before = card(host).querySelector("[data-task-agents]")!.innerHTML;
  await openGraph(host);
  await tick();
  expect(host.querySelector("[data-stages-sheet]")?.getAttribute("data-stages-sheet")).toBe("p-search");
  expect(host.querySelector("[data-sheet-graph]")?.getAttribute("aria-pressed")).toBe("true");
  expect(graphView(host).querySelectorAll(".pnode")).toHaveLength(4);
  expect(card(host).querySelector(".pnode, .pgraph, [data-graph]")).toBeNull();
  expect(card(host).querySelector("[data-task-agents]")!.innerHTML).toBe(before);
  render([searchPipeline()]);
  await tick();
  expect(graphView(host).querySelectorAll(".pnode")).toHaveLength(4);
});

test("the opened graph shows each stage's state, the pass edges, the fail edge back with its spent budget, and review rounds", async () => {
  const { host } = mount([searchPipeline()]);
  await tick();
  await openGraph(host);
  await tick();
  const section = graphView(host);
  const nodes = [...section.querySelectorAll<HTMLElement>(".pnode")];
  expect(nodes.map((node) => node.dataset.stage)).toEqual(["implement", "review", "verify", "merge"]);
  expect(nodes.map((node) => node.querySelector(".pstate")?.textContent)).toEqual(["passed", "passed", "running", "waiting"]);
  expect(nodes[2]!.className).toContain("tone-active");
  /* A waiting stage's node is a live control; a press selects its tab, and the label says so. */
  expect(nodes[3]!.getAttribute("aria-disabled")).toBeNull();
  expect(nodes[3]!.getAttribute("aria-label")).toContain("Show its pane");
  expect(nodes[3]!.getAttribute("aria-label")).not.toContain("Open its");
  /* One attempt caption (#1892): the number rides the name from the second attempt. */
  expect(nodes.map((node) => node.querySelector(".pattempt")?.textContent ?? null)).toEqual([" · 2", null, " · 2", null]);
  expect(nodes[0]!.querySelector(".pdetail")).toBeNull();
  expect(nodes[1]!.querySelector(".rounds-mark")?.getAttribute("data-rounds")).toBe("1");
  /* Only the pass chain is wired; the fail edge back folds into Verify's strip
     (docs/design/pipeline-graph-loops.md), so no wire runs back around the graph. */
  const edges = [...section.querySelectorAll<SVGPathElement>(".pedge")];
  expect(edges.map((edge) => edge.getAttribute("data-edge"))).toEqual(["implement:pass:review", "review:pass:verify", "verify:pass:merge"]);
  expect(section.querySelector(".pedge.back")).toBeNull();
  /* Counts come from `activatedBy` and nothing else: this record carries the
     provenance of the one fail return only, so no wire has a number, and a
     source whose only other exit is its strip no longer names its pass side. */
  expect(section.querySelectorAll(".pelabel")).toHaveLength(0);
  const strip = section.querySelector<HTMLElement>('[data-strip="verify:fail:implement"]')!;
  expect([strip.dataset.stripShape, strip.dataset.stripFired, strip.dataset.stripMax]).toEqual(["return", "1", "2"]);
  expect(strip.querySelector(".sname")?.textContent).toBe("back to Implement");
  /* One round fired and its rework passed; the other round of the budget is left. */
  expect(strip.querySelector(".sdots")?.getAttribute("data-dots")).toBe("ok left");
  expect(strip.className).not.toContain("spent");
  expect(nodes[2]!.className).toContain("has-strip");
});

/* The agent the agent window shows, once its first read settled. */
async function inWindow(host: HTMLElement): Promise<string | null> {
  for (let waited = 0; waited < 3000; waited += 10) {
    const key = host.querySelector("[data-agent-window] .reader-slot:not([data-incoming]) [data-kanban-reader]")?.getAttribute("data-kanban-reader");
    if (key) return key;
    await tick(10);
  }
  return null;
}

test("with a helper conversation adopted last on Implement, the graph keeps the engine's budget and attempt count, and the node a click opens is the one marked", async () => {
  const helper = conversation("implement-helper");
  files.push(helper);
  try {
    const record = searchPipeline();
    record.runs[0]!.attempts.push(helperAttempt(3, helper, 3000) as never);
    const { host } = mount([record]);
    await tick();
    await openGraph(host);
    await tick();
    expect(graphView(host).querySelector<HTMLElement>('[data-strip="verify:fail:implement"]')?.dataset.stripFired).toBe("1");
    expect(graphView(host).querySelector('.pnode[data-stage="implement"] .pattempt')?.textContent).toBe(" · 2");
    click(graphView(host).querySelector('.pnode[data-stage="implement"]'));
    await tick();
    /* The node selects its stage in the sheet, whose pane holds the marked attempt's conversation; no window opens. */
    expect(host.querySelector("[data-agent-window]")).toBeNull();
    expect(host.querySelector('[data-stages-sheet] .pane[data-stage="implement"] [data-kanban-reader]')?.getAttribute("data-kanban-reader")).toBe("conversation_implement-2");
    expect(card(host).querySelector("[data-kanban-reader]")).toBeNull();
    expect(graphView(host).querySelector('.pnode[data-stage="implement"]')?.getAttribute("aria-pressed")).toBe("true");
    click(host.querySelector("[data-sheet-close]"));
    await tick();
    /* The helper stays reachable, listed as what it is in the technical details. */
    openTechnical(card(host));
    const helpers = [...card(host).querySelectorAll('details.history [data-past-kind="helper"] .lbl')].map((node) => node.textContent);
    expect(helpers).toEqual(["Implement · helper conversation 1"]);
    expect(card(host).querySelector("details.history .hsub")?.textContent).toBe("Helper conversations · 1");
  } finally {
    files.pop();
  }
});

test("an edge is marked live only when the stage's own new attempt arrives through it, a helper adoption marks nothing, and the mark clears on time through later changes", async () => {
  const { host, render } = mount([searchPipeline()]);
  await tick();
  await openGraph(host);
  await tick();
  render([searchPipeline()]);
  await tick();
  expect(graphView(host).querySelector(".pstrip.live")).toBeNull();

  /* A helper adopted with the fail edge's provenance copied onto it. */
  const adopted = searchPipeline();
  adopted.runs[0]!.attempts.push(helperAttempt(3, conversation("implement-helper"), 900) as never);
  render([adopted]);
  await tick();
  expect(graphView(host).querySelector(".pstrip.live")).toBeNull();

  /* Implement's own third attempt, activated by Verify failing. */
  const retried = searchPipeline();
  retried.runs[0]!.attempts.push(helperAttempt(3, conversation("implement-helper"), 900) as never, attempt(4, "running", conversation("implement-4"), 10, { activatedBy: { stageId: "verify", attempt: 2, edge: "fail" } }) as never);
  render([retried]);
  await tick();
  /* The fail edge folds into Verify's strip, which takes the live mark. */
  const liveStrip = graphView(host).querySelector<HTMLElement>(".pstrip.live")!;
  expect(liveStrip.dataset.strip).toBe("verify:fail:implement");
  /* The second return spends the budget: its rework is at work and no hollow dot is left. */
  expect(liveStrip.dataset.stripFired).toBe("2");
  expect(liveStrip.className).toContain("spent");
  expect(liveStrip.querySelector(".sdots")?.getAttribute("data-dots")).toBe("ok next");

  /* Within the window the record changes again with nothing attributed. */
  await tick(400);
  const later = searchPipeline();
  later.runs[0]!.attempts.push(helperAttempt(3, conversation("implement-helper"), 900) as never, attempt(4, "running", conversation("implement-4"), 10, { activatedBy: { stageId: "verify", attempt: 2, edge: "fail" } }) as never);
  later.runs[1]!.attempts.push(attempt(2, "running", conversation("review-2"), 5) as never);
  render([later]);
  await tick();
  expect(graphView(host).querySelector(".pstrip.live")).toBeTruthy();
  await tick(2_300);
  expect(graphView(host).querySelector(".pstrip.live")).toBeNull();
});

test("a review stage with five rounds draws the latest round and a count of the earlier ones, and names every round in its label", async () => {
  const record = searchPipeline();
  const manyRounds = [{ id: "flow-review", rounds: ["REQUEST_CHANGES", "REQUEST_CHANGES", "REQUEST_CHANGES", "REQUEST_CHANGES", "APPROVE"].map((verdict, index) => ({ n: index + 1, verdict, reviewerPath: null, reviewerConversationId: null, startedAt: iso(3500 - index * 60) })) }] as unknown as Flow[];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(
    <KanbanBoard project="fixture" groups={[]} manual={[]} files={files} flows={manyRounds} pipelines={[record]} tasks={[]}
      allTasks={[task("t-search", "assigned", "Restore search results after the index rebuild")]} drafts={[]} now={NOW} loaded catalogFailures={0}
      selection={new Set()} onOpenConversations={() => {}} seatRefs={null} mutationPorts={idlePorts} />,
  ));
  await tick();
  await openGraph(host);
  await tick();
  const review = graphView(host).querySelector<HTMLElement>('.pnode[data-stage="review"]')!;
  /* One circled number for the rounds, in the same vocabulary as the arrows,
     and the hover still names every round (#1743). */
  expect(review.querySelector(".rounds-mark")?.getAttribute("data-rounds")).toBe("5");
  expect(review.querySelector(".rounds-mark .ccircle")?.getAttribute("data-count")).toBe("5");
  expect(review.querySelector(".rounds-mark")?.getAttribute("title")?.split("\n")).toHaveLength(5);
  expect(review.getAttribute("aria-label")).toContain("Round 1: changes requested, Round 2: changes requested, Round 3: changes requested, Round 4: changes requested, Round 5: approved");
});

test("a run of the open card is a control only when it has a conversation to open: not while it is still spawning", async () => {
  const record = searchPipeline();
  record.runs[2]!.attempts.push(attempt(3, "spawning", null, 1, { activatedBy: { stageId: "review", attempt: 1, edge: "pass" } }) as never);
  const { host } = mount([record]);
  await tick();
  const newest = (stage: string) => card(host).querySelector<HTMLElement>(`[data-talk][data-stage="${stage}"]`)!;
  expect(newest("verify").tagName).toBe("DIV");
  expect(newest("implement").tagName).toBe("BUTTON");
  /* Its earlier runs stand under it and still open. */
  expect([...card(host).querySelectorAll('[data-talk][data-stage="verify"]')].map((row) => row.tagName)).toEqual(["DIV", "BUTTON", "BUTTON"]);
});

test("the technical details show a pipeline's latest graph edit, signed by the conversation that made it (graph slice 1)", async () => {
  const edited = {
    ...searchPipeline(),
    graphEdits: [
      { seq: 1, at: iso(900), actor: { kind: "operator" }, action: "set-edge", stageId: "review", pipelineState: "running", effect: "applied", appliesFromAttempt: null, summary: "set the pass edge of review to verify" },
      { seq: 2, at: iso(300), actor: { kind: "agent", role: "orchestrator", conversationId: "conversation_orchestrator" }, action: "override-stage", stageId: "verify", pipelineState: "running", effect: "pending-next-attempt", appliesFromAttempt: 3, summary: "changed prompt of stage verify; applies from attempt 3" },
    ],
  } as unknown as Pipeline;
  const { host, render } = mount([searchPipeline()]);
  await tick();
  openTechnical(card(host));
  expect(card(host).querySelector(".graph-edit")).toBeNull();
  render([edited]);
  await tick();
  const line = card(host).querySelector<HTMLElement>(".graph-edit")!;
  expect(line.dataset.graphEdit).toBe("2");
  expect(line.dataset.graphEditActor).toBe("agent");
  /* The role signs the line; the raw conversation id is gone (#1765). */
  expect(line.textContent).toContain("Orchestrator");
  expect(line.textContent).not.toContain("conversation_orchestrator");
  expect(line.textContent).toContain("changed verify · applies from attempt 3");
  expect(line.getAttribute("title")).toBe("changed prompt of stage verify; applies from attempt 3");
});

test("a stopped lane shows on its open card what its stage reported, findings most severe first (graph slice 2)", async () => {
  const base = searchPipeline();
  const verdict = {
    status: "fail",
    findings: ["P0 — the fence is missing", "P1 — the retry loop never ends", "P2 — a nit", "P3 — spelling"],
    rankedFindings: [
      { severity: "P0", text: "the fence is missing" },
      { severity: "P1", text: "the retry loop never ends" },
      { severity: "P2", text: "a nit" },
      { severity: "P3", text: "spelling" },
    ],
  };
  base.runs[2]!.attempts[1]!.verdict = verdict as never;
  const reported = {
    ...base, state: "needs_decision",
    stageReports: [
      { seq: 1, at: iso(900), actor: { kind: "agent", role: "builder", conversationId: "conversation_implement" }, stageId: "implement", attempt: 2, status: "pass", findings: 0, replaces: null, summary: "Built it." },
      { seq: 2, at: iso(300), actor: { kind: "agent", role: "verifier", conversationId: "conversation_verify" }, stageId: "verify", attempt: 2, status: "fail", findings: 4, replaces: null, summary: "Four findings left." },
    ],
  } as unknown as Pipeline;
  const { host, render } = mount([searchPipeline()]);
  await tick();
  /* A lane at work names its stage and nothing of an earlier report. */
  expect(card(host).querySelector(".stage-report, .stage-findings")).toBeNull();
  render([reported]);
  await tick();

  const line = card(host).querySelector<HTMLElement>(".stage-report")!;
  expect(line.dataset.stageReport).toBe("2");
  expect(line.dataset.stageReportActor).toBe("agent");
  expect(line.dataset.stageReportStatus).toBe("fail");
  /* Role, outcome and age — no raw conversation id on the card (#1765). */
  expect(line.textContent).toContain("Verifier failed");
  expect(line.textContent).not.toContain("conversation_verify");
  expect(line.getAttribute("title")).toBe("Four findings left.");

  const findings = card(host).querySelector<HTMLElement>(".stage-findings")!;
  expect(findings.dataset.stageFindings).toBe("4");
  expect([...findings.querySelectorAll("li[data-severity]")].map((item) => [
    item.getAttribute("data-severity"),
    item.querySelector(".text")?.textContent,
  ])).toEqual([
    ["P0", "the fence is missing"],
  ]);
  expect(findings.querySelector(".more")?.textContent).toContain("3 more findings");
});

/* ── Naming the pipelines of one task (#1765) ──────────────────────────── */

/** One pipeline of the shared task, named by what it was created to do. */
function namedPipeline(id: string, task: string, state: string, endedAgo: number | null): Pipeline {
  return {
    id, task, taskIds: ["t-search"], project: "fixture", state,
    stages: [stage("critique", "reviewer", "fix"), stage("fix", "builder", null)],
    runs: [
      { stageId: "critique", attempts: [attempt(1, "passed", review1, 6000)] },
      { stageId: "fix", attempts: [attempt(1, state === "running" ? "running" : "passed", implement1, 5000)] },
    ],
    cursor: { stageId: "fix", state: "running", input: null, activatedBy: null },
    worktreeDir: `/fixture/${id}`, createdAt: iso(9000),
    closedAt: endedAgo === null ? null : iso(endedAgo),
  } as unknown as Pipeline;
}

/** Two running pipelines and three completed ones, all on the same task. */
const manyPipelines = (): Pipeline[] => [
  namedPipeline("p-live-1", "Rework the stage pills so a row says what it does\nSecond line nobody reads on the card.", "running", null),
  namedPipeline("p-live-2", "Remove the legacy drawers under the columns", "running", null),
  namedPipeline("p-done-1", "Name the completed pipelines of a task", "completed", 1_200),
  namedPipeline("p-done-2", "Drop the raw conversation id from the report line", "completed", 600),
  namedPipeline("p-done-3", "Fold the finished rows behind their count", "completed", 3_600),
];

const chains = (host: HTMLElement) => [...card(host).querySelectorAll<HTMLElement>("[data-full-chain]")].map((row) => row.dataset.fullChain);

const folds = (host: HTMLElement) => [...card(host).querySelectorAll<HTMLElement>("[data-work-fold]")];

test("a task with several pipelines names each one over its own runs, and the finished ones are a line each", async () => {
  const { host } = mount(manyPipelines());
  await tick();
  expect(chains(host)).toEqual(["p-live-1", "p-live-2"]);
  expect(folds(host).map((fold) => fold.querySelector(".wk-name > b")?.textContent).slice(0, 2)).toEqual([
    "Rework the stage pills so a row says what it does",
    "Remove the legacy drawers under the columns",
  ]);
  const over = folds(host).slice(2);
  expect(over.map((fold) => fold.dataset.workFold).sort()).toEqual(["p-done-1", "p-done-2", "p-done-3"]);
  expect(over.map((fold) => fold.querySelector(".wk-head")!.getAttribute("aria-expanded"))).toEqual(["false", "false", "false"]);
  click(over[0]!.querySelector(".wk-head"));
  await tick();
  expect(chains(host)).toEqual(["p-live-1", "p-live-2", over[0]!.dataset.workFold!]);
});

test("a closed card draws a chain for each unfinished pipeline and counts the finished ones", async () => {
  setKanbanCardsOpenByDefault(false);
  try {
    const { host } = mount(manyPipelines());
    await tick();
    expect(card(host).dataset.collapsed).toBe("1");
    expect([...card(host).querySelectorAll<HTMLElement>("[data-card-lane]")].map((lane) => lane.dataset.cardLane)).toEqual(["p-live-1", "p-live-2"]);
    expect(card(host).querySelectorAll("[data-chain]")).toHaveLength(2);
    expect(card(host).querySelector(".bc-others")?.textContent).toBe("Finished: 3 pipelines");
  } finally {
    setKanbanCardsOpenByDefault(true);
  }
});

/* One pipeline that stands on `stageId`. */
function headPipeline(state: string, stageId: string, attemptState: string | null, over: Record<string, unknown> = {}): Pipeline {
  return {
    id: "p-search", task: "Keep the header to one statement of state", taskIds: ["t-search"], project: "fixture", state,
    stages: [stage(stageId, "builder", "review"), stage("review", "reviewer", null, { onFail: { to: stageId, maxRounds: 2 } })],
    runs: attemptState ? [{ stageId, attempts: [attempt(1, attemptState, implement1, 1200)] }] : [],
    cursor: attemptState ? { stageId, state: attemptState === "needs_decision" ? "running" : attemptState, input: null, activatedBy: null } : null,
    worktreeDir: "/fixture/worktree", createdAt: iso(9000), ...over,
  } as unknown as Pipeline;
}

/* The state is said once: by the dot and the line on the stage the work stands on. */
const HEAD_CASES: Array<{ name: string; pipeline: () => Pipeline; doing: string; en: RegExp; uk: RegExp }> = [
  { name: "running", pipeline: () => headPipeline("running", "green", "running"), doing: "run", en: /^Working on Green$/, uk: /^Працює на Green$/ },
  { name: "paused", pipeline: () => headPipeline("paused", "green", "running", { pausedState: "running" }), doing: "pause", en: /^Paused.*20m ago/, uk: /^На паузі.*20\sхв тому/ },
  { name: "draft", pipeline: () => headPipeline("draft", "build", null), doing: "wait", en: /Not started/i, uk: /Не запущено/i },
  { name: "needs_decision", pipeline: () => headPipeline("needs_decision", "banter-trigger-round2", "needs_decision"), doing: "fail", en: /./, uk: /./ },
  { name: "completed", pipeline: () => headPipeline("completed", "build", "passed", { cursor: null, closedAt: iso(300) }), doing: "done", en: /./, uk: /./ },
];

for (const locale of ["en", "uk"] as const) {
  for (const entry of HEAD_CASES) {
    test(`a ${entry.name} pipeline states itself once on the open card, in ${locale}`, async () => {
      setLocale(locale);
      try {
        const { host } = mount([entry.pipeline()]);
        await tick();
        expect(card(host).dataset.doing).toBe(entry.doing);
        const said = [...card(host).querySelectorAll('[data-work-fold="p-search"] .wk-now')].map((node) => node.textContent!);
        expect(said).toHaveLength(1);
        expect(said[0]).toMatch(entry[locale]);
      } finally {
        setLocale("en");
      }
    });
  }
}

test("the open card counts its conversations, and a parked lane its seat owns leaves the card's edge plain", async () => {
  const running = mount([searchPipeline()]);
  await tick();
  expect(card(running.host).dataset.attention).toBeUndefined();
  expect(card(running.host).querySelector(".wk-columns > span")?.textContent).toBe("5 conversations, newest first");
  expect(card(running.host).querySelector(".wk-count")).toBeNull();

  const parked = mount([{ ...searchPipeline(), state: "needs_decision" } as Pipeline]);
  await tick();
  /* «Needs you» holds forms only (operator, 2026-12-04): the stop is its seat's. */
  expect(card(parked.host).dataset.attention).toBeUndefined();
  expect(card(parked.host).querySelector("[data-card-answer]")).toBeNull();
});

test("after an engine override a stage that never ran draws its new model, and a launched stage keeps the one it runs on", async () => {
  const astra = { roleId: "cleaner", engine: "codex", model: "gpt-6.3-astra", effort: "high", access: "read-write", promptScaffold: null };
  const opus = { ...astra, engine: "claude", model: "opus" };
  /* `merge` never ran; `verify` runs attempt 2 on Opus (the fixture's launch). */
  const lane = (mergeRole: object, verifyRole: object) => {
    const record = searchPipeline();
    record.stages = record.stages.map((item) => item.id === "merge" ? { ...item, effectiveRole: mergeRole } : item.id === "verify" ? { ...item, effectiveRole: verifyRole } : item) as never;
    return record;
  };
  const glyph = (host: HTMLElement, stageId: string) => stageOn(card(host), stageId)!.querySelector(".mglyph")?.getAttribute("data-glyph");
  /* A run names its model on the opened card; a stage with none is a name there and has its model on the closed card's chain. */
  const { host, render } = mount([lane(astra, opus)]);
  await tick();
  expect([glyph(host, "merge"), glyph(host, "verify")]).toEqual([undefined, "opus"]);
  /* The override reaches the client as a new record; no reload. */
  render([lane(opus, astra)]);
  await tick();
  expect(glyph(host, "verify")).toBe("opus");
  setKanbanCardsOpenByDefault(false);
  try {
    const closed = mount([lane(astra, opus)]);
    await tick();
    expect([glyph(closed.host, "merge"), glyph(closed.host, "verify")]).toEqual(["astra", "opus"]);
    closed.render([lane(opus, astra)]);
    await tick();
    expect([glyph(closed.host, "merge"), glyph(closed.host, "verify")]).toEqual(["opus", "opus"]);
  } finally {
    setKanbanCardsOpenByDefault(true);
  }
});
