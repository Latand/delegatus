import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { PRODUCT_NAME } from "@/lib/brand";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { WorkspacesView } from "@/lib/team/contract";
import type { FileEntry } from "@/lib/types";

/*
 * The desktop sidebar (docs/design/navigation-rewrite/README.md) as a person
 * uses it: the order of its projects, what a row says, the filter at the head
 * of the list, the search that takes the head's place, the create window and
 * the row's menu under workspaces. Sizes and overlaps are the browser
 * driver's (`kanbanBoard.browser.test.tsx`).
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
const matchMedia = (query: string) => ({
  matches: query.includes("reduce"), media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
});
Object.assign(dom, { matchMedia });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, matchMedia,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, MouseEvent: dom.MouseEvent,
  PointerEvent: dom.Event, KeyboardEvent: dom.KeyboardEvent, CustomEvent: dom.CustomEvent, sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

type Answer = { status: number; body: unknown };
let answerFor: (url: string, method: string) => Promise<Answer> | Answer = () => ({ status: 404, body: {} });
const requests: { url: string; method: string; body: unknown }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const [url, method] = [String(input), init?.method ?? "GET"];
  requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
  const answer = await answerFor(url, method);
  return { ok: answer.status < 400, status: answer.status, json: async () => answer.body } as Response;
}) as unknown as typeof fetch;

const { Sidebar } = await import("./Sidebar");
const { readFleet } = await import("./fleet");
const { placeProject, setWorkspacesForTests, useWorkspaces } = await import("../team/workspacesClient");

const NOW = 100_000;
const file = (project: string, over: Partial<FileEntry> = {}) => ({
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 1_000, size: 1, proc: null, pid: null, model: null,
  waitingInput: null, activity: "idle", pendingQuestion: null, project, projectName: project[0]!.toUpperCase() + project.slice(1), path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project, ...over,
}) as unknown as FileEntry;
/* Atlas worked last, then Birch, Cedar and Dune, ten minutes apart. */
const files = ["atlas", "birch", "cedar", "dune"].map((project, index) => file(project, { mtime: NOW - 600 * (index + 1) }));

let root: Root | null = null;
const selected: string[] = [];
beforeEach(() => {
  dom.localStorage.clear();
  requests.length = 0;
  selected.length = 0;
  answerFor = () => ({ status: 404, body: {} });
});
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  setWorkspacesForTests(null);
  dom.document.body.replaceChildren();
  setLocale("en");
});

type Props = Partial<React.ComponentProps<typeof Sidebar>>;
function sidebar({ files: shown = files, ...extra }: Props = {}) {
  return (
    <Sidebar
      files={shown}
      projectCatalog={[]}
      pipelines={[]}
      workflows={[]}
      archivedProjects={new Set()}
      fleet={readFleet(shown, NOW, [])}
      selected="atlas"
      loaded
      now={NOW}
      onSelect={(project) => selected.push(project)}
      legatusSelected={false}
      onOpenLegatus={() => selected.push("legatus")}
      newAgentOpen={false}
      onNewAgent={() => selected.push("new-agent")}
      onHide={() => {}}
      {...extra}
    />
  );
}
async function render(element: React.ReactElement, again?: HTMLElement): Promise<HTMLElement> {
  const host = again ?? document.createElement("div");
  if (!again) document.body.appendChild(host);
  await act(async () => {
    if (!again) root = createRoot(host);
    root!.render(element);
  });
  await settle();
  return host;
}
const settle = async () => { await act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const click = async (element: unknown) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as Element).dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await settle();
};
const focus = async (element: HTMLElement) => { await act(async () => { element.focus(); }); };
const key = async (element: unknown, name: string) => {
  await act(async () => { (element as Element).dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
};
const type = async (input: HTMLInputElement, value: string) => {
  const props = (input as unknown as Record<string, { onChange(event: unknown): void }>)[Object.keys(input).find((name) => name.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value } }); });
  await settle();
};
const t = (name: string, params?: Record<string, string | number>) => translate("en", name as MessageKey, params as never);
const names = (host: HTMLElement) => [...host.querySelectorAll("[data-rail-project]")].map((row) => row.getAttribute("data-rail-project"));
const tone = (host: HTMLElement, project: string) => host.querySelector(`[data-rail-row="${project}"] [data-state-dot]`)?.getAttribute("data-state-dot");

/* happy-dom lays nothing out: rows of 28 px in a list of the given height. */
async function inRoom(height: number, run: () => Promise<void>) {
  const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
  const kept = ["offsetTop", "offsetHeight", "clientHeight"].map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)] as const);
  const rowAt = (element: HTMLElement) => [...document.querySelectorAll("[data-snap]")].indexOf(element);
  Object.defineProperty(proto, "offsetTop", { configurable: true, get(this: HTMLElement) { return Math.max(0, rowAt(this)) * 28; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return rowAt(this) < 0 ? 0 : 28; } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => height });
  try { await run(); } finally {
    for (const [name, descriptor] of kept) if (descriptor) Object.defineProperty(proto, name, descriptor); else delete (proto as unknown as Record<string, unknown>)[name];
  }
}

describe("the head and the rows above the list", () => {
  test("the header holds the name and two controls, and no number", async () => {
    const header = (await render(sidebar())).querySelector("header")!;
    expect(header.textContent).toBe(PRODUCT_NAME);
    expect([...header.querySelectorAll("button")].map((button) => button.hasAttribute("data-rail-menu") || button.hasAttribute("data-rail-hide"))).toEqual([true, true]);
  });

  test("New agent, Overview and Legatus act, and the place on screen is the current one", async () => {
    const host = await render(sidebar({ selected: "__overview__" }));
    const [overview, legatus] = [host.querySelector("[data-rail-overview]")!, host.querySelector("[data-rail-legatus]")!];
    expect([overview.getAttribute("aria-current"), legatus.getAttribute("aria-current")]).toEqual(["page", null]);
    await click(host.querySelector("[data-rail-new-agent]"));
    await click(legatus);
    await click(overview);
    expect(selected).toEqual(["new-agent", "legatus", "__overview__"]);
    await render(sidebar({ selected: "__overview__", legatusSelected: true }), host);
    expect([overview.getAttribute("aria-current"), legatus.getAttribute("aria-current")]).toEqual([null, "page"]);
  });

  test("New agent is the first row, drawn as its neighbours at rest and while its window is open", async () => {
    const host = await render(sidebar());
    const row = (name: string) => host.querySelector<HTMLElement>(`[data-rail-${name}]`)!;
    const agent = row("new-agent");
    expect([...agent.parentElement!.children]).toEqual([agent, row("overview"), row("legatus")]);
    const look = () => [agent.className, agent.firstElementChild!.className];
    const neighbour = (name: string) => [row(name).className, row(name).firstElementChild!.className];
    expect(look()).toEqual(neighbour("overview"));
    expect([agent.getAttribute("aria-haspopup"), agent.getAttribute("aria-expanded"), agent.getAttribute("aria-current")]).toEqual(["dialog", "false", null]);
    await render(sidebar({ selected: "__overview__", newAgentOpen: true }), host);
    expect(look()).toEqual(neighbour("overview"));
    expect(look()).not.toEqual(neighbour("legatus"));
    expect([agent.getAttribute("aria-expanded"), agent.getAttribute("aria-current"), row("overview").getAttribute("aria-current")]).toEqual(["true", null, "page"]);
    /* A page's row opens no window. */
    expect([row("overview").hasAttribute("aria-haspopup"), row("overview").hasAttribute("aria-expanded")]).toEqual([false, false]);
  });

  test("Legatus's row counts the open forms of every project, and says nothing while none waits", async () => {
    const quiet = readFleet(files, NOW, []);
    const host = await render(sidebar());
    expect(host.querySelector("[data-rail-legatus] [data-rail-needs]")).toBeNull();
    await render(sidebar({ fleet: { ...quiet, forms: 3 } }), host);
    expect(host.querySelector("[data-rail-legatus] [data-rail-needs]")!.getAttribute("title")).toBe(t("nav.formsWaitForYou", { count: 3 }));
  });
});

describe("the list", () => {
  test("a question first, then the pinned, then the rest by their latest work, with one line between", async () => {
    const quiet = readFleet(files, NOW, []);
    const fleet = { ...quiet, forms: 1, byProject: new Map([["dune", { forms: 1, working: 0, stopped: 0 }]]) };
    const host = await render(sidebar({ fleet, crownedProjects: new Set(["cedar"]) }));
    expect(names(host)).toEqual(["dune", "cedar", "atlas", "birch"]);
    const order = [...host.querySelectorAll("[data-rail-project], [data-rail-divider]")].map((element) => element.getAttribute("data-rail-project") ?? "line");
    expect(order).toEqual(["dune", "cedar", "line", "atlas", "birch"]);
    expect([...host.querySelectorAll("[data-rail-pinned-mark]")].map((mark) => mark.closest("[data-rail-project]")!.getAttribute("data-rail-project"))).toEqual(["cedar"]);
    expect([tone(host, "dune"), tone(host, "atlas")]).toEqual(["form", "quiet"]);
  });

  test("a row's one number is its working agents, and its name says the state in words", async () => {
    const live = [file("atlas", { activity: "live", proc: "running", mtime: NOW - 5 }), ...files.slice(1)];
    const host = await render(sidebar({ files: live }));
    expect(host.querySelector("[data-rail-row='atlas'] [data-rail-live]")!.textContent).toBe("1");
    expect(host.querySelector("[data-rail-row='birch'] [data-rail-live]")).toBeNull();
    expect(tone(host, "atlas")).toBe("live");
    expect(host.querySelector("[data-rail-project='atlas']")!.getAttribute("aria-label")).toStartWith("Atlas, ");
    expect(host.querySelector("[data-rail-row='atlas'] [data-hint]")!.getAttribute("aria-label")).toContain("Atlas");
  });

  test("checkouts of one repository, one of them deleted, are one row that selects by its key", async () => {
    const key = "-agents-tools-sample";
    const checkout = (name: string) => file(key, { projectName: undefined, path: `/sessions/${name}.jsonl`, cwd: `/srv/sample/.worktrees/${name}` } as never);
    const host = await render(sidebar({ files: [checkout("alive"), checkout("gone")], selected: "other" }));
    expect(names(host)).toEqual([key]);
    expect(host.querySelector("[data-rail-name]")!.textContent).toBe("sample");
    await click(host.querySelector("[data-rail-project]"));
    expect(selected).toEqual([key]);
  });

  test("projects of one name say where each lives; the others stay one line", async () => {
    const twins = [file("a", { projectName: "Notes" }), file("b", { projectName: "Notes" }), file("cedar")];
    const catalog = [{ project: "a", projectRoot: "/srv/home/notes" }, { project: "b", projectRoot: "/srv/work/notes" }].map((entry) => ({ ...entry, displayName: "Notes", smt: NOW - 100, conversations: 1 }));
    const host = await render(sidebar({ files: twins, projectCatalog: catalog, selected: "cedar" }));
    const place = (project: string) => host.querySelector(`[data-rail-row="${project}"] [data-rail-place]`)?.textContent ?? null;
    expect(place("a")).not.toBeNull();
    expect(place("a")).not.toBe(place("b"));
    expect(place("cedar")).toBeNull();
  });

  test("Tab stops at one row, the arrows walk the others", async () => {
    const host = await render(sidebar({ selected: "birch" }));
    const stops = () => [...host.querySelectorAll("[data-rail-project][tabindex='0']")].map((row) => row.getAttribute("data-rail-project"));
    expect(stops()).toEqual(["birch"]);
    const birch = host.querySelector<HTMLElement>("[data-rail-project='birch']")!;
    await focus(birch);
    await key(birch, "ArrowDown");
    expect(document.activeElement?.getAttribute("data-rail-project")).toBe("cedar");
    expect(stops()).toEqual(["cedar"]);
    await key(document.activeElement, "End");
    expect(document.activeElement?.getAttribute("data-rail-project")).toBe("dune");
    await key(document.activeElement, "Home");
    expect(document.activeElement?.getAttribute("data-rail-project")).toBe("atlas");
  });

  test("an installation with no project names the create button; a list still loading or unreachable does not", async () => {
    const onCreateProject = async () => ({ ok: true as const, project: "atlas" });
    const host = await render(sidebar({ files: [], onCreateProject, selected: "__overview__" }));
    const create = () => host.querySelector("[data-testid='rail-create-project']")!;
    expect(create().textContent).toBe(t("nav.newProject"));
    await render(sidebar({ files: [], onCreateProject, loaded: false }), host);
    expect(create().textContent).toBe("");
    await render(sidebar({ files: [], onCreateProject, catalogFailures: 3 }), host);
    expect(create().textContent).toBe("");
    expect(host.querySelector("[data-catalog-error='true']")).not.toBeNull();
    await render(sidebar({ files: [] }), host);
    expect(host.querySelector("[data-testid='rail-create-project']")).toBeNull();
  });

  test("the folder control opens the create window on its name field, and the new project is selected", async () => {
    const host = await render(sidebar({ onCreateProject: async (name) => ({ ok: true as const, project: `made-${name}` }) }));
    await click(host.querySelector("[data-testid='rail-create-project']"));
    const dialog = document.querySelector("[data-nav-window='new-project']")!;
    expect(dialog.getAttribute("aria-label")).toBe(t("nav.newProject"));
    const name = dialog.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement === name).toBe(true);
    /* The window has the New agent window's foot, and the one filled button on the screen is its own. */
    const filled = () => [...document.querySelectorAll("button")].filter((button) => /\bbg-brand\b/.test(button.className)).map((button) => button.textContent);
    expect(filled()).toEqual([t("rail.create")]);
    const foot = dialog.querySelector("button[type='submit']")!.parentElement!;
    expect([...foot.querySelectorAll("button")].map((button) => button.textContent)).toEqual([t("common.cancel"), t("rail.create")]);
    await type(name, "Elm");
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
    expect(selected).toEqual(["made-Elm"]);
    expect(document.querySelector("[data-nav-window]")).toBeNull();
    expect(filled()).toEqual([]);
  });
});

describe("search", () => {
  const search = (host: HTMLElement) => host.querySelector("[data-rail-search]");
  const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>("[data-rail-search-field]");
  const found = (host: HTMLElement) => [...host.querySelectorAll("[data-rail-found]")].map((row) => row.getAttribute("data-rail-found"));

  test("no magnifier while the whole list fits; one beside the folder control once it does not", async () => {
    await inRoom(400, async () => {
      const host = await render(sidebar());
      expect(search(host)).toBeNull();
      await focus(host.querySelector<HTMLElement>("[data-rail-project='atlas']")!);
      await key(document.activeElement, "d");
      expect(field(host)).toBeNull();
    });
    await act(async () => { root?.unmount(); });
    root = null;
    await inRoom(70, async () => {
      const host = await render(sidebar());
      expect(search(host)).not.toBeNull();
      expect(host.querySelector("[data-below]")).not.toBeNull();
    });
  });

  test("a press turns the head into the field; it finds in every workspace, the archive last, and Enter opens", async () => {
    await inRoom(40, async () => {
      setWorkspacesForTests(team(true));
      const host = await render(<Spaces initial={CLIENT} archived={["cedar"]} />);
      await click(search(host));
      expect(document.activeElement === field(host)).toBe(true);
      expect(host.querySelector("[data-rail-filter]")).toBeNull();
      /* An empty field shows the list as it was. */
      expect(found(host)).toEqual(["atlas", "birch"]);
      await type(field(host)!, "d");
      expect(found(host)).toEqual(["dune", "cedar"]);
      expect(host.querySelector("[data-rail-found-archive]")).not.toBeNull();
      const marked = () => host.querySelector("[role='option'][aria-selected='true']")!;
      expect(marked().getAttribute("data-rail-found")).toBe("dune");
      expect(field(host)!.getAttribute("aria-activedescendant")).toBe(marked().id);
      await key(field(host), "ArrowDown");
      expect(marked().getAttribute("data-rail-found")).toBe("cedar");
      await key(field(host), "ArrowDown");
      expect(marked().getAttribute("data-rail-found")).toBe("dune");
      await key(field(host), "Enter");
      expect(selected).toEqual(["dune"]);
      expect(field(host)).toBeNull();
    });
  });

  test("typing over the focused list opens it with the letter; Escape closes it and gives the focus back", async () => {
    await inRoom(70, async () => {
      const host = await render(sidebar());
      await focus(host.querySelector<HTMLElement>("[data-rail-project='atlas']")!);
      await key(document.activeElement, "d");
      expect(field(host)!.value).toBe("d");
      expect(found(host)).toEqual(["cedar", "dune"]);
      await key(field(host), "Escape");
      expect(field(host)).toBeNull();
      expect(document.activeElement === search(host)).toBe(true);
    });
  });

  test("an empty field that loses the focus closes; one with words stays and says when nothing is found", async () => {
    await inRoom(70, async () => {
      const host = await render(sidebar());
      await click(search(host));
      await type(field(host)!, "zzz");
      expect(host.querySelector("[data-rail-nothing]")!.textContent).toBe(t("common.nothingFound"));
      await act(async () => { field(host)!.blur(); });
      await settle();
      expect(field(host)).not.toBeNull();
      await type(field(host)!, "");
      await focus(field(host)!);
      await act(async () => { field(host)!.blur(); });
      await settle();
      await settle();
      expect(field(host)).toBeNull();
    });
  });
});

/* ---------- the filter and workspaces ---------- */

const CLIENT = `w_${"c".repeat(32)}`;
const RESEARCH = `w_${"d".repeat(32)}`;
const team = (canManage: boolean): WorkspacesView & { mode: "team" } => ({
  mode: "team", canManage,
  workspaces: [
    { id: CLIENT, name: "Client work", color: "teal", createdAt: "2026-10-20T09:00:00.000Z", projects: ["atlas", "birch"] },
    { id: RESEARCH, name: "Research", color: "violet", createdAt: "2026-10-20T09:01:00.000Z", projects: ["cedar"] },
  ],
});
function Spaces({ initial = "all", archived = [] }: { initial?: string; archived?: string[] }) {
  const view = useWorkspaces();
  const [chosen, choose] = useState(initial);
  if (view?.mode !== "team") return null;
  return sidebar({ archivedProjects: new Set(archived), workspace: { view, chosen, choose, place: placeProject, leave: () => {} } });
}

describe("the filter at the head of the list", () => {
  const filter = (host: HTMLElement) => host.querySelector("[data-rail-filter]");
  const choices = () => [...document.querySelectorAll("[data-drop-choice]")].map((choice) => [choice.textContent, choice.getAttribute("aria-checked")]);

  test("with one choice the head only names the list", async () => {
    const host = await render(sidebar());
    expect(filter(host)).toBeNull();
    expect(host.querySelector("[data-rail-list-head]")!.textContent).toBe(t("nav.projects"));
  });

  test("the archive is its last line; it lists what was put away until another choice", async () => {
    const host = await render(sidebar({ archivedProjects: new Set(["cedar"]) }));
    expect(names(host)).toEqual(["atlas", "birch", "dune"]);
    await click(filter(host));
    expect(choices()).toEqual([[t("nav.allProjects"), "true"], [t("nav.archive"), "false"]]);
    await click(document.querySelector("[data-drop-choice='archive']"));
    expect(document.activeElement === filter(host)).toBe(true);
    expect(filter(host)!.textContent).toBe(t("nav.archive"));
    expect(names(host)).toEqual(["cedar"]);
    await click(filter(host));
    await click(document.querySelector("[data-drop-choice='all']"));
    expect(names(host)).toEqual(["atlas", "birch", "dune"]);
  });

  test("All, each workspace, Unassigned, then the archive; a choice lists its own projects", async () => {
    setWorkspacesForTests(team(true));
    const host = await render(<Spaces archived={["birch"]} />);
    await click(filter(host));
    expect(choices().map(([label]) => label)).toEqual([t("workspaces.all"), "Client work", "Research", t("workspaces.unassigned"), t("nav.archive")]);
    await click(document.querySelector(`[data-drop-choice='${CLIENT}']`));
    expect(names(host)).toEqual(["atlas"]);
    await click(filter(host));
    await click(document.querySelector("[data-drop-choice='unassigned']"));
    expect([filter(host)!.textContent, names(host)]).toEqual([t("workspaces.unassigned"), ["dune"]]);
  });

  test("the row's menu moves a project at once; a refusal puts it back with its reason under the row", async () => {
    setWorkspacesForTests(team(true));
    let refuse!: (answer: Answer) => void;
    answerFor = (url, method) => (method === "PUT" ? new Promise<Answer>((resolve) => { refuse = resolve; })
      : url.startsWith("/api/team/workspaces") ? { status: 200, body: team(true) } : { status: 404, body: {} });
    const host = await render(<Spaces initial="unassigned" />);
    expect(names(host)).toEqual(["dune"]);
    await click(host.querySelector("[data-rail-row-menu='dune']"));
    await click(document.querySelector("[data-row-menu-item='move']"));
    await click(document.querySelector(`[data-row-menu-space='${RESEARCH}']`));
    expect(names(host)).toEqual([]);
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ project: "dune", workspaceId: RESEARCH });
    await act(async () => { refuse({ status: 404, body: { code: "workspace_gone", error: "gone" } }); });
    await settle();
    expect(names(host)).toEqual(["dune"]);
    expect(host.querySelector("[data-rail-row-error]")?.textContent).toBe(t("workspaces.error.gone"));
  });

  test("a member's Move is closed with its reason", async () => {
    setWorkspacesForTests(team(false));
    const host = await render(<Spaces />);
    await click(host.querySelector("[data-rail-row-menu='dune']"));
    const move = document.querySelector("[data-row-menu='dune'] [data-row-menu-item='move']")!;
    expect(move.getAttribute("aria-disabled")).toBe("true");
    expect(move.querySelector("[data-row-menu-why='off']")?.textContent).toBe(t("rail.row.ownerMoves"));
  });
});
