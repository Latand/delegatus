import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import type { WorkspacesView } from "@/lib/team/contract";
import type { FileEntry } from "@/lib/types";

/*
 * The phone's project sheet with workspaces (docs/design/workspaces.md
 * §13.5 P2, P3, §13.8 test 6): without the prop it is today's sheet; the
 * first row names the current workspace and opens the others; a chosen
 * workspace lists only its projects; All groups them; a project's menu (a
 * long press, or the open row's ⋯) moves it for the owner and says why it is
 * closed for a member, and a refused move comes back with its reason.
 */

const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
installActEnv();
const matchMediaStub = (query: string) => ({
  matches: query.includes("max-width") || query.includes("reduce"), media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  matchMedia: matchMediaStub,
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

type Answer = { status: number; body: unknown };
let answerFor: (url: string, method: string) => Promise<Answer> = async () => ({ status: 404, body: {} });
const puts: unknown[] = [];
const crowns: Array<[string, boolean]> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  if (method === "PUT") puts.push(JSON.parse(String(init?.body)));
  const answer = await answerFor(String(input), method);
  return { ok: answer.status < 400, status: answer.status, json: async () => answer.body } as Response;
}) as unknown as typeof fetch;

const { MobileProjectSheet } = await import("./MobileProjectSheet");
const { placeProject, setWorkspacesForTests, useWorkspaces } = await import("../team/workspacesClient");

const CLIENT = `w_${"c".repeat(32)}`;
const RESEARCH = `w_${"d".repeat(32)}`;

function teamView(canManage: boolean): WorkspacesView & { mode: "team" } {
  return {
    mode: "team",
    canManage,
    workspaces: [
      { id: CLIENT, name: "Client work", color: "teal", createdAt: "2026-10-20T09:00:00.000Z", projects: ["shop-app", "shop-backend"] },
      { id: RESEARCH, name: "Research", color: "violet", createdAt: "2026-10-20T09:01:00.000Z", projects: ["voice-lab"] },
    ],
  };
}

const base = {
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 1_000, size: 1,
  proc: null, pid: null, model: null, waitingInput: null, activity: "idle", pendingQuestion: null,
} as unknown as FileEntry;
const files = ["shop-app", "shop-backend", "voice-lab", "scratch-notes", "bench-tmp"].map((project, index) => (
  { ...base, project, path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project, mtime: 1_000 - index }
)) as unknown as FileEntry[];

let root: Root | null = null;
beforeEach(() => {
  dom.localStorage.clear();
  puts.length = 0;
  crowns.length = 0;
  answerFor = async () => ({ status: 404, body: {} });
});
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  setWorkspacesForTests(null);
  dom.document.body.replaceChildren();
  setLocale("en");
});

const sheetProps = {
  files,
  projectCatalog: [],
  pipelines: [],
  workflows: [],
  archivedProjects: new Set<string>(),
  now: 2_000,
  loaded: true,
  onSelect: () => {},
  onClose: () => {},
};

function Harness({ initial, selected = "voice-lab", leave = () => {}, crowned = [], catalog = [] }: {
  initial: string; selected?: string; leave?: (path: string) => void; crowned?: string[];
  catalog?: React.ComponentProps<typeof MobileProjectSheet>["projectCatalog"];
}) {
  const view = useWorkspaces();
  const [current, setCurrent] = useState(initial);
  if (view?.mode !== "team") return null;
  return <MobileProjectSheet {...sheetProps} projectCatalog={catalog} crownedProjects={new Set(crowned)} selected={selected} onToggleCrown={(project, on) => crowns.push([project, on])} workspace={{ view, chosen: current, choose: setCurrent, place: placeProject, leave }} />;
}

async function render(element: React.ReactElement): Promise<HTMLElement> {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(element);
  });
  return dom.document.body as unknown as HTMLElement;
}

const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => { element!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
};
const projects = (host: HTMLElement) => [...host.querySelectorAll("[data-mobile2-project]")].map((row) => row.getAttribute("data-mobile2-project"));
const t = (key: string) => translate("en", key as never);

test("the click ending a long press cannot activate the newly mounted menu", async () => {
  const host = await render(<MobileProjectSheet {...sheetProps} selected="shop-app" actions={{
    rename: async () => ({ ok: true }), archive: async () => ({ ok: true }), unarchive: async () => ({ ok: true }),
  }} />);
  await act(async () => { host.querySelector("[data-mobile2-longpress='shop-app']")!.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event); });
  const rename = host.querySelector("[data-row-menu-item='rename']")!;
  await act(async () => { rename.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }) as unknown as Event); });
  expect(host.querySelector("[data-row-menu-view='rest']")).not.toBeNull();
  expect(host.querySelector("[data-project-rename]")).toBeNull();
  await act(async () => { rename.dispatchEvent(new dom.Event("pointerdown", { bubbles: true }) as unknown as Event); });
  await click(rename);
  expect(host.querySelector("[data-project-rename]")).not.toBeNull();
});

test("cancelling the phone's delete count ignores the late catalog answer", async () => {
  let release!: (value: Answer) => void;
  answerFor = (url) => url.startsWith("/api/conversations?") ? new Promise<Answer>(resolve => { release = resolve; }) : Promise.resolve({ status: 404, body: {} });
  const host = await render(<MobileProjectSheet {...sheetProps} selected="shop-app" actions={{
    rename: async () => ({ ok: true }), archive: async () => ({ ok: true }), unarchive: async () => ({ ok: true }),
  }} />);
  await click(host.querySelector("[data-mobile2-project-menu='shop-app']"));
  await click(host.querySelector("[data-row-menu-item='delete']"));
  await click(host.querySelector("[data-row-menu-cancel]"));
  await act(async () => { release({ status: 200, body: { items: [files[0]], nextCursor: null } }); });
  expect(host.querySelector("[data-row-menu-view='rest']")).not.toBeNull();
  expect(host.querySelector("[data-row-menu-page='delete']")).toBeNull();
});

test("without workspaces the sheet is today's", async () => {
  const host = await render(<MobileProjectSheet {...sheetProps} selected="voice-lab" />);
  expect(host.querySelector("[data-mobile2-workspace]")).toBeNull();
  expect(host.querySelector("[data-mobile2-workspace-section]")).toBeNull();
  expect(projects(host)).toEqual(["__overview__", "bench-tmp", "scratch-notes", "shop-app", "shop-backend", "voice-lab"]);
});

test("the system group follows Overview: Legatus with its tick dot and one question count, then New agent; each acts and closes the sheet", async () => {
  const acts: string[] = [];
  const system = { legatusSelected: false, needs: 9, working: 3, tickTone: "ok" as const,
    onOpenLegatus: () => acts.push("legatus"), onNewAgent: () => acts.push("new-agent") };
  const host = await render(<MobileProjectSheet {...sheetProps} selected="voice-lab" system={system} onClose={() => acts.push("close")} />);
  const legatus = host.querySelector("[data-mobile2-legatus]")!;
  /* Overview first, then the system group, then the projects. */
  const order = [...host.querySelectorAll("[data-mobile2-project], [data-mobile2-legatus], [data-mobile2-new-agent]")]
    .map((row) => row.getAttribute("data-mobile2-project") ?? (row.hasAttribute("data-mobile2-legatus") ? "legatus" : "new-agent"));
  expect(order.slice(0, 3)).toEqual(["__overview__", "legatus", "new-agent"]);
  expect(legatus.textContent).toContain("Legatus");
  /* Its icon is Legatus's helmet at the row icon's 18 px. */
  const mark = legatus.querySelector("[data-legatus-mark] img[data-role-avatar]")!;
  expect([mark.getAttribute("data-role-avatar"), mark.getAttribute("width")]).toEqual(["legatus", "18"]);
  expect(legatus.querySelector("[data-seat-tick-dot]")!.getAttribute("data-seat-tick-dot")).toBe("ok");
  expect(legatus.querySelector("[data-rail-needs]")!.getAttribute("aria-label")).toBe("Needs you 9");
  /* New agent is drawn as Overview's row is: one label, one icon, neither with a colour of its own. */
  const agent = host.querySelector("[data-mobile2-new-agent]")!;
  const overview = host.querySelector('[data-mobile2-project="__overview__"]')!;
  expect(agent.className).toBe(overview.className);
  expect([...agent.children].map((part) => part.className)).toEqual([...overview.children].slice(0, 2).map((part) => part.className));
  expect([agent.querySelectorAll("[class*='text-accent']").length, agent.children[1]!.childElementCount]).toEqual([0, 0]);
  await click(legatus);
  await click(agent);
  expect(acts).toEqual(["legatus", "close", "new-agent", "close"]);
});

test("the phone's Legatus row is the selected one while its screen is up, and shows no count at zero", async () => {
  const system = { legatusSelected: true, needs: 0, working: 0, tickTone: null, onOpenLegatus: () => {}, onNewAgent: () => {} };
  const host = await render(<MobileProjectSheet {...sheetProps} selected="__overview__" system={system} />);
  const legatus = host.querySelector("[data-mobile2-legatus]")!;
  expect(legatus.querySelector("[data-rail-needs]")).toBeNull();
  expect(legatus.querySelector("[data-seat-tick-dot]")).toBeNull();
  expect(legatus.getAttribute("aria-current")).toBe("true");
  /* Overview is not the one shown while Legatus is. */
  expect(host.querySelector('[data-mobile2-project="__overview__"]')!.getAttribute("aria-current")).toBeNull();
});

test("the service project is omitted from phone rows and workspace counts while regular projects stay selectable", async () => {
  const selected: string[] = [];
  const host = await render(<MobileProjectSheet {...sheetProps} projectCatalog={[
    { project: "legatus:fixture-install", smt: 2_000, conversations: 1 },
  ]} selected="voice-lab" onSelect={project => selected.push(project)} />);
  expect(projects(host)).not.toContain("legatus:fixture-install");
  expect(projects(host)).toContain("shop-app");
  await click(host.querySelector("[data-mobile2-project='shop-app']"));
  expect(selected).toEqual(["shop-app"]);

  await act(async () => { root?.unmount(); });
  root = null;
  dom.document.body.replaceChildren();
  setWorkspacesForTests(teamView(false));
  const grouped = await render(<Harness initial="all" catalog={[{ project: "legatus:fixture-install", smt: 2_000, conversations: 1 }]} />);
  await click(grouped.querySelector("[data-mobile2-workspace]"));
  expect(grouped.querySelector("[data-mobile2-workspace-option='all']")?.textContent).toContain("5 projects");
});

describe("a chosen workspace", () => {
  test("the first row names it; its projects alone are listed, and Overview counts them", async () => {
    setWorkspacesForTests(teamView(false));
    const host = await render(<Harness initial={CLIENT} selected="shop-app" />);
    expect(host.querySelector("[data-mobile2-workspace]")?.textContent).toBe(`Client work${t("workspaces.label")}`);
    expect(projects(host)).toEqual(["__overview__", "shop-app", "shop-backend"]);
    expect(host.querySelector("[data-mobile2-project='__overview__']")?.textContent).toContain("2 projects");
  });

  test("expanded, it lists All and each workspace with its count, hides the list, and a tap switches", async () => {
    setWorkspacesForTests(teamView(true));
    const left: string[] = [];
    const host = await render(<Harness initial={CLIENT} selected="shop-app" leave={(path) => left.push(path)} />);
    await click(host.querySelector("[data-mobile2-workspace]"));
    const list = host.querySelector("[data-mobile2-workspace-list]")!;
    expect([...list.querySelectorAll("[data-mobile2-workspace-option]")].map((row) => row.textContent)).toEqual([
      `${t("workspaces.all")}5 projects`, "Client work2 projects", "Research1 project",
    ]);
    expect(list.querySelector("[aria-checked='true']")?.textContent).toContain("Client work");
    expect([...list.querySelectorAll("[data-mobile2-workspace-link]")].map((row) => row.textContent)).toEqual([t("workspaces.settings"), t("workspaces.new")]);
    expect(projects(host)).toEqual(["__overview__"]);
    await click(list.querySelector("[data-mobile2-workspace-link='settings']"));
    expect(left).toEqual([`/team/workspaces/${CLIENT}`]);
    await click(host.querySelector(`[data-mobile2-workspace-option='${RESEARCH}']`));
    expect(host.querySelector("[data-mobile2-workspace-list]")).toBeNull();
    expect(projects(host)).toEqual(["__overview__", "voice-lab"]);
  });

  test("a member's expanded list has no settings and no New workspace", async () => {
    setWorkspacesForTests(teamView(false));
    const host = await render(<Harness initial={CLIENT} />);
    await click(host.querySelector("[data-mobile2-workspace]"));
    expect(host.querySelector("[data-mobile2-workspace-link]")).toBeNull();
  });
});

describe("All", () => {
  test("a heading per workspace, then Unassigned; no row carries Move, and the open project's row carries its ⋯", async () => {
    setWorkspacesForTests(teamView(true));
    const host = await render(<Harness initial="all" />);
    expect([...host.querySelectorAll("[data-mobile2-workspace-section]")].map((section) => section.getAttribute("data-mobile2-workspace-section"))).toEqual([CLIENT, RESEARCH, "unassigned"]);
    expect(projects(host)).toEqual(["__overview__", "shop-app", "shop-backend", "voice-lab", "bench-tmp", "scratch-notes"]);
    expect(host.querySelector("[data-mobile2-move]")).toBeNull();
    expect([...host.querySelectorAll("[data-mobile2-project-menu]")].map((button) => button.getAttribute("data-mobile2-project-menu"))).toEqual(["voice-lab"]);
    /* The ⋯ stands in the check's place: the open row draws no check beside it. */
    expect(host.querySelector("[data-mobile2-project='voice-lab'] svg.text-accent")).toBeNull();
  });

  test("a crowned project stands first under its own workspace, and Unassigned rows keep their marks", async () => {
    setWorkspacesForTests(teamView(true));
    const host = await render(<Harness initial="all" crowned={["shop-backend", "scratch-notes"]} />);
    expect(projects(host)).toEqual(["__overview__", "shop-backend", "shop-app", "voice-lab", "scratch-notes", "bench-tmp"]);
    const heading = (id: string) => host.querySelector(`[data-mobile2-workspace-section='${id}']`)!.firstElementChild!.textContent;
    expect(heading(CLIENT)).toBe("Client work2");
    expect(heading("unassigned")).toBe(`${t("workspaces.unassigned")}2`);
    for (const project of ["scratch-notes", "bench-tmp"]) {
      expect(host.querySelector(`[data-mobile2-project='${project}']`)!.textContent).toContain(translate("en", "mobile2.projects.quietSince", { age: "" }).trim());
    }
  });

  test("a long press opens a row's menu; Move to… lands at once and a refusal comes back with its reason", async () => {
    setWorkspacesForTests(teamView(true));
    let refuse!: (answer: Answer) => void;
    answerFor = async (url, method) => {
      if (method === "PUT") return new Promise<Answer>((resolve) => { refuse = resolve; });
      return String(url).startsWith("/api/team/workspaces") ? { status: 200, body: teamView(true) } : { status: 404, body: {} };
    };
    const host = await render(<Harness initial="all" />);
    await act(async () => { host.querySelector("[data-mobile2-longpress='bench-tmp']")!.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event); });
    const menu = host.querySelector("[data-row-menu='bench-tmp']")!;
    expect(menu).not.toBeNull();
    expect(menu.querySelector("[data-row-menu-item='move']")?.textContent).toContain(translate("en", "rail.row.moveHint", { where: t("workspaces.unassigned") }));
    await click(menu.querySelector("[data-row-menu-item='move']"));
    expect([...host.querySelectorAll("[data-row-menu-space]")].map((row) => [row.textContent, row.getAttribute("aria-checked")])).toEqual([
      ["Client work", "false"], ["Research", "false"], [t("workspaces.unassigned"), "true"],
    ]);
    await click(host.querySelector(`[data-row-menu-space='${CLIENT}']`));
    expect(puts).toEqual([{ project: "bench-tmp", workspaceId: CLIENT }]);
    expect(host.querySelector("[data-row-menu]")).toBeNull();
    expect(host.querySelector(`[data-mobile2-workspace-section='${CLIENT}']`)?.textContent).toContain("bench-tmp");
    await act(async () => { refuse({ status: 409, body: { code: "name_taken", error: "x" } }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const back = host.querySelector("[data-mobile2-project-row='bench-tmp']")!;
    expect(back.closest("[data-mobile2-workspace-section='unassigned']")).not.toBeNull();
    expect(back.querySelector("[role='alert']")?.textContent).toBe(t("workspaces.error.nameTaken"));
  });

  test("a member's menu shows Move to… closed with who may do it", async () => {
    setWorkspacesForTests(teamView(false));
    const host = await render(<Harness initial="all" />);
    await click(host.querySelector("[data-mobile2-project-menu='voice-lab']"));
    const move = host.querySelector("[data-row-menu='voice-lab'] [data-row-menu-item='move']")!;
    expect(move.getAttribute("aria-disabled")).toBe("true");
    expect(move.querySelector("[data-row-menu-why='off']")?.textContent).toBe(t("rail.row.ownerMoves"));
    await click(move);
    expect(host.querySelector("[data-row-menu-page='move']")).toBeNull();
  });

  for (const role of ["owner", "manager", "member"] as const) for (const assigned of [false, true]) {
    test(`${role}'s phone Crown ${assigned ? "in a workspace" : "in Unassigned"} follows server rights`, async () => {
      const view = { ...teamView(role === "owner"), managedWorkspaceIds: role === "manager" ? [CLIENT] : [] };
      setWorkspacesForTests(view);
      const project = assigned ? "shop-app" : "bench-tmp";
      const host = await render(<Harness initial="all" selected={project} />);
      await click(host.querySelector(`[data-mobile2-project-menu='${project}']`));
      const crown = host.querySelector("[data-row-menu-item='crown']")!;
      const allowed = role === "owner" || assigned;
      expect(crown.getAttribute("aria-disabled") === "true").toBe(!allowed);
      if (!allowed) expect(crown.textContent).toContain(t("rail.row.workspaceCrowns"));
      await click(crown);
      expect(crowns).toEqual(allowed ? [[project, true]] : []);
      expect(host.querySelector("[data-row-menu]") !== null).toBe(!allowed);
    });
  }

  test("the first opening says a long press opens the menu; it is remembered, and goes once a menu opens", async () => {
    setWorkspacesForTests(teamView(true));
    const host = await render(<Harness initial="all" />);
    expect(host.querySelector("[data-mobile2-project-hint]")?.textContent).toBe(t("rail.row.hint"));
    expect(dom.localStorage.getItem("llv:project-menu-hint:v1")).toBe("seen");
    await click(host.querySelector("[data-mobile2-project-menu='voice-lab']"));
    await click(host.querySelector("[data-row-menu-item='crown']"));
    expect(host.querySelector("[data-row-menu]")).toBeNull();
    expect(host.querySelector("[data-mobile2-project-hint]")).toBeNull();

    await act(async () => { root?.unmount(); });
    root = null;
    dom.document.body.replaceChildren();
    const again = await render(<Harness initial="all" />);
    expect(again.querySelector("[data-mobile2-project-hint]")).toBeNull();
  });
});

/* docs/design/create-project-by-name.md §5, phone: the name is the only
   required field, a refusal reads in the person's language, and the folder
   section stays collapsed. */
describe("create a project by name", () => {
  const typeInto = async (input: Element, value: string) => {
    await act(async () => {
      const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
      (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!.onChange({ target: { value } });
    });
  };
  const submit = async (host: HTMLElement) => {
    await act(async () => {
      host.querySelector("[data-mobile2-project-form]")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    });
  };
  /* The owner's secondary section offers the folder choice the rail offers: a
     picker under «Choose a folder…», its rows from the directories route. */
  const chooseFolder = async (host: HTMLElement, dir: string) => {
    answerFor = async (url) => (url.startsWith("/api/projects/directories") ? { status: 200, body: { dirs: [dir] } } : { status: 404, body: {} });
    if (host.querySelector("[data-mobile2-project-existing-toggle]")?.getAttribute("aria-expanded") !== "true") {
      await click(host.querySelector("[data-mobile2-project-existing-toggle]"));
    }
    await click(host.querySelector("[data-mobile2-project-form] [data-directory-trigger]"));
    await click(host.querySelector(`[data-directory-option="${dir}"]`));
  };
  async function openForm(onCreateProject: React.ComponentProps<typeof MobileProjectSheet>["onCreateProject"], onSelect: (project: string) => void = () => {}) {
    const host = await render(<MobileProjectSheet {...sheetProps} selected="voice-lab" onSelect={onSelect} onCreateProject={onCreateProject} />);
    await click(host.querySelector("[data-mobile2-project-create]"));
    return host;
  }

  test("a name alone submits with no root, previews the folder, and opens the new project", async () => {
    const calls: unknown[] = [];
    const selected: string[] = [];
    const host = await openForm(async (...args) => { calls.push(args); return { ok: true, project: "dir-1" }; }, (project) => selected.push(project));
    expect(host.querySelectorAll("[data-mobile2-project-form] input")).toHaveLength(1);
    expect(host.querySelector("[data-mobile2-project-existing-toggle]")?.textContent).toBe("Use an existing folder…");
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "PR GRAM");
    expect(host.querySelector("[data-create-folder-preview]")?.textContent).toBe("New folder: pr-gram");
    await submit(host);
    expect(calls).toEqual([["PR GRAM", null, undefined]]);
    expect(selected).toEqual(["dir-1"]);
  });

  test("while the request runs the button says Creating…, not Create", async () => {
    const held: { release: (() => void) | null } = { release: null };
    const host = await openForm(() => new Promise((resolve) => { held.release = () => resolve({ ok: true, project: "dir-1" }); }));
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "PR GRAM");
    const button = host.querySelector("[data-mobile2-project-form] button[type=submit]")!;
    expect(button.textContent).toBe("Create");
    await submit(host);
    expect(button.textContent).toBe("Creating…");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { held.release?.(); });
  });

  test("the existing-folder section offers the folder picker, not a path field, and sends the chosen folder", async () => {
    const calls: unknown[] = [];
    const host = await openForm(async (...args) => { calls.push(args); return { ok: true, project: "dir-1" }; });
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "Mine");
    await chooseFolder(host, "/data/projects/mine");
    const form = host.querySelector("[data-mobile2-project-form]")!;
    expect(form.querySelector("[data-directory-trigger]")?.getAttribute("data-directory-value")).toBe("/data/projects/mine");
    expect(form.textContent).not.toMatch(/Root directory|Full path/i);
    expect(form.querySelectorAll("input")).toHaveLength(1);
    await submit(host);
    expect(calls).toEqual([["Mine", "/data/projects/mine", undefined]]);
  });

  test("a collision reads in Ukrainian, never in the server's English, and Open it selects the existing project", async () => {
    setLocale("uk");
    const selected: string[] = [];
    const host = await openForm(
      async () => ({ ok: false, code: "DUPLICATE_NAME", message: "a project with this name exists", project: "repo-x", displayName: "PR GRAM", root: null }),
      (project) => selected.push(project),
    );
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "pr gram");
    await submit(host);
    const alert = host.querySelector("[data-mobile2-project-form] [role='alert']")!;
    expect(alert.textContent).toBe("Проєкт «PR GRAM» уже існує");
    expect(alert.textContent).not.toContain("a project with this name exists");
    await click(host.querySelector("[data-mobile2-project-open-existing]"));
    expect(selected).toEqual(["repo-x"]);
  });

  test("a taken name leaves Open it as the one filled control and no folder line", async () => {
    const selected: string[] = [];
    const host = await openForm(
      async () => ({ ok: false, code: "DUPLICATE_NAME", message: "a project with this name exists", project: "repo-x", displayName: "PR GRAM", root: null }),
      (project) => selected.push(project),
    );
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "pr gram");
    expect(host.querySelector("[data-create-folder-preview]")).not.toBeNull();
    await submit(host);
    expect(host.querySelector("[data-create-folder-preview]")).toBeNull();
    expect(host.querySelector("[data-mobile2-project-form] button[type=submit]")).toBeNull();
    const open = host.querySelector("[data-mobile2-project-open-existing]")!;
    expect(open.className).toContain("bg-brand");
    await click(open);
    expect(selected).toEqual(["repo-x"]);
  });

  test("an open existing-folder section says an empty field still creates the folder, and a Git-repository refusal shows no folder line", async () => {
    const host = await openForm(async () => ({ ok: false, code: "PARENT_IN_REPOSITORY", message: "inside a repository", parent: "/work/projects" }));
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "PR GRAM");
    await click(host.querySelector("[data-mobile2-project-existing-toggle]"));
    expect(host.querySelector("[data-create-folder-preview]")?.textContent).toBe("No folder chosen: a new folder pr-gram will be created");
    expect(host.querySelector("[data-mobile2-project-existing-toggle]")?.textContent).toBe("Back to a new folder");
    expect(host.querySelector("[data-mobile2-project-form] [data-directory-trigger]")?.textContent).toBe("Choose a folder…");
    /* The line follows the picker, so it reads as part of the folder choice and not as a note on the name. */
    const picker = host.querySelector("[data-mobile2-project-form] [data-directory-trigger]")!;
    expect(picker.compareDocumentPosition(host.querySelector("[data-create-folder-preview]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await submit(host);
    const alert = host.querySelector("[data-mobile2-project-form] [role='alert']")!;
    expect(alert.textContent).toBe("The projects folder is inside a Git repository — choose an existing folder");
    expect(host.querySelector("[data-create-folder-preview]")).toBeNull();
  });

  test.each([
    ["RELATIVE_ROOT", "relative/x", "root must be an absolute directory path", "Потрібен повний шлях — оберіть теку нижче або впишіть шлях, що починається з /"],
    ["MISSING_DIRECTORY", "/data/projects/gone", "directory does not exist", "Каталог не існує: /data/projects/gone"],
  ])("a %s refusal on an existing folder reads in Ukrainian, not in the server's English", async (code, typed, serverMessage, expected) => {
    setLocale("uk");
    const host = await openForm(async () => ({ ok: false, code, message: serverMessage }) as never);
    await typeInto(host.querySelector("[data-mobile2-project-form] input")!, "Mine");
    await chooseFolder(host, typed);
    await submit(host);
    const alert = host.querySelector("[data-mobile2-project-form] [role='alert']")!;
    expect(alert.textContent).toBe(expected);
    expect(alert.textContent).not.toContain(serverMessage);
  });
});

test("projects that share a name say where each one lives on the phone's list (#37)", async () => {
  const named = (project: string, projectName: string) => ({ ...base, project, projectName, path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project }) as FileEntry;
  const body = await render(<MobileProjectSheet
    {...sheetProps}
    files={[named("dir-first", "new-chat"), named("dir-second", "new-chat"), named("dir-notes", "Мої нотатки")]}
    projectCwds={{ "dir-first": "/srv/Codex/2026-07-09/new-chat", "dir-second": "/srv/Codex/2026-07-10/new-chat", "dir-notes": "/srv/Мої нотатки" }}
    selected="dir-first"
  />);
  const row = (project: string) => body.querySelector(`[data-mobile2-project="${project}"]`)!;
  expect(["dir-first", "dir-second", "dir-notes"].map((project) => row(project).querySelector("[data-mobile2-project-place]")?.textContent ?? null)).toEqual(["2026-07-09", "2026-07-10", null]);
  expect(row("dir-second").getAttribute("aria-label")).toBe(translate("en", "mobile2.projects.select", { name: "new-chat, 2026-07-10" }));
  expect(row("dir-notes").getAttribute("aria-label")).toBe(translate("en", "mobile2.projects.select", { name: "Мої нотатки" }));
});
