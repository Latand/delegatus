import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { FilesWorkLinks, ResolvedWorkLinks, WorkLink } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import type { TaskMutationPorts } from "@/components/kanban/useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* PR and issue chips on the kanban board (#2059), rendered by React: the
   pipeline header's chips and its plain "no PR", the card's deduplicated row
   that stays when the card is collapsed, "+N" opening every link with the
   attach form, and the PATCH an attach sends. Invented records; fetches answer
   from a stub; no route or state directory is touched. */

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
  IntersectionObserver: undefined,
  ResizeObserver: TestResizeObserver,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });

const patches: Array<{ url: string; body: unknown }> = [];
let answer: ResolvedWorkLinks | null = null;
let taskAnswer: Record<string, ResolvedWorkLinks> | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (init?.method === "PATCH") {
    patches.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, workLinks: answer, ...(taskAnswer ? { taskWorkLinks: taskAnswer } : {}) }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { KanbanBoard } = await import("@/components/kanban/KanbanBoard");
const { WorkLinksProvider } = await import("./workLinksContext");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  patches.length = 0;
  answer = null;
  taskAnswer = null;
});

const NOW = 1_800_000_000;
const REV = ["task-v1:00000000", "0000", "4000", "8000", "000000000003"].join("-");
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();

function lane(id: string, title: string): Pipeline {
  return {
    id, task: title, taskIds: ["t-chips"], project: "fixture", state: "running",
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build.", next: null, onFail: null,
      effectiveRole: { roleId: "builder", engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null } }],
    runs: [], cursor: { stageId: "build", state: "running", input: null, activatedBy: null }, worktreeDir: "/fixture/worktree", createdAt: iso(9000),
  } as unknown as Pipeline;
}

const link = (number: number, over: Partial<WorkLink> = {}): WorkLink => ({
  key: `acme/widgets#${number}`, kind: "pr", repository: "acme/widgets", number, url: `https://github.com/acme/widgets/pull/${number}`,
  source: "auto", via: ["delivery-branch"], state: "open", checkedAt: new Date(NOW * 1000).toISOString(), ...over,
});
const issue = (number: number, over: Partial<WorkLink> = {}) => link(number, { kind: "issue", url: `https://github.com/acme/widgets/issues/${number}`, state: null, checkedAt: null, via: ["closes"], ...over });

const shared = link(41, { state: "merged" });
const boardLinks: FilesWorkLinks = {
  pipelines: {
    "p-one": { links: [shared, issue(2059)], noPr: false },
    "p-two": { links: [], noPr: true },
  },
  tasks: {
    "t-chips": { links: [link(44, { state: "draft" }), shared, link(40, { state: "closed" }), issue(2059, { source: "manual", via: ["manual"] }), issue(2060)], noPr: false },
  },
};

const idlePorts: TaskMutationPorts = { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} };
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(links: FilesWorkLinks = boardLinks) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const task = { id: "t-chips", project: "fixture", text: "Chips on cards", status: "assigned", placement: "unplaced", assignments: [], createdAt: iso(9000), updatedAt: iso(600), revision: REV } as BoardTask;
  flushSync(() => root.render(
    <WorkLinksProvider value={links}>
      <KanbanBoard
        project="fixture" groups={[]} manual={[]} files={[]} flows={[]}
        pipelines={[lane("p-one", "Header chips"), lane("p-two", "A lane with nothing published")]}
        tasks={[]} allTasks={[task]} drafts={[]} now={NOW} loaded catalogFailures={0} selection={new Set()}
        onOpenConversations={() => {}} seatRefs={null} mutationPorts={idlePorts}
      />
    </WorkLinksProvider>,
  ));
  return host;
}

const card = (host: HTMLElement) => host.querySelector<HTMLElement>('.card[data-id="task:t-chips"]')!;
const chips = (root: Element | null | undefined) => [...(root?.querySelectorAll<HTMLAnchorElement>(".wl-chip") ?? [])].map((chip) => `${chip.dataset.tone}:${chip.textContent}`);
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};
/* The card's links and its lanes' own menus stand in its technical details
   (docs/design/board-rewrite/README.md). */
const openTechnical = (host: HTMLElement) => click(card(host).querySelector("[data-technical-toggle]"));
const laneAttach = (host: HTMLElement, id: string) => {
  click(card(host).querySelector(`[data-lane-menu="${id}"]`));
  return [...document.querySelectorAll<HTMLElement>('.menu [role^="menuitem"]')].find((row) => row.textContent?.includes("Attach PR or issue…"));
};
const typeLink = (value: string) => {
  const input = document.querySelector<HTMLInputElement>('[data-work-links-panel="pipeline:p-two"] [data-work-link-input]')!;
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  return input;
};

test("the technical details draw the task's links as links to the forge, and each of several lanes names its own", async () => {
  const host = mount();
  await tick();
  const row = () => card(host).querySelector('[data-work-links="t-chips"]');
  expect(row()).toBeNull();
  openTechnical(host);
  expect([...card(host).querySelectorAll("[data-work-links]")].map((entry) => entry.getAttribute("data-work-links"))).toEqual(["t-chips", "p-one", "p-two"]);
  expect(chips(card(host).querySelector('[data-work-links="p-one"]'))).toEqual(["merged:#41", "issue:#2059"]);
  expect(card(host).querySelector('[data-work-links="p-two"]')!.textContent).toBe("no PR");
  expect(chips(row())).toEqual(["draft:#44", "merged:#41", "closed:#40", "issue:#2059"].slice(0, chips(row()).length));
  const rest = row()!.querySelector<HTMLElement>("[data-work-links-more]");
  expect(chips(row()).length + Number(rest?.dataset.workLinksMore ?? 0)).toBe(5);
  const chip = [...row()!.querySelectorAll<HTMLAnchorElement>(".wl-chip")].find((entry) => entry.textContent === "#41")!;
  expect(chip.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/41");
  expect(chip.getAttribute("target")).toBe("_blank");
  expect(chip.getAttribute("rel")).toBe("noopener noreferrer");
  expect(chip.getAttribute("aria-label")).toContain("Pull request #41 · merged");
  /* Closed, the card draws no link at all. */
  click(card(host).querySelector(".title-trigger"));
  await tick();
  expect(card(host).getAttribute("data-collapsed")).toBe("1");
  expect(card(host).querySelector("[data-work-links], .wl-chip")).toBeNull();
});

test("the task's attach form lists every link, with × on the attached one only", async () => {
  const host = mount();
  await tick();
  openTechnical(host);
  click(card(host).querySelector('[data-attach-link="t-chips"]'));
  await tick();
  const panel = document.querySelector('[data-work-links-panel="task:t-chips"]')!;
  expect([...panel.querySelectorAll("[data-work-link-row]")].map((entry) => entry.getAttribute("data-work-link-row")))
    .toEqual(["acme/widgets#44", "acme/widgets#41", "acme/widgets#40", "acme/widgets#2059", "acme/widgets#2060"]);
  expect([...panel.querySelectorAll("[data-work-link-detach]")].map((button) => button.getAttribute("data-work-link-detach"))).toEqual(["acme/widgets#2059"]);
});

test("an attach on a lane sends attach-link with what was typed, and the task's row draws the answer at once, not at the next poll", async () => {
  const host = mount({ pipelines: { "p-two": { links: [], noPr: true } }, tasks: {} });
  await tick();
  openTechnical(host);
  expect(card(host).querySelector('[data-work-links="t-chips"]')).toBeNull();
  expect([...card(host).querySelectorAll("[data-lane-row]")].map((row) => row.getAttribute("data-lane-row"))).toEqual(["p-one", "p-two"]);
  click(laneAttach(host, "p-two"));
  await tick();
  expect(typeLink(" #47 ").getAttribute("placeholder")).toBe("#2059 or URL");
  const attached = link(47, { source: "manual", via: ["manual"] });
  answer = { links: [attached], noPr: false };
  taskAnswer = { "t-chips": { links: [attached], noPr: false } };
  click(document.querySelector('[data-work-links-panel="pipeline:p-two"] [data-work-link-attach]'));
  await tick(20);
  expect(patches).toEqual([{ url: "/api/pipelines/p-two", body: { action: "attach-link", link: "#47" } }]);
  expect(chips(card(host).querySelector('[data-work-links="t-chips"]'))).toEqual(["open:#47"]);
});

/* Audit B17: a detach is drawn at once and comes back on a refusal. */
test("a detach takes the row off at once while the request is held, survives a poll meanwhile, and a refusal brings it back with the reason", async () => {
  const { WorkLinksPanel, useWorkLinks } = await import("./WorkLinkChips").then(async (chipsModule) => ({ ...chipsModule, ...(await import("./workLinksContext")) }));
  const held: Array<(response: Response) => void> = [];
  const sent: unknown[] = [];
  const before = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Promise<Response>((resolve) => { held.push(resolve); });
  }) as typeof fetch;
  try {
    const target = { kind: "task" as const, id: "t-chips" };
    function Panel() {
      const { of } = useWorkLinks();
      return <WorkLinksPanel target={target} resolved={of(target)} />;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    flushSync(() => root.render(<WorkLinksProvider value={boardLinks}><Panel /></WorkLinksProvider>));
    const rows = () => [...host.querySelectorAll("[data-work-link-row]")].map((entry) => entry.getAttribute("data-work-link-row"));
    expect(rows()).toContain("acme/widgets#2059");
    click(host.querySelector('[data-work-link-detach="acme/widgets#2059"]'));
    await tick();
    expect(rows()).not.toContain("acme/widgets#2059");
    expect(sent).toEqual([{ detachLinks: "acme/widgets#2059" }]);
    /* A poll that lands while the detach is out does not bring the row back. */
    flushSync(() => root.render(<WorkLinksProvider value={{ ...boardLinks, tasks: { ...boardLinks.tasks } }}><Panel /></WorkLinksProvider>));
    await tick();
    expect(rows()).not.toContain("acme/widgets#2059");
    held[0]!(new Response(JSON.stringify({ error: "not attached by hand" }), { status: 409, headers: { "content-type": "application/json" } }));
    await tick(20);
    expect(rows()).toContain("acme/widgets#2059");
    expect(host.querySelector("[data-work-link-error]")?.textContent).toBe("not attached by hand");
    expect(sent).toHaveLength(1);
  } finally {
    globalThis.fetch = before;
  }
});
