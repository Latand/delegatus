import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRequire } from "node:module";
import type { Root } from "react-dom/client";

import { cpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import { laneRouteKey } from "@/lib/attention/routeTypes";
import type { FilesWorkLinks, ResolvedWorkLinks, WorkLink } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";

/*
 * The one pipeline block (#2072 slice 3, docs/design/phone-kanban.md §3.13,
 * docs/design/desktop-flat-cards.md §4) at its three densities: the same stage
 * names, state words and loop words everywhere, a card line that is passive
 * and folds to fit, a task row whose head says its state once, and the answer
 * given in place. Invented records; nothing is fetched.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, localStorage: dom.localStorage,
  ResizeObserver: undefined,
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; } });
/* Every commit queues a React scheduler task that reads `window.event`. On a
   loaded machine the scheduler yields between chunks and a timer can run
   first, so the globals stay until an idle task runs: the scheduler runs it
   only after every queued render and effect task. */
const scheduler = createRequire(import.meta.url)("scheduler") as {
  unstable_IdlePriority: number;
  unstable_scheduleCallback: (priority: number, callback: () => void) => unknown;
};
const schedulerIdle = () => new Promise<void>((resolve) => { scheduler.unstable_scheduleCallback(scheduler.unstable_IdlePriority, () => resolve()); });
afterAll(async () => {
  await schedulerIdle();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await schedulerIdle();
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { PipelineBlock, PipelineStateLine, stageAt } = await import("./PipelineBlock");
const { summarizePipeline } = await import("@/components/kanban/kanbanModel");
const { WorkLinksProvider } = await import("@/components/workLinks/workLinksContext");
const { setLocale, translate } = await import("@/lib/i18n");
const { stageNames } = await import("./pipelineModel");
const { pipelineProgress } = await import("@/components/kanban/PipelineSection");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  setLocale("en");
});

const NOW_MS = Date.parse("2026-09-23T12:00:00Z");
const iso = (secondsAgo: number) => new Date(NOW_MS - secondsAgo * 1000).toISOString();
const role = (roleId: string) => ({ roleId, engine: roleId === "reviewer" ? "codex" : "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null });
const stage = (id: string, roleId: string, next: string | null, over: Record<string, unknown> = {}) => ({ id, kind: "run", role: { roleId }, prompt: "", next, onFail: null, effectiveRole: role(roleId), ...over });
const attempt = (n: number, state: string, startedAgo: number, over: Record<string, unknown> = {}) => ({
  n, state, effectiveRole: role("builder"), launchId: null, conversationId: `conversation_${n}_${state}`, sessionId: null, agentPath: `/fixture/${n}-${state}.jsonl`, paneId: null, flowId: null,
  startedAt: iso(startedAgo), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null, ...over,
});

/* Four stages, the fail edge from Verify back to Implement fired once of two, Verify running again. */
function searchPipeline(over: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "p-search", task: "Restore search results after the index rebuild", taskIds: [], project: "fixture", state: "running",
    stages: [stage("implement", "builder", "review"), stage("review", "reviewer", "verify"), stage("verify", "verifier", "merge", { onFail: { to: "implement", maxRounds: 2 } }), stage("merge", "cleaner", null)],
    runs: [
      { stageId: "implement", attempts: [attempt(1, "passed", 7200), attempt(2, "passed", 4000, { activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } })] },
      { stageId: "review", attempts: [attempt(1, "passed", 3600)] },
      { stageId: "verify", attempts: [attempt(1, "failed", 5000), attempt(2, "running", 1200)] },
    ],
    cursor: { stageId: "verify", state: "running", input: null, activatedBy: null },
    createdAt: iso(9000), closedAt: null,
    ...over,
  } as unknown as Pipeline;
}
/* Verify came back failed with one ranked finding, and the lane waits on the operator. */
const parked = () => searchPipeline({
  state: "needs_decision",
  runs: searchPipeline().runs.map((run) => (run.stageId === "verify"
    ? { ...run, attempts: [run.attempts[0]!, { ...run.attempts[1]!, state: "failed", startedAt: iso(3000), completedAt: iso(2460), verdict: { status: "fail", findings: ["P1 — the alias swaps early"], rankedFindings: [{ severity: "P1", text: "the alias swaps early" }] } }] }
    : run)),
} as Partial<Pipeline>);

const link = (number: number, over: Partial<WorkLink> = {}): WorkLink => ({
  key: `acme/widgets#${number}`, repository: "acme/widgets", number, kind: "pr", state: "open", url: `https://github.com/acme/widgets/pull/${number}`,
  checkedAt: iso(60), source: "auto", via: ["branch"], ...over,
} as WorkLink);

function mount(node: React.ReactNode, links: Record<string, ResolvedWorkLinks> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const value = { pipelines: links, tasks: {} } as unknown as FilesWorkLinks;
  flushSync(() => root.render(<WorkLinksProvider value={value}>{node}</WorkLinksProvider>));
  return host;
}
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};
const texts = (host: Element, selector: string) => [...host.querySelectorAll(selector)].map((node) => node.textContent);

test("historical follow-up receipts open their task from desktop rows and phone screens", () => {
  const opened: unknown[] = [];
  const listen = (event: Event) => opened.push((event as CustomEvent).detail);
  window.addEventListener("llv:mcp-navigate", listen);
  try {
    for (const lang of ["en", "uk"] as const) for (const density of ["task", "screen"] as const) {
      setLocale(lang);
      const pipeline = Object.assign(searchPipeline(), { reviewBudgetSpent: {
        stageId: "verify", attempt: 2, findings: 1, head: "a".repeat(40), at: iso(60),
        followUp: { taskId: "task-follow-up", title: "Repair retained findings", at: iso(60) },
      } });
      const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density={density} nowMs={NOW_MS} />);
      const link = host.querySelector<HTMLButtonElement>("[data-pipeline-follow-up]");
      expect(link?.textContent).toBe("Repair retained findings");
      expect(link?.disabled).toBe(false);
      click(link);
      expect(opened.at(-1)).toEqual({ kind: "task", id: "task-follow-up" });
    }
    for (const receipt of [undefined, {}, { followUp: {} }, { followUp: { taskId: "", title: "Missing id" } }, { followUp: { taskId: "task-follow-up", title: 42 } }]) {
      const pipeline = Object.assign(searchPipeline(), { reviewBudgetSpent: receipt });
      const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density="task" nowMs={NOW_MS} />);
      expect(host.querySelector("[data-pipeline-follow-up]")).toBeNull();
    }
  } finally {
    window.removeEventListener("llv:mcp-navigate", listen);
    setLocale("en");
  }
});

test.each(["card", "task", "screen"] as const)("%s lanes show their disk wait and clear it after recovery", density => {
  const detail = "waiting for disk space: temp has 0.50 GiB free (needs 2.00 GiB); retries automatically";
  for (const lang of ["en", "uk"] as const) {
    setLocale(lang);
    const waiting = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ state: "provisioning", stateDetail: detail }))} density={density} nowMs={NOW_MS} />);
    expect(waiting.querySelector("[data-pipeline-reason]")?.textContent).toContain(detail);
    const recovered = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ state: "running", stateDetail: null }))} density={density} nowMs={NOW_MS} />);
    expect(recovered.querySelector("[data-pipeline-reason]")).toBeNull();
  }
});

test("every density says what the desktop says: the stage names, the stage state words and the loop words (§5)", () => {
  const pipeline = searchPipeline();
  const summary = summarizePipeline(pipeline);
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
  const names = [...stageNames(t, pipeline).values()];
  expect(names).toEqual(["Implement", "Review", "Verify", "Merge"]);
  const loop = t("kanban.loopTitle", { from: "Verify", to: "Implement", fired: 1, max: 2 });

  const card = mount(<PipelineBlock summary={summary} density="card" nowMs={NOW_MS} />);
  const task = mount(<PipelineBlock summary={summary} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  const screen = mount(<PipelineBlock summary={summary} density="screen" nowMs={NOW_MS} onOpenStage={() => {}} />);
  for (const host of [card, task]) {
    expect(texts(host, ".pb-pill[data-stage] .pb-name")).toEqual(names);
    /* The pill's state is the graph's own word, in its tooltip. */
    expect(host.querySelector<HTMLElement>('.pb-pill[data-stage="verify"]')?.title).toStartWith(`Verify · ${t("kanban.graphState.running")}`);
    /* The fail edge rides the failing pill with the graph's own sentence. */
    const suffix = host.querySelector<HTMLElement>('.pb-pill[data-stage="verify"] .pret')!;
    expect(suffix.textContent).toBe("↺1/2");
    expect(suffix.title).toContain(loop);
  }
  /* The passed stages before the current one fold into one row; opened, every stage has its row. */
  click(screen.querySelector("[data-passed-fold]"));
  /* A stage row names its attempt from the second one, in the one caption (#1892). */
  expect(texts(screen, ".pb-stage[data-stage] .pb-name")).toEqual(["Implement · 2", "Review", "Verify · 2", "Merge"]);
  expect(texts(screen, ".pb-stage[data-stage] .pb-attempt")).toEqual([" · 2", " · 2"]);
  expect(texts(screen, ".pb-stage[data-stage] .pb-stage-state")).toEqual(["passed", "passed", "running", "pending"].map((word) => t(`kanban.graphState.${word}` as Parameters<typeof translate>[1])));
  expect(screen.querySelector<HTMLElement>('.pb-stage[data-stage="verify"] .pret')?.title).toContain(loop);
  expect(texts(screen, ".pb-loops li")).toEqual([`↺ ${t("kanban.loopRest", { from: "Verify", to: "Implement", count: 2 })}`]);
});

/* #5088: the operator answered Verify's question; the engine recorded the answer with a pending continuation. */
test("an answer waiting for its stage's launch reads waiting on that stage, never running, and says the delivery there", () => {
  for (const lang of ["en", "uk"] as const) for (const state of ["pending", "spawning"] as const) {
    setLocale(lang);
    const asked = { ...attempt(2, "needs_decision", 1200), completedAt: iso(600), verdict: { status: "needs_decision", findings: [] }, report: { summary: "Keep the alias?" } };
    const answered = searchPipeline({
      runs: searchPipeline().runs.map((run) => (run.stageId === "verify"
        ? { ...run, attempts: [run.attempts[0]!, asked, { ...attempt(3, state, 0), startedAt: null, conversationId: null, agentPath: null, decisionAnswerId: "board-answer-1" }] }
        : run)),
      decisionAnswers: [{ clientRequestId: "board-answer-1", expectedRevision: "r", stageId: "verify", attempt: 2, nextAttempt: 3, question: "Keep the alias?", answer: "Yes.", actor: { kind: "operator" }, at: iso(30) }],
    } as unknown as Partial<Pipeline>);
    const host = mount(<PipelineBlock summary={summarizePipeline(answered)} density="screen" nowMs={NOW_MS} />);
    const row = host.querySelector<HTMLElement>('.pb-stage[data-stage="verify"]')!;
    const delivery = host.querySelectorAll<HTMLElement>("[data-lane-answer-delivery]");
    /* One delivery line, in the stage's own body, in place of its running line. */
    expect([...delivery].map((line) => [line.dataset.laneAnswerDelivery, row.contains(line)])).toEqual([[state === "pending" ? "waiting" : "starting", true]]);
    expect(row.querySelector("[data-stage-now]")).toBeNull();
    if (state === "pending") {
      expect(row.getAttribute("data-stage-state")).toBe("pending");
      expect(row.querySelector(".pb-stage-state")?.textContent).toBe(translate(lang, "kanban.graphState.pending"));
      expect(row.textContent).not.toContain(translate(lang, "kanban.graphState.running"));
    } else {
      /* Launching with the answer: the stage starts, and its row says it runs. */
      expect(row.querySelector(".pb-stage-state")?.textContent).toBe(translate(lang, "kanban.graphState.running"));
    }
    for (const root of roots.splice(0)) flushSync(() => root.unmount());
    host.remove();
  }
});

test("a paused pipeline keeps its held stage neutral without requesting attention (#2279)", () => {
  for (const lang of ["en", "uk"] as const) {
    setLocale(lang);
    const paused = searchPipeline({ state: "paused", pausedState: "running" } as Partial<Pipeline>);
    const host = mount(<PipelineBlock summary={summarizePipeline(paused)} density="screen" nowMs={NOW_MS} />);
    const held = host.querySelector('.pb-stage[data-stage="verify"]');

    expect(held?.getAttribute("data-stage-held")).toBe("1");
    expect(held?.classList.contains("tone-idle")).toBe(true);
    expect(held?.classList.contains("tone-needs")).toBe(false);
    expect(held?.querySelector(".pb-stage-state")?.textContent).toBe(translate(lang, "pipelineState.paused"));
    expect(held?.querySelector(".mglyph")?.getAttribute("data-glyph-state")).toBe("waiting");
    expect(held?.querySelector(".mglyph")?.hasAttribute("data-live")).toBe(false);
  }
});

test("the column-balance reader finds every stage pill through its current name element (#2299)", () => {
  const host = mount(<PipelineBlock summary={summarizePipeline(searchPipeline())} density="card" nowMs={NOW_MS} />);
  const pills = [...host.querySelectorAll<HTMLElement>(".pb-pill[data-stage]")];

  expect(pills.length).toBeGreaterThan(0);
  expect(pills.map((pill) => pill.querySelector(".pb-name")?.textContent ?? null)).not.toContain(null);
  expect(pills.map((pill) => pill.querySelector(".pb-name")?.textContent)).toEqual(["Implement", "Review", "Verify", "Merge"]);
});

test.each(["en", "uk"] as const)("the existing status shows who holds a merge and returns to its original text on release (%s)", lang => {
  setLocale(lang);
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(lang, key, params);
  const actors = [
    ["creator", "merge held by creator", "злиття призупинив автор"],
    ["project seat", "merge held by project seat", "злиття призупинив сіт проєкту"],
    ["operator", "merge held by operator", "злиття призупинив оператор"],
  ] as const;
  const completed = searchPipeline({ state: "completed", cursor: null, closedAt: iso(30), runs: [] });
  for (const lane of [searchPipeline(), completed, { ...completed, merge: { state: "queued", requestedAt: iso(30) } as Pipeline["merge"] }]) {
    const progress = () => pipelineProgress(t, summarizePipeline(lane), stage => stage.id);
    const card = () => mount(<PipelineBlock summary={summarizePipeline(lane)} density="card" nowMs={NOW_MS} />).textContent;
    const original = [progress(), card()];
    for (const [actor, en, uk] of actors) {
      lane.mergeHeldBy = actor;
      const text = lang === "en" ? en : uk;
      expect(progress()).toBe(original[0] + " · " + text);
      expect(card()).toContain(text);
      const task = mount(<PipelineBlock summary={summarizePipeline(lane)} density="task" nowMs={NOW_MS} />);
      expect(task.querySelector(".pb-merge")?.textContent).toBe(text);
      expect(task.querySelector("[data-merge-note]")).toBeNull();
      delete lane.mergeHeldBy;
      expect([progress(), card()]).toEqual(original);
    }
  }
});

test.each(["card", "task"] as const)("CPU waiting preserves %s work links and stage controls", density => {
  const pipeline = searchPipeline({ stateDetail: cpuQueueDetail(2, 7 * 60_000) });
  for (const lang of ["en", "uk"] as const) {
    setLocale(lang);
    const opened: string[] = [];
    const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density={density} nowMs={NOW_MS} onOpenStage={(_pipeline, stage) => opened.push(stage.id)} />, {
      "p-search": { links: [link(41)], noPr: false } as ResolvedWorkLinks,
    });
    expect(host.querySelector("[data-cpu-queue]")?.textContent).toBe(translate(lang, "kanban.progress.cpuQueue", { ordinal: "2nd", position: 2, minutes: 7, priority: translate(lang, "kanban.priority.normal") }));
    expect(host.textContent).toContain("#41");
    if (density === "task") {
      click(host.querySelector('button.pb-pill[data-stage="implement"]'));
      expect(opened).toEqual(["implement"]);
    }
  }
});

test("stage names stay the pipeline's in Ukrainian, and the state words are the desktop's Ukrainian words", () => {
  setLocale("uk");
  const summary = summarizePipeline(parked());
  const host = mount(<PipelineBlock summary={summary} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(texts(host, ".pb-pill[data-stage] .pb-name")).toEqual(["Implement", "Review", "Verify", "Merge"]);
  expect(host.querySelector(".pstate-word")?.textContent).toBe(translate("uk", "pipelineState.needs_decision"));
});

test("a card line given an opener makes each stage with an agent a button that opens it, and leaves the rest text (2026-10-16)", () => {
  const summary = summarizePipeline(searchPipeline());
  const opened: Array<[string, string]> = [];
  const host = mount(<PipelineBlock summary={summary} density="card" nowMs={NOW_MS} onOpenStage={(pipeline, stage) => opened.push([pipeline.id, stage.id])} />);
  /* Implement, Review and Verify have run; Merge waits with no agent and no form on a closed card. */
  expect([...host.querySelectorAll("button.pb-pill[data-stage]")].map((pill) => pill.getAttribute("data-stage"))).toEqual(["implement", "review", "verify"]);
  expect(host.querySelector('span.pb-pill[data-stage="merge"]')).not.toBeNull();
  expect(host.querySelector('[data-stage="merge"]')?.getAttribute("role")).toBeNull();
  expect(host.querySelector('button.pb-pill[data-stage="verify"]')?.getAttribute("aria-label")).toContain("Verify");
  click(host.querySelector('button.pb-pill[data-stage="verify"]'));
  click(host.querySelector('button.pb-pill[data-stage="implement"]'));
  expect(opened).toEqual([["p-search", "verify"], ["p-search", "implement"]]);
});

test("a card line inside one button marks the pills that hold an agent and resolves a tap against them; a lane managed elsewhere opens nothing", () => {
  const summary = summarizePipeline(searchPipeline());
  const opened: string[] = [];
  const host = mount(<PipelineBlock summary={summary} density="card" nowMs={NOW_MS} stagesInFace onOpenStage={(_pipeline, stage) => opened.push(stage.id)} />);
  expect(host.querySelectorAll("button")).toHaveLength(0);
  expect([...host.querySelectorAll("[data-stage-open]")].map((pill) => pill.getAttribute("data-stage-open"))).toEqual(["implement", "review", "verify"]);
  /* Pills 22 px tall in a row: a tap 10 px above one reaches it, 12 px does not, and a tap between two takes the nearer. */
  const rects: Record<string, [number, number]> = { implement: [0, 60], review: [64, 120], verify: [124, 190] };
  for (const pill of host.querySelectorAll<HTMLElement>("[data-stage-open]")) {
    const [left, right] = rects[pill.dataset.stageOpen!]!;
    pill.getBoundingClientRect = () => ({ left, right, top: 100, bottom: 122, width: right - left, height: 22, x: left, y: 100 } as DOMRect);
  }
  expect(stageAt(host, 30, 111)).toEqual({ pipelineId: "p-search", stageId: "implement" });
  expect(stageAt(host, 100, 90)).toEqual({ pipelineId: "p-search", stageId: "review" });
  expect(stageAt(host, 100, 133)).toEqual({ pipelineId: "p-search", stageId: "review" });
  expect(stageAt(host, 100, 88)).toBeNull();
  expect(stageAt(host, 100, 134)).toBeNull();
  expect(stageAt(host, 62, 111)).not.toBeNull();
  expect(stageAt(host, 220, 111)).toBeNull();
  const managed = mount(<PipelineBlock summary={summary} density="card" nowMs={NOW_MS} onOpenStage={() => {}} managedOn={{ host: "laptop", note: null, reason: null }} />);
  expect(managed.querySelectorAll("button.pb-pill, [data-stage-open]")).toHaveLength(0);
});

test("the card line is passive: no control in it, the PR as text, the reason in warning words, and a finished lane one muted line", () => {
  const links = { "p-search": { links: [link(2070), link(2061, { kind: "issue", state: null })], noPr: false } } as Record<string, ResolvedWorkLinks>;
  const decision = mount(<PipelineBlock summary={summarizePipeline(parked())} density="card" nowMs={NOW_MS} />, links);
  expect(decision.querySelectorAll("button, a, [role=img]")).toHaveLength(0);
  expect(decision.querySelector("[data-work-links-text]")?.textContent).toBe("#2070+1");
  expect(decision.querySelector("[data-pipeline-reason]")?.textContent).toBe("Verify failed · 1 finding · 41m");
  expect(decision.querySelector(".pb-age")).toBeNull();
  /* The stage's model draws its glyph, and the glyph carries the failure. */
  expect(decision.querySelector('.pb-pill[data-stage="verify"] .mglyph')?.getAttribute("data-glyph-state")).toBe("failed");

  const running = mount(<PipelineBlock summary={summarizePipeline(searchPipeline())} density="card" nowMs={NOW_MS} />);
  expect(running.querySelector("[data-pipeline-reason]")).toBeNull();
  /* The age carries its unit and never reads as a clock (§5 Ages). */
  expect(running.querySelector(".pb-age")?.textContent).toBe("20m");
  expect(running.textContent).not.toMatch(/\b\d{1,2}:\d{2}\b/);

  const paused = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ state: "paused", pausedState: "running" } as Partial<Pipeline>))} density="card" nowMs={NOW_MS} />);
  expect(paused.querySelector(".pb-age")?.textContent).toBe("paused · 20m");

  const done = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ state: "completed", cursor: null, closedAt: iso(1200) } as Partial<Pipeline>))} density="card" nowMs={NOW_MS} />, links);
  expect(done.querySelector(".pb-pills")).toBeNull();
  expect(done.querySelector(".pb-ended")?.textContent).toBe("completed · 20m");
  expect(done.querySelector(".pb-line.ended [data-work-links-text]")?.textContent).toBe("#2070+1");
});

/* happy-dom lays nothing out, so the fold is handed a layout: every step of
   the chain is 80 px wide, the chain has 230 px beside the age and the PR, and
   330 px once it takes the line alone. */
function withFoldLayout(): () => void {
  const proto = dom.HTMLElement.prototype;
  const saved = { client: Object.getOwnPropertyDescriptor(proto, "clientWidth"), scroll: Object.getOwnPropertyDescriptor(proto, "scrollWidth") };
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("fold")) return this.parentElement?.dataset.alone === "1" ? 330 : 230;
      if (this.classList.contains("pb-line")) return 330;
      return 0;
    },
  });
  Object.defineProperty(proto, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains("fold") ? this.children.length * 80 : 0; },
  });
  return () => {
    for (const [name, descriptor] of [["clientWidth", saved.client], ["scrollWidth", saved.scroll]] as const) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[name];
    }
  };
}

test("a board clock tick does not measure settled pills, but a wider stage still refolds the chain", () => {
  const restore = withFoldLayout();
  const observed = new Map<Element, () => void>();
  const originalObserver = G.ResizeObserver;
  G.ResizeObserver = class {
    private targets: Element[] = [];
    constructor(private notify: () => void) {}
    observe(el: Element) { this.targets.push(el); observed.set(el, this.notify); }
    disconnect() { for (const el of this.targets) observed.delete(el); }
  };
  let reads = 0, stepWidth = 12;
  Object.defineProperty(dom.HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains("fold")) return 0;
      reads++;
      return this.children.length * stepWidth;
    },
  });
  try {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    const render = (now: number) => flushSync(() => root.render(
      <PipelineBlock summary={summarizePipeline(searchPipeline())} density="card" nowMs={now} />,
    ));
    render(NOW_MS);
    const initial = reads;
    expect(initial).toBeGreaterThan(0);
    render(NOW_MS + 30_000);
    expect(reads).toBe(initial);
    const step = host.querySelector(".pb-pills.fold .pb-step")!;
    expect(observed.has(step)).toBe(true);
    stepWidth = 160;
    flushSync(() => observed.get(step)!());
    expect(reads).toBeGreaterThan(initial);
    const line = host.querySelector<HTMLElement>(".pb-line")!;
    expect(line.dataset.foldLevel !== "0" || line.dataset.alone === "1").toBe(true);
  } finally {
    G.ResizeObserver = originalObserver;
    restore();
  }
});

test("the card's chain steps down to the widest fold that fits, takes the line alone when none does, and never cuts the current stage", () => {
  const restore = withFoldLayout();
  try {
    const stages = ["plan", "build-api", "review-api", "build-ui", "review-ui", "verify", "docs", "merge"];
    const eight = searchPipeline({
      stages: stages.map((id, index) => stage(id, "builder", stages[index + 1] ?? null)),
      runs: stages.slice(0, 4).map((id, index) => ({ stageId: id, attempts: [attempt(1, index < 3 ? "passed" : "running", 600 - index * 100)] })),
      cursor: { stageId: "build-ui", state: "running", input: null, activatedBy: null },
    } as unknown as Partial<Pipeline>);
    const host = mount(<PipelineBlock summary={summarizePipeline(eight)} density="card" nowMs={NOW_MS} />);
    const line = host.querySelector<HTMLElement>(".pb-line")!;
    /* 640, 480, 320 and 240 px do not fit in 230 px beside the age; alone in
       330 px the third fold (320 px) does. */
    expect(line.dataset.alone).toBe("1");
    expect(line.dataset.foldLevel).toBe("2");
    expect([...line.querySelectorAll(".pb-pills .pb-step > .pb-pill")].map((pill) => pill.querySelector(".pb-name")?.textContent))
      .toEqual(["3", "Build ui", "Review ui", "+3"]);
    /* The age and the PR moved to the line below rather than squeezing the chain. */
    expect(line.querySelector(".pb-age")).toBeNull();
    expect(host.querySelector(".pb-line.sub .pb-age")?.textContent).toBe("5m");
  } finally {
    restore();
  }
});

test("the task row says its state once, drops a title the task already has, and ends its chain line with the lane's chips", () => {
  const links = { "p-search": { links: [], noPr: true } } as Record<string, ResolvedWorkLinks>;
  const same = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ state: "paused", pausedState: "running" } as Partial<Pipeline>))} density="task" nowMs={NOW_MS} taskTitle="Restore search results after the index rebuild" onOpenStage={() => {}} />, links);
  expect(same.querySelector(".pb-title")).toBeNull();
  /* With the task's own title and no ⋯ of its own, the chain is the head
     (#2148): the state, the age and the way into the stages end its row. */
  expect(same.querySelector(".pb-head")).toBeNull();
  expect(texts(same, ".pb-chain > .pb-tail .pstate-word")).toEqual(["paused"]);
  expect(same.querySelector(".pb-chain > .pb-links [data-work-links-nopr]")?.textContent).toBe("no PR");
  /* Who runs a stage is in the pill's tooltip, not on the pill (#1743). */
  expect(same.querySelector(".pb-pill .pident, .pb-pill [data-effort-pills]")).toBeNull();
  expect(same.querySelector<HTMLElement>('.pb-pill[data-stage="implement"]')?.title).toContain("Claude");

  const running = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ task: "Keep the old index serving" }))} density="task" nowMs={NOW_MS} taskTitle="Restore search results after the index rebuild" onOpenStage={() => {}} />);
  expect(running.querySelector(".pb-title")?.textContent).toBe("Keep the old index serving");
  /* "stages running" is the live pill's to say. */
  expect(running.querySelector(".pstate-word")).toBeNull();
  /* No graph toggle, ⋯ or answer where the host passes nothing to do. */
  expect(running.querySelector("[data-graph-toggle], [data-pipeline-menu], [data-answer-action]")).toBeNull();
});

test("the task chain tags each step for the narrow lane's vertical layout, and keeps its arrows for the wide row", () => {
  /* Build → Critique (fails to Critique fix) → Review, then the branch: the critique's fix sits under it, and a stage follows. */
  const stages = [stage("build", "builder", "critique"), stage("critique", "reviewer", "review", { onFail: { to: "critique-fix", maxRounds: 2 } }), stage("critique-fix", "builder", "critique"), stage("review", "reviewer", null)];
  const through = searchPipeline({
    stages, state: "completed", cursor: null,
    runs: stages.map((entry) => ({ stageId: entry.id, attempts: [attempt(1, "passed", 600)] })),
  } as unknown as Partial<Pipeline>);
  const host = mount(<PipelineBlock summary={summarizePipeline(through)} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  /* Each main step is a unit with the branches that return to it; the last gate with a branch takes the stages after it, then its branches. */
  const units = [...host.querySelectorAll<HTMLElement>(".pb-pills > .pb-unit")];
  expect(units.map((unit) => [...unit.querySelectorAll(":scope > .pb-step .pb-pill")].map((pill) => (pill as HTMLElement).dataset.stage))).toEqual([["build"], ["critique", "review", "critique-fix"]]);
  expect(host.querySelector(".pb-pills")?.getAttribute("data-branches")).toBe("1");
  const steps = [...host.querySelectorAll<HTMLElement>(".pb-pills .pb-step")];
  expect(steps.map((step) => step.querySelector<HTMLElement>(".pb-pill")!.dataset.stage)).toEqual(["build", "critique", "review", "critique-fix"]);
  expect(steps.map((step) => step.dataset.step)).toEqual(["first", "next", "next", "branch"]);
  expect(steps.map((step) => step.dataset.through ?? null)).toEqual([null, null, null, "1"]);
  expect(steps.map((step) => step.style.getPropertyValue("--pb-order"))).toEqual(["0", "2", "4", "3"]);
  /* An arrow before each later main step and none before the first or the branch. */
  expect(host.querySelectorAll(".pb-arrow").length).toBe(2);
  expect(steps.map((step) => Boolean(step.querySelector(":scope > .pb-arrow")))).toEqual([false, true, true, false]);
  /* The branch says "branch" in its own span, which the wide row hides and the narrow form shows. */
  const branch = host.querySelector<HTMLElement>('[data-stage="critique-fix"] .pb-name')!;
  expect(branch.textContent).toBe("branch: Critique fix");
  expect(branch.querySelector(".pb-branch-word")?.textContent).toBe("branch:");
  expect(host.querySelector('[data-stage="critique"] .pb-branch-word')).toBeNull();

  /* The operator's lane: the reviewer is the last stage, so nothing passes its branch. */
  const fixStages = [stage("build", "builder", "review"), stage("review", "reviewer", null, { onFail: { to: "review-fix", maxRounds: 3 } }), stage("review-fix", "builder", "review")];
  const fix = searchPipeline({
    stages: fixStages, state: "completed", cursor: null,
    runs: fixStages.map((entry) => ({ stageId: entry.id, attempts: [attempt(1, "passed", 600)] })),
  } as unknown as Partial<Pipeline>);
  const lane = mount(<PipelineBlock summary={summarizePipeline(fix)} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  const laneSteps = [...lane.querySelectorAll<HTMLElement>(".pb-pills .pb-step")];
  expect(laneSteps.map((step) => step.dataset.step)).toEqual(["first", "next", "branch"]);
  expect(laneSteps.some((step) => step.dataset.through)).toBe(false);
  expect(laneSteps.map((step) => step.style.getPropertyValue("--pb-order"))).toEqual(["0", "2", "3"]);

  /* The card density's fold and the screen density draw no data-step at all. */
  const card = mount(<PipelineBlock summary={summarizePipeline(fix)} density="card" nowMs={NOW_MS} />);
  expect(card.querySelector("[data-step]")).toBeNull();
});

test("the stage chain is the lane's head where the card's ⋯ holds its actions; a lane with a ⋯ or a title of its own keeps its head row (#2148)", () => {
  const opened: string[] = [];
  const menus: string[] = [];
  const summary = summarizePipeline(searchPipeline());
  const chain = mount(<PipelineBlock summary={summary} density="task" nowMs={NOW_MS} taskTitle="Restore search results after the index rebuild" onOpenStage={() => {}} onOpenGraph={() => {}} onOpenStages={(pipeline) => opened.push(pipeline.id)} />);
  expect(chain.querySelector(".pb-head")).toBeNull();
  const row = chain.querySelector(".pb-chain")!;
  /* One row: the pills, then «Graph» and the age with its chevron,
     which ends the row. */
  expect([...row.children].map((child) => child.className)).toEqual(["pb-pills", "pb-tail"]);
  expect([...row.querySelector(".pb-tail")!.children].map((child) => child.getAttribute("data-graph-toggle") !== null ? "graph" : child.getAttribute("data-open-stages") !== null ? "open" : child.className)).toEqual(["graph", "open"]);
  expect(row.querySelector("[data-pipeline-menu]")).toBeNull();
  click(row.querySelector("[data-open-stages]"));
  expect(opened).toEqual(["p-search"]);

  /* A pipeline on no task (no card ⋯) keeps its own ⋯, so it keeps the head row. */
  const own = mount(<PipelineBlock summary={summary} density="task" nowMs={NOW_MS} taskTitle="Restore search results after the index rebuild" onOpenStage={() => {}} onMenu={(pipeline) => menus.push(pipeline.id)} />);
  expect(own.querySelector(".pb-head [data-open-stages]")).toBeTruthy();
  expect(own.querySelector(".pb-tail")).toBeNull();
  click(own.querySelector(".pb-head [data-pipeline-menu]"));
  expect(menus).toEqual(["p-search"]);

  /* A lane titled apart from its task says the title in its own head row. */
  const titled = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ task: "Keep the old index serving" }))} density="task" nowMs={NOW_MS} taskTitle="Restore search results after the index rebuild" onOpenStage={() => {}} />);
  expect(titled.querySelector(".pb-head .pb-title")?.textContent).toBe("Keep the old index serving");
  expect(titled.querySelector(".pb-tail")).toBeNull();
});

test("the lane row says what it stopped on and offers no answer: the answers are the lane's ⋯ (docs/design/calm-task-cards-build.md §6.2)", () => {
  const host = mount(<PipelineBlock summary={summarizePipeline(parked())} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(host.querySelector(".pb-answer .stage-findings li")?.textContent).toBe("P1the alias swaps early");
  expect(host.querySelectorAll("[data-answer-action]")).toHaveLength(0);
  /* The operator's own stop keeps its amber. */
  expect(host.querySelector<HTMLElement>(".pblock")?.dataset.needs).toBe("1");

  const busy = mount(<PipelineBlock summary={summarizePipeline(parked())} density="task" nowMs={NOW_MS} acting="skip-stage" />);
  expect(busy.querySelector("[data-pipeline-acting]")?.textContent).toBe("Skipping…");
});

test("a stop the orchestrator handles takes no amber, and the closed card's chain leaves its reason to the state line (§5.1, §6.2)", () => {
  const routed = parked();
  routed.attentionRoute = { key: laneRouteKey(routed, "lane-decision"), owner: "seat", seat: "conversation_seat" };
  const row = mount(<PipelineBlock summary={summarizePipeline(routed)} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  const block = row.querySelector<HTMLElement>(".pblock")!;
  expect(block.dataset.needs).toBeUndefined();
  expect(block.dataset.seatStop).toBe("1");
  /* What the stage said is still on the row. */
  expect(row.querySelector(".pb-answer .stage-findings li")?.textContent).toBe("P1the alias swaps early");
  const card = mount(<PipelineBlock summary={summarizePipeline(routed)} density="card" nowMs={NOW_MS} reasonLine={false} />);
  expect(card.querySelector("[data-pipeline-reason]")).toBeNull();
  expect(card.querySelector<HTMLElement>(".pblock")?.dataset.seatStop).toBe("1");
});

test("«Graph» on the task row opens the pipeline's graph outside the card, and the row keeps its chain (docs/design/task-card-no-inline-conversations.md §3)", () => {
  const graphs: string[] = [];
  const row = mount(<PipelineBlock summary={summarizePipeline(searchPipeline())} density="task" nowMs={NOW_MS} onOpenStage={() => {}} onOpenGraph={(pipeline) => graphs.push(pipeline.id)} />);
  const button = row.querySelector<HTMLElement>("[data-graph-toggle]")!;
  /* It opens and toggles nothing: no pressed state. */
  expect(button.hasAttribute("aria-pressed")).toBe(false);
  click(button);
  click(button);
  expect(graphs).toEqual(["p-search", "p-search"]);
  expect(row.querySelector(".pgraph, [data-graph]")).toBeNull();
  expect(row.querySelector(".pb-chain .pb-pills")).toBeTruthy();
  /* With nothing to open it, the row draws no «Graph». */
  const bare = mount(<PipelineBlock summary={summarizePipeline(searchPipeline())} density="task" nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(bare.querySelector("[data-graph-toggle]")).toBeNull();
});

/* A completed lane whose Implement conversation took more work (#1744): the
   phone's rows and pills say «working again» as the board's graph does. */
test("a settled stage whose conversation works again says so on its row and its pill, in en and uk", () => {
  const done = searchPipeline({
    state: "completed", cursor: null,
    runs: searchPipeline().runs.map((run) => ({ ...run, attempts: run.attempts.map((entry) => ({ ...entry, state: "passed", completedAt: iso(600) })) })),
  } as Partial<Pipeline>);
  const reworked = done.runs.find((run) => run.stageId === "implement")!.attempts[1]!;
  const summary = summarizePipeline(done, new Map(), new Map([[reworked.agentPath!, "ordinary"]]));
  for (const lang of ["en", "uk"] as const) {
    setLocale(lang);
    const again = translate(lang, "kanban.graph.workingAgain");
    const passed = translate(lang, "kanban.graphState.passed");
    const screen = mount(<PipelineBlock summary={summary} density="screen" nowMs={NOW_MS} onOpenStage={() => {}} />);
    const fold = screen.querySelector("[data-passed-fold]");
    if (fold) click(fold);
    const row = screen.querySelector<HTMLElement>('.pb-stage[data-stage="implement"]')!;
    expect(row.dataset.stageRework).toBe("1");
    expect(row.querySelector(".pb-stage-state")?.firstChild?.textContent).toBe(passed);
    expect(row.querySelector(".pb-stage-state .pb-rework")?.textContent).toBe(again);
    expect(row.querySelector(".pb-stage-title .mglyph")?.getAttribute("data-live")).toBe("1");
    expect(row.querySelector("[aria-label]")?.getAttribute("aria-label")).toContain(again);
    expect(screen.querySelectorAll("[data-stage-rework]").length).toBe(1);
    expect(screen.querySelectorAll(".pb-rework").length).toBe(1);
    for (const density of ["card", "task"] as const) {
      const host = mount(<PipelineBlock summary={summary} density={density} nowMs={NOW_MS} onOpenStage={() => {}} />);
      const pill = host.querySelector<HTMLElement>('.pb-pill[data-stage="implement"]');
      /* A card may fold its passed stages; the task row draws every pill. */
      if (!pill && density === "card") continue;
      expect(pill!.className).toContain("rework");
      expect(pill!.title).toContain(again);
      expect(pill!.querySelector(".mglyph")?.getAttribute("data-live")).toBe("1");
      expect(host.querySelector('.pb-pill[data-stage="review"]')?.className ?? "").not.toContain("rework");
    }
  }
});

/* Implement and Review passed, Verify runs, and Implement's latest
   conversation works again: that is live work, so the passed stages do not
   fold it away behind "2 passed". */
test("the screen density keeps a reworking passed stage out of the passed fold", () => {
  const lane = searchPipeline();
  const reworked = lane.runs.find((run) => run.stageId === "implement")!.attempts.at(-1)!;
  const summary = summarizePipeline(lane, new Map(), new Map([[reworked.agentPath!, "ordinary"]]));
  expect(summary.views.get("implement")?.rework).toBe(true);
  for (const lang of ["en", "uk"] as const) {
    setLocale(lang);
    const screen = mount(<PipelineBlock summary={summary} density="screen" nowMs={NOW_MS} onOpenStage={() => {}} />);
    expect(screen.querySelector("[data-passed-fold]")).toBeNull();
    const row = screen.querySelector<HTMLElement>('.pb-stage[data-stage="implement"][data-stage-rework="1"]')!;
    expect(row.querySelector(".pb-rework")?.textContent).toBe(translate(lang, "kanban.graph.workingAgain"));
    expect(screen.querySelector('.pb-stage[data-stage="review"]')).toBeTruthy();
    expect(screen.querySelector<HTMLElement>(".pb-stage[data-stage-current]")?.dataset.stage).toBe("verify");
  }
  setLocale("en");
  /* The same lane with nothing reworking folds its two passed stages. */
  const quiet = mount(<PipelineBlock summary={summarizePipeline(lane)} density="screen" nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(quiet.querySelector("[data-passed-fold]")?.getAttribute("data-passed-fold")).toBe("2");
  expect(quiet.querySelector('.pb-stage[data-stage="implement"]')).toBeNull();
});

test("the screen density numbers the stages, folds the passed ones before the current one, and says what the parked stage stopped on", () => {
  const host = mount(<PipelineBlock summary={summarizePipeline(parked())} density="screen" nowMs={NOW_MS} onOpenStage={() => {}} />);
  /* The screen's bar says where the lane stands; the body owns the title. */
  const bar = mount(<PipelineStateLine summary={summarizePipeline(parked())} nowMs={NOW_MS} />);
  /* The stage it stands on in the one attempt caption, then where it sits (#1892). */
  expect(bar.textContent).toBe(`${translate("en", "pipelineState.needs_decision")}·Verify · 2·stage 3 of 4·41m`);
  expect(host.querySelector(".pb-stateline")).toBeNull();
  expect(host.querySelector("h2[data-pipeline-heading]")?.textContent).toBe("Restore search results after the index rebuild");
  const fold = host.querySelector<HTMLElement>("[data-passed-fold]")!;
  expect(fold.querySelector(".pb-name")?.textContent).toBe("2 passed");
  expect(fold.querySelector(".pb-ident-words")?.textContent).toBe("Implement · Review");
  expect(fold.getAttribute("aria-label")).toBe("2 passed · Implement · Review");
  expect(host.querySelector('.pb-stage[data-stage="implement"]')).toBeNull();
  click(fold);
  expect(host.querySelector('.pb-stage[data-stage="implement"]')).toBeTruthy();
  const current = host.querySelector<HTMLElement>(".pb-stage[data-stage-current]")!;
  expect(current.dataset.stage).toBe("verify");
  /* The stage the lane waits on takes the lane's amber and its state word;
     its glyph keeps the failed stage's badge. */
  expect(current.className).toContain("tone-needs");
  expect(current.querySelector(".pb-stage-state")?.textContent).toBe(translate("en", "pipelineState.needs_decision"));
  expect(current.querySelector(".pb-stage-title .mglyph")?.getAttribute("data-glyph-state")).toBe("failed");
  /* What the stage said stands in the parked stage; the answers are the screen's ⋯ sheet. */
  expect(current.querySelector(".pb-answer")).toBeTruthy();
  expect(current.querySelectorAll("[data-answer-action]")).toHaveLength(0);
});

/* #2187 §6: the lane that finishes its task says so on the lane row, before
   the PR chip, in both the task row and the phone's screen block; a finished
   lane whose task's move waits says so on a line of its own. */
test("the flag on the lane row: finishes the task, finished it, and finishes it once other lanes end", () => {
  const TASK = "task-big";
  const done = (over: Partial<Pipeline>) => summarizePipeline(searchPipeline({ taskIds: [TASK], state: "completed", cursor: null, closedAt: iso(60), ...over }));
  const marked = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ taskIds: [TASK], finishesTaskIds: [TASK] }))} density="task" taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />, { "p-search": { links: [link(41)], noPr: false } as ResolvedWorkLinks });
  const flag = marked.querySelector<HTMLElement>('.pb-chain [data-pipeline-finish="marked"]')!;
  expect(flag.textContent).toBe("finishes the task");
  /* Before the PR chip, never in the lane's head. */
  expect(flag.nextElementSibling?.classList.contains("pb-links")).toBe(true);
  expect(marked.querySelector(".pb-head [data-pipeline-finish]")).toBeNull();

  const finished = mount(<PipelineBlock summary={done({ finishesTaskIds: [TASK], taskFinishes: [{ taskId: TASK, at: iso(30), outcome: "moved" }] })} density="task" taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(finished.querySelector('[data-pipeline-finish="finished"]')?.textContent).toBe("finished the task");

  const waits = mount(<PipelineBlock summary={done({ finishesTaskIds: [TASK], taskFinishWaits: [{ taskId: TASK, since: iso(30), open: ["p-other"] }] })} density="task" taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(waits.querySelector('.pb-chain [data-pipeline-finish]')).toBeNull();
  expect(waits.querySelector('p[data-pipeline-finish="waits"]')?.textContent).toBe("finishes the task once 1 other pipeline ends");

  const plain = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ taskIds: [TASK] }))} density="task" taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(plain.querySelector("[data-pipeline-finish]")).toBeNull();

  setLocale("uk");
  const screen = mount(<PipelineBlock summary={summarizePipeline(searchPipeline({ taskIds: [TASK], finishesTaskIds: [TASK] }))} density="screen" embedded taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(screen.querySelector('.pb-links-row [data-pipeline-finish="marked"]')?.textContent).toBe("завершує задачу");
  const screenWaits = mount(<PipelineBlock summary={done({ finishesTaskIds: [TASK], taskFinishWaits: [{ taskId: TASK, since: iso(30), open: ["p-a", "p-b"] }] })} density="task" taskId={TASK} nowMs={NOW_MS} onOpenStage={() => {}} />);
  expect(screenWaits.querySelector('p[data-pipeline-finish="waits"]')?.textContent).toBe("завершить задачу, коли закінчаться ще 2 пайплайни");
});

test("screen stage rows disclose only the latest attempt memory cap", () => {
  for (const cap of [
    { limitBytes: 8 * 2 ** 30, requestedBytes: 12 * 2 ** 30, source: "stage" as const, enforced: true, clamped: true },
    { limitBytes: null, requestedBytes: null, source: "automatic" as const, enforced: false, clamped: false },
    undefined,
  ]) {
    const pipeline = searchPipeline();
    const attempts = pipeline.runs.find(run => run.stageId === "implement")!.attempts;
    attempts[0]!.memoryCap = { limitBytes: 4 * 2 ** 30, requestedBytes: 4 * 2 ** 30, source: "stage", enforced: true, clamped: false };
    attempts[1]!.memoryCap = cap;
    const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density="screen" nowMs={NOW_MS} />);
    click(host.querySelector("[data-passed-fold]"));
    const note = host.querySelector('[data-stage="implement"] [data-agent-memory-cap]');
    expect(note?.textContent ?? null).toBe(cap === undefined ? null : cap.enforced
      ? `${translate("en", "agentMemory.cap", { size: 8 })} ${translate("en", "agentMemory.clamped", { size: 12 })}`
      : translate("en", "agentMemory.unenforced"));
    expect(host.querySelector('[data-stage="review"] [data-agent-memory-cap]')).toBeNull();
  }
});


test.each(["en", "uk"] as const)("%s capacity backoff and exhaustion are visible at every lane density", locale => {
  setLocale(locale);
  for (const state of ["running", "needs_decision"] as const) for (const density of ["card", "task", "screen"] as const) {
    const pipeline = searchPipeline({ state });
    const attempt = pipeline.runs.find(run => run.stageId === "verify")!.attempts.at(-1)!;
    attempt.state = state;
    pipeline.stageReports = [{seq:1,at:iso(3000),actor:{kind:"agent",role:"verifier",conversationId:"prior-turn"},
      stageId:"verify",attempt:1,status:"fail",findings:0,replaces:null,summary:"Prior stage report"}];
    attempt.providerWait = {
      condition: { kind: "transient", label: "model at capacity", scope: null, resetLabel: null },
      text: "Selected model is at capacity. Please try again later.", turnTs: NOW_MS, accountId: null,
      tries: state === "running" ? 0 : 3, startedAt: iso(0), resumeAt: "2026-09-23T12:01:00.000Z", resetsAt: null,
    };
    const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density={density} nowMs={NOW_MS} />);
    const text = host.textContent!.replaceAll("\u00a0", " ").replaceAll("\u2011", "-");
    const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(locale, key, params);
    expect(pipelineProgress(t, summarizePipeline(pipeline), stage => stage.id)).toContain(locale === "en" ? "Model at capacity" : "Модель перевантажена");
    expect(text).toContain(locale === "en" ? "Model at capacity" : "Модель перевантажена");
    expect(text).toContain(state === "running" ? "2026-09-23 12:01 UTC" : locale === "en" ? "retry budget exhausted after 3 tries" : "вичерпано ліміт повторів: 3 спроби");
    if (state === "running") {
      expect(host.querySelector('.pb-pill.st-running')).toBeNull();
      expect(host.querySelector('[data-stage-now]')?.textContent ?? "").not.toMatch(/running|працює/);
      const header = mount(<PipelineStateLine summary={summarizePipeline(pipeline)} nowMs={NOW_MS} />);
      expect(header.querySelector('[data-pstate="waiting"]')?.textContent).toBe(locale === "en" ? "Waiting" : "Очікує");
    }
  }
});


test("a cancelled capacity retry keeps the ended turn visibly stopped", () => {
  const pipeline = searchPipeline();
  pipeline.runs.find(run => run.stageId === "verify")!.attempts.at(-1)!.providerWait = {
    condition: {kind:"transient",label:"model at capacity",scope:null,resetLabel:null}, text:"capacity", turnTs:NOW_MS,
    accountId:null, tries:0, startedAt:iso(0), resumeAt:iso(0), resetsAt:null, retryCancelled:true,
  };
  for (const density of ["card","task","screen"] as const) {
    const host = mount(<PipelineBlock summary={summarizePipeline(pipeline)} density={density} nowMs={NOW_MS} />);
    expect(host.textContent).toContain("Model at capacity · recovery needs a decision");
    expect(host.textContent).not.toContain("next try");
    expect(host.querySelector('.st-running, [data-stage-state="running"]')).toBeNull();
  }
});
