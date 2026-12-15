import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";
import { getLocale, setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { useProjectCuration } from "@/hooks/useProjectCuration";
import { ProjectRail } from "./ProjectRail";
import { setTeamViewForTests } from "./team/teamClient";
import { setWorkspacesForTests } from "./team/workspacesClient";
import { MOBILE_LAYOUT_QUERY, mobileLayoutViewport } from "@/lib/attention/eligibility";
import { PRODUCT_NAME } from "@/lib/brand";

/* Presentation names on the rail (issue #345): the leading-dash canonical key
   `-agents-tools-live-log-viewer-next` must render as `live-log-viewer-next`
   while selection and filtering keep operating on the canonical key. Covered
   on the desktop rail and the 390px drawer, in English and Ukrainian. */

const dom = new Window({ url: "http://localhost/" });

/* The rail's breakpoint is the shared `MOBILE_LAYOUT_QUERY` through useIsMobile; useFlip
   reads the bare `matchMedia` global for reduced-motion. One switchable stub
   serves both. */
let viewportWidth = 1280;
const matchMediaStub = (query: string) => ({
  matches: query === MOBILE_LAYOUT_QUERY && mobileLayoutViewport({ width: viewportWidth, height: 844 }),
  media: String(query),
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() {
    return false;
  },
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
  KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  matchMedia: matchMediaStub,
});

/* The rail's footers (resources, limits) and header controls poll APIs on
   mount; both tolerate a failed response and stay in their empty states. The
   create form's directory suggestions are the one answered request — they are
   what the root picker lists (issue #1223). */
const realFetch = globalThis.fetch;
let suggestedDirs: string[] = [];
/* What a Viewer inside WSL 2 adds to the directories answer; undefined elsewhere. */
let suggestedWsl: unknown;
let suggestionQueries: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  const url = String(input);
  if (url.startsWith("/api/projects/directories")) {
    suggestionQueries.push(new URL(url, "http://localhost").searchParams.get("q") ?? "");
    return { ok: true, status: 200, json: async () => (suggestedWsl === undefined ? { dirs: suggestedDirs } : { dirs: suggestedDirs, wsl: suggestedWsl }) };
  }
  return { ok: false, status: 503, json: async () => ({}) };
}) as unknown as typeof fetch;

function fileEntry(overrides: Partial<FileEntry>): FileEntry {
  return {
    path: "/sessions/a.jsonl",
    root: "claude-projects",
    name: "a.jsonl",
    project: "-agents-tools-live-log-viewer-next",
    title: "Session",
    engine: "claude",
    kind: "session",
    fmt: "claude",
    parent: null,
    mtime: 1_000,
    size: 1,
    activity: "idle",
    proc: null,
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
    ...overrides,
  } as FileEntry;
}

/* One project key reached from a live worktree checkout and from a deleted
   one: the scanner resolves both cwds to the parent repo, so the rail sees a
   single canonical key. A second, plain-named project rides along. */
const files: FileEntry[] = [
  fileEntry({ path: "/sessions/live-worktree.jsonl", cwd: "/home/user/.agents/tools/live-log-viewer-next/.worktrees/wt-a" }),
  fileEntry({ path: "/sessions/deleted-worktree.jsonl", cwd: "/home/user/.agents/tools/live-log-viewer-next/.worktrees/wt-gone" }),
  fileEntry({ path: "/sessions/plain.jsonl", project: "CelestiaCompose" }),
];

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root?.unmount());
  root = null;
  dom.document.body.replaceChildren();
  setLocale("en");
  viewportWidth = 1280;
  suggestedDirs = [];
  suggestedWsl = undefined;
  suggestionQueries = [];
});

function renderRail(
  onSelect: (project: string) => void = () => {},
  extra: Partial<React.ComponentProps<typeof ProjectRail>> = {},
): HTMLElement {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  root = createRoot(container as unknown as Element);
  flushSync(() =>
    root!.render(
      <ProjectRail
        files={files}
        projectCatalog={[]}
        pipelines={[]}
        workflows={[]}
        archivedProjects={new Set()}
        selected="-agents-tools-live-log-viewer-next"
        loaded
        now={2_000}
        onSelect={onSelect}
        {...extra}
      />,
    ),
  );
  return container as unknown as HTMLElement;
}

function railRows(container: HTMLElement): HTMLElement[] {
  /* Project rows only: the crown toggles are icon-only buttons in the same
     nav, so anything without visible text is a control, not a row. */
  return ([...container.querySelectorAll("nav button")] as HTMLElement[])
    .filter((button) => Boolean(button.textContent?.trim()));
}

/** Each labelled section: its word, its count, and whether it carries the crown. */
function sections(container: HTMLElement): [string, string, boolean][] {
  return ([...container.querySelectorAll("[data-rail-section]")] as HTMLElement[]).map((section) => [
    section.querySelector("[data-rail-label]")?.textContent ?? "",
    section.querySelector("[data-rail-count]")?.textContent ?? "",
    section.querySelector('[data-testid="crown-marker"]') !== null,
  ]);
}

const click = () => new dom.MouseEvent("click", { bubbles: true }) as unknown as Event;

test("desktop rail shows the display name, never the leading-dash key, and selects by canonical key", () => {
  const selections: string[] = [];
  const container = renderRail((project) => selections.push(project));
  const rows = railRows(container);
  const viewerRow = rows.find((row) => row.textContent?.includes("live-log-viewer-next"));
  expect(viewerRow).toBeDefined();
  expect(viewerRow!.textContent).not.toContain("-agents-tools-live-log-viewer-next");
  /* The two worktree-derived sessions (one live, one deleted checkout) group
     into this single row — no lookalike neighbor exists. */
  expect(rows.filter((row) => row.textContent?.includes("live-log-viewer-next"))).toHaveLength(1);
  expect(rows.find((row) => row.textContent?.includes("CelestiaCompose"))).toBeDefined();

  viewerRow!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event);
  expect(selections).toEqual(["-agents-tools-live-log-viewer-next"]);
});

test("the filter input is present; its matching predicate is covered in displayNames.test.ts", () => {
  const container = renderRail();
  expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Filter projects…");
});

test("390px drawer in Ukrainian keeps the display name and the localized landmarks", () => {
  viewportWidth = 390;
  setLocale("uk");
  const container = renderRail();
  const nav = container.querySelector("nav");
  expect(nav?.getAttribute("aria-label")).toBe("Проєкти");
  /* The product name is a brand: Ukrainian keeps the Latin «Delegatus». */
  expect(container.querySelector("[data-rail-brand]")?.textContent).toBe(PRODUCT_NAME);
  const rows = railRows(container);
  const viewerRow = rows.find((row) => row.textContent?.includes("live-log-viewer-next"));
  expect(viewerRow).toBeDefined();
  expect(viewerRow!.textContent).not.toContain("-agents-tools-live-log-viewer-next");
  /* Touch target: mobile rows carry the 44px min-height class. */
  expect(viewerRow!.className).toContain("min-h-11");
});

test("390px drawer in English mirrors the Ukrainian structure", () => {
  viewportWidth = 390;
  const container = renderRail();
  expect(container.querySelector("nav")?.getAttribute("aria-label")).toBe("Projects");
  const viewerRow = railRows(container).find((row) => row.textContent?.includes("live-log-viewer-next"));
  expect(viewerRow).toBeDefined();
  expect(viewerRow!.className).toContain("min-h-11");
});

/* Crown + pin (operator request): a crowned project floats into the pinned top
   section with a lit crown marker; the per-row toggle crowns and uncrowns. */
test("crowned projects pin to the top section with a crown marker and a working toggle", () => {
  const toggles: Array<[string, boolean]> = [];
  const container = renderRail(() => {}, {
    crownedProjects: new Set(["CelestiaCompose"]),
    onToggleCrown: (project, crowned) => toggles.push([project, crowned]),
  });
  const rows = railRows(container);
  const labels = rows.map((row) => row.textContent ?? "");
  const pinnedIndex = labels.findIndex((label) => label.includes("CelestiaCompose"));
  const regularIndex = labels.findIndex((label) => label.includes("live-log-viewer-next"));
  /* Uncrowned, CelestiaCompose sorts after the viewer project (same recency
     bucket, lexicographic tie-break); the crown must float it above. */
  expect(pinnedIndex).toBeGreaterThan(-1);
  expect(pinnedIndex).toBeLessThan(regularIndex);
  /* The crown stands on the section's label, with the section's count, so no name starts after an icon. */
  expect(container.querySelectorAll('[data-testid="crown-marker"]')).toHaveLength(1);
  expect(rows[pinnedIndex]!.querySelector('[data-testid="crown-marker"]')).toBeNull();
  expect(sections(container)).toEqual([["Pinned", "1", true], ["Projects", "1", false]]);

  /* The crown is a row of each project's menu: a crowned project's says Remove crown. */
  const crownItem = (project: string) => {
    flushSync(() => container.querySelector(`[data-rail-row-menu="${project}"]`)!.dispatchEvent(click()));
    const item = document.querySelector(`[data-row-menu="${project}"] [data-row-menu-item="crown"]`);
    expect(item).not.toBeNull();
    return item!;
  };
  const uncrown = crownItem("CelestiaCompose");
  expect(uncrown.textContent).toContain("Remove crown");
  flushSync(() => uncrown.dispatchEvent(click()));
  expect(document.querySelector("[data-row-menu]")).toBeNull();
  const crown = crownItem("-agents-tools-live-log-viewer-next");
  expect(crown.textContent).toContain("Crown — pin to top");
  flushSync(() => crown.dispatchEvent(click()));
  expect(toggles).toEqual([
    ["CelestiaCompose", false],
    ["-agents-tools-live-log-viewer-next", true],
  ]);
});

test("a row is one line: the name, a column for each mark, a short age; the conversation count is in its tooltip", () => {
  const container = renderRail(() => {}, {
    files: [
      fileEntry({ path: "/sessions/quiet.jsonl", project: "harbor", mtime: 100_000 - 3 * 3_600 }),
      fileEntry({ path: "/sessions/busy-1.jsonl", project: "ledger", mtime: 99_970, activity: "live" }),
      fileEntry({ path: "/sessions/busy-2.jsonl", project: "ledger", mtime: 99_900 }),
    ],
    now: 100_000,
    needsYouCounts: new Map([["ledger", 2]]),
    selected: "ledger",
  });
  const row = (project: string) => container.querySelector(`[data-rail-project="${project}"]`) as HTMLElement;
  const slots = (project: string) => ([...row(project).querySelectorAll("[data-rail-slot]")] as HTMLElement[]).map((slot) => `${slot.getAttribute("data-rail-slot")}:${slot.textContent}`);

  /* A project with both marks carries both columns; a quiet one gives its name their room. */
  expect(slots("ledger")).toEqual(["needs:2", "live:1", "age:30s"]);
  expect(slots("harbor")).toEqual(["age:3h"]);
  /* Overview carries the totals in the same columns. */
  const overview = container.querySelector("[data-rail-overview]") as HTMLElement;
  expect(([...overview.querySelectorAll("[data-rail-slot]")] as HTMLElement[]).map((slot) => `${slot.getAttribute("data-rail-slot")}:${slot.textContent}`)).toEqual(["needs:2", "live:1"]);

  expect(row("ledger").getAttribute("title")).toBe("ledger · 2 need you · 1 working · 2 conversations · updated 30s");
  expect(row("harbor").getAttribute("title")).toBe("harbor · 1 conversation · updated 3h");
  expect(row("ledger").getAttribute("aria-current")).toBe("page");
  expect(sections(container)).toEqual([["Projects", "2", false]]);

  flushSync(() => setLocale("uk"));
  expect(slots("harbor")).toEqual(["age:3 год"]);
  expect(row("ledger").getAttribute("title")).toBe("ledger · 2 чекають на вас · 1 працює · 2 розмови · оновлено 30 с");
  expect(sections(container)).toEqual([["Проєкти", "2", false]]);
});

test("projects that share a name say where each one lives, in the row, its tooltip and its menu's name; other rows stay one line (#37)", () => {
  const container = renderRail(() => {}, {
    files: [
      fileEntry({ path: "/sessions/first.jsonl", project: "dir-first", projectName: "new-chat" }),
      fileEntry({ path: "/sessions/second.jsonl", project: "dir-second", projectName: "new-chat" }),
      fileEntry({ path: "/sessions/notes.jsonl", project: "dir-notes", projectName: "Мої нотатки" }),
    ],
    projectCwds: { "dir-first": "/srv/Codex/2026-07-09/new-chat", "dir-second": "/srv/Codex/2026-07-10/new-chat", "dir-notes": "/srv/Мої нотатки" },
    selected: "dir-first",
  });
  const place = (project: string) => container.querySelector(`[data-rail-project="${project}"] [data-rail-place]`)?.textContent ?? null;
  expect(["dir-first", "dir-second", "dir-notes"].map(place)).toEqual(["2026-07-09", "2026-07-10", null]);
  expect(container.querySelector('[data-rail-project="dir-second"]')!.getAttribute("title")).toStartWith("new-chat · 2026-07-10 · ");
  expect(container.querySelector('[data-rail-row-menu="dir-second"]')!.getAttribute("aria-label")).toBe(translate("en", "rail.row.actions", { name: "new-chat, 2026-07-10" }));
});

test("the archive is a labelled fold with its count; unfolded, its rows select and their menu restores instead of crowning", () => {
  const selected: string[] = [];
  const container = renderRail((project) => selected.push(project), {
    archivedProjects: new Set(["CelestiaCompose"]),
    onToggleCrown: () => {},
  });
  const fold = container.querySelector("[data-rail-archive]") as HTMLElement;
  expect(fold.querySelector("[data-rail-label]")?.textContent).toBe("Archive");
  expect(fold.querySelector("[data-rail-count]")?.textContent).toBe("1");
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  /* Folded, the archived project is not in the list at all, and "Projects" counts the rest. */
  expect(container.querySelector('[data-rail-project="CelestiaCompose"]')).toBeNull();
  expect(sections(container)).toEqual([["Projects", "1", false]]);

  flushSync(() => fold.dispatchEvent(click()));
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  const archived = container.querySelector('[data-rail-archived] [data-rail-project="CelestiaCompose"]') as HTMLElement;
  expect(archived).not.toBeNull();
  /* No row carries a crown control any more: crowning is a row of the project's menu, which an archived row lacks. */
  expect(container.querySelectorAll("[data-rail-crown]")).toHaveLength(0);
  flushSync(() => container.querySelector('[data-rail-archived] [data-rail-row-menu="CelestiaCompose"]')!.dispatchEvent(click()));
  const items = [...document.querySelectorAll("[data-row-menu='CelestiaCompose'] [data-row-menu-item]")].map((item) => item.getAttribute("data-row-menu-item"));
  expect(items).not.toContain("crown");
  flushSync(() => archived.dispatchEvent(click()));
  expect(selected).toEqual(["CelestiaCompose"]);
});

/* Create-project shares one shape across the tests below: a rail with the
   suggestion source answering, the form open, and the picker driven the way an
   operator drives it — open the list, click a row, or type a path into the
   filter field. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const type = (input: HTMLInputElement, value: string) => {
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!
    .onChange({ target: { value } });
};
const press = (element: Element | null, key: string) =>
  flushSync(() => element?.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event));

function createForm(container: HTMLElement) {
  const query = <T extends Element>(selector: string) => container.querySelector(selector) as unknown as T | null;
  const trigger = () => query<HTMLElement>("[data-directory-trigger]")!;
  const filter = () => query<HTMLInputElement>('input[role="combobox"]');
  return {
    form: () => query<HTMLFormElement>("form")!,
    formPresent: () => query<HTMLFormElement>("form") !== null,
    nameInput: () => ([...container.querySelectorAll("form input")] as unknown as HTMLInputElement[])[0]!,
    trigger,
    filter,
    chosenRoot: () => trigger().getAttribute("data-directory-value"),
    pickerOpen: () => query<HTMLElement>('[data-directory-picker="open"]') !== null,
    /* The popup is absolutely positioned out of the trigger and covers what
       follows it, so a refusal is only readable while it precedes the picker
       among the form's own rows (issue #1223). */
    messagePrecedesPicker: () => {
      const rows = [...query<HTMLFormElement>("form")!.children] as unknown as HTMLElement[];
      const message = rows.findIndex((row) => /text-(danger|warning)/.test(row.className));
      const picker = rows.findIndex((row) => row.hasAttribute("data-directory-picker"));
      return message > -1 && picker > -1 && message < picker;
    },
    optionValues: () => ([...container.querySelectorAll("[data-directory-option]")] as unknown as HTMLElement[])
      .map((option) => option.getAttribute("data-directory-option")),
    openPicker: () => flushSync(() => trigger().dispatchEvent(click())),
    /* The trigger toggles: pressed while the list is open it is how the
       operator reaches the Create button the list covers. */
    closePicker: () => flushSync(() => trigger().dispatchEvent(click())),
    pick: (dir: string) => flushSync(() =>
      (container.querySelector(`[data-directory-option="${dir}"]`) as unknown as HTMLElement).dispatchEvent(click())),
    typeQuery: (value: string) => flushSync(() => type(filter()!, value)),
    typePath: (value: string) => {
      flushSync(() => type(filter()!, value));
      press(filter(), "Enter");
    },
    existingToggle: () => query<HTMLElement>("[data-create-existing-toggle]"),
    openExisting: () => flushSync(() => query<HTMLElement>("[data-create-existing-toggle]")!.dispatchEvent(click())),
    submit: () => flushSync(() =>
      query<HTMLFormElement>("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event)),
    offerButton: () => ([...container.querySelectorAll("button")] as unknown as HTMLElement[])
      .find((button) => button.textContent === "Create directory and project"),
  };
}

/* `existing` opens «Use an existing folder…», the collapsed secondary path the
   picker cases below drive; the by-name cases leave it closed. */
async function openCreateForm(
  onCreateProject: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>,
  onSelect: (project: string) => void = () => {},
  { existing = true }: { existing?: boolean } = {},
): Promise<ReturnType<typeof createForm>> {
  const container = renderRail(onSelect, { onCreateProject });
  const open = container.querySelector(`button[aria-label="${translate(getLocale(), "rail.createProject")}"]`)!;
  flushSync(() => open.dispatchEvent(click()));
  await settle();
  const ui = createForm(container);
  if (existing) {
    ui.openExisting();
    await settle();
  }
  return ui;
}

/* Issue #1223: the root field was a bare text input demanding a typed absolute
   path. It is a picker over real directory suggestions, and choosing one names
   the project — so the usual path is pick, then confirm. */
test("create-project: the root is picked from real suggestions, and the chosen directory names the project", async () => {
  suggestedDirs = ["/data/projects/fresh-idea", "/data/projects/older-idea"];
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });

  /* One text field remains — the name. The root is the picker. */
  expect(ui.form().querySelectorAll("input")).toHaveLength(1);
  expect(ui.trigger()).not.toBeNull();
  expect(suggestionQueries).toEqual([""]);

  ui.openPicker();
  expect(ui.optionValues()).toEqual(suggestedDirs);
  ui.pick("/data/projects/fresh-idea");
  expect(ui.chosenRoot()).toBe("/data/projects/fresh-idea");
  /* The name arrives with it, still editable. */
  expect(ui.nameInput().value).toBe("fresh-idea");

  ui.submit();
  await settle();
  expect(creations).toEqual([["fresh-idea", "/data/projects/fresh-idea"]]);
});

test("create-project: a typed name of their own survives choosing a directory", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });
  flushSync(() => type(ui.nameInput(), "Operator's own name"));
  ui.openPicker();
  ui.pick("/data/projects/fresh-idea");
  expect(ui.nameInput().value).toBe("Operator's own name");
  ui.submit();
  await settle();
  expect(creations).toEqual([["Operator's own name", "/data/projects/fresh-idea"]]);
});

test("create-project: typing a path stays possible, and points the suggestions at that directory", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const ui = await openCreateForm(async () => ({ ok: true, project: "dir-0123456789abcdef0123456789abcdef" }));
  ui.openPicker();
  ui.typePath("/data/elsewhere/hand-typed");
  expect(ui.chosenRoot()).toBe("/data/elsewhere/hand-typed");
  /* Suggestions follow what is being spelled out, verbatim: the picker filters
     the rows it holds, and the directory create-project is after is exactly the
     one no list of rows carries. */
  expect(suggestionQueries).toEqual(["", "/data/elsewhere/hand-typed"]);
  /* Reopening on a chosen path asks about the directory it sits in — that is a
     request to browse, not a prefix to match against the one path in hand. */
  ui.openPicker();
  expect(suggestionQueries).toEqual(["", "/data/elsewhere/hand-typed", "/data/elsewhere/"]);
});

/* Issue #1223: the picker can only filter the rows it was handed, and one
   bounded answer cannot hold every anchor's contents — a machine that keeps its
   checkouts in one container fills the whole answer from that container alone.
   So a filter word has to reach the server, which can see the rest. */
test("create-project: a filter word is asked of the server, not just of the rows already held", async () => {
  suggestedDirs = ["/data/projects/crowded-01", "/data/projects/crowded-02"];
  const ui = await openCreateForm(async () => ({ ok: true, project: "dir-0123456789abcdef0123456789abcdef" }));
  ui.openPicker();
  expect(ui.optionValues()).toEqual(suggestedDirs);

  suggestedDirs = ["/work/quiet-anchor/starved-idea"];
  ui.typeQuery("starved");
  expect(suggestionQueries).toEqual(["", "starved"]);
  await settle();
  /* The row from the anchor the browse never reached is now listed, and a bare
     word is still not offered as a directory of its own. */
  expect(ui.optionValues()).toEqual(["/work/quiet-anchor/starved-idea"]);
  ui.pick("/work/quiet-anchor/starved-idea");
  expect(ui.chosenRoot()).toBe("/work/quiet-anchor/starved-idea");
});

/* The list covers the Create button, so reaching Create means leaving the list
   first — which used to discard the typed root and answer "Choose a directory",
   a step that worked before the root became a picker (issue #1223). */
test("create-project: a path typed into the list survives closing it, and Create carries it", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });
  ui.openPicker();
  ui.typeQuery("/data/projects/typed-then-closed");
  ui.closePicker();
  expect(ui.pickerOpen()).toBe(false);
  expect(ui.chosenRoot()).toBe("/data/projects/typed-then-closed");
  /* And the name it implies arrives with it, as with any other way of choosing. */
  expect(ui.nameInput().value).toBe("typed-then-closed");
  ui.submit();
  await settle();
  expect(creations).toEqual([["typed-then-closed", "/data/projects/typed-then-closed"]]);
});

test("create-project: a typed path that a suggestion begins with is not swapped for it", async () => {
  /* The directory create-project is for does not exist yet, so it is routinely
     a prefix of one that does (`api` beside `api-old`). Committing the
     suggestion instead would name the project from the wrong basename and
     register it where nobody typed (issue #1223). */
  suggestedDirs = ["/data/projects/api-old"];
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });
  ui.openPicker();
  ui.typePath("/data/projects/api");
  expect(ui.chosenRoot()).toBe("/data/projects/api");
  expect(ui.nameInput().value).toBe("api");
  ui.submit();
  await settle();
  expect(creations).toEqual([["api", "/data/projects/api"]]);
});

/* The three outcomes, told apart. First: a path that was never made absolute
   says exactly that and answers with the completion. `~/…` is the shape that
   reaches this refusal from the UI — it names a place, so the picker commits
   it, and only the server knows it is not a full path (issue #1223). */
async function refuseRelativeRoot(expectedMessage: string) {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const creations: Array<string | null> = [];
  const ui = await openCreateForm(async (_name, root) => {
    creations.push(root);
    return { ok: false, code: "RELATIVE_ROOT" };
  });
  ui.openPicker();
  ui.typePath("~/relative-idea");
  expect(ui.chosenRoot()).toBe("~/relative-idea");
  ui.submit();
  await settle();

  expect(creations).toEqual(["~/relative-idea"]);
  expect(ui.form().textContent).toContain(expectedMessage);
  /* The completion is offered rather than the rejection: the list is open on
     the suggestions and leads with one, one click from a real path. The
     rejected text is gone from the field — the picker puts the value it holds
     at the head of its list, highlighted and badged "current", so leaving it
     there would open the completion on the very input it exists to replace. */
  expect(ui.pickerOpen()).toBe(true);
  expect(ui.chosenRoot()).toBe("");
  expect(ui.optionValues()).toEqual(["/data/projects/fresh-idea"]);
  expect(ui.offerButton()).toBeUndefined();
  /* And it is readable while that list is open: the popup drops out of the
     trigger over everything below it, so the words explaining the refusal have
     to sit above the control the same commit opened. */
  expect(ui.messagePrecedesPicker()).toBe(true);
}

/* The other half of one path definition: a fragment is not a path, so it never
   becomes a root to submit in the first place (issue #1223). */
test("create-project: a relative fragment is never committed as a root", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const creations: Array<string | null> = [];
  const ui = await openCreateForm(async (_name, root) => {
    creations.push(root);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });
  flushSync(() => type(ui.nameInput(), "Relative Idea"));
  ui.openPicker();
  ui.typePath("notes/relative-idea");
  expect(ui.chosenRoot()).toBe("");
  ui.submit();
  await settle();
  /* The fragment is not sent as a root. The name alone is enough to create, so
     the form no longer asks for a directory it does not need. */
  expect(creations).toEqual([null]);
});

test("create-project: a root that is not a full path says so and opens the completion", async () => {
  await refuseRelativeRoot("A full path is required");
});

test("create-project: the same refusal reads in Ukrainian", async () => {
  setLocale("uk");
  await refuseRelativeRoot("Потрібен повний шлях");
});

/* Second outcome (issue #1122, reworded by #1223): an absolute path that is
   absent is recoverable, named in the message, and offers to be created — the
   same position the pipeline preflight already takes. */
test("create-project: a missing directory names the path and offers mkdir-and-create", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const selections: string[] = [];
  const creations: Array<[string, string | null, boolean]> = [];
  let outcome: CreateProjectOutcome = { ok: false, code: "MISSING_DIRECTORY" };
  const ui = await openCreateForm(async (name, root, options) => {
    creations.push([name, root, options?.createRoot === true]);
    return outcome;
  }, (project) => selections.push(project));
  ui.openPicker();
  ui.typePath("/data/projects/not-there-yet");
  ui.submit();
  await settle();
  expect(creations).toEqual([["not-there-yet", "/data/projects/not-there-yet", false]]);
  expect(ui.form().textContent).toContain("The directory does not exist: /data/projects/not-there-yet");
  expect(ui.offerButton()).toBeDefined();

  /* Choosing another root retracts the offer — it was made for that path. */
  ui.openPicker();
  ui.pick("/data/projects/fresh-idea");
  expect(ui.offerButton()).toBeUndefined();
  ui.submit();
  await settle();
  expect(ui.offerButton()).toBeDefined();

  /* The offered action resubmits with the mkdir opt-in; a failed mkdir reads
     back its cause and retracts the offer. */
  outcome = { ok: false, code: "MKDIR_FAILED", message: "EACCES: permission denied, mkdir '/data/projects/fresh-idea'" };
  flushSync(() => ui.offerButton()!.dispatchEvent(click()));
  await settle();
  expect(creations[creations.length - 1]).toEqual(["fresh-idea", "/data/projects/fresh-idea", true]);
  expect(ui.form().textContent).toContain("Couldn't create the directory");
  expect(ui.form().textContent).toContain("EACCES");
  expect(ui.offerButton()).toBeUndefined();
  expect(selections).toEqual([]);

  /* Success through the offer selects the project and closes the form. */
  outcome = { ok: false, code: "MISSING_DIRECTORY" };
  ui.submit();
  await settle();
  outcome = { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  flushSync(() => ui.offerButton()!.dispatchEvent(click()));
  await settle();
  expect(selections).toEqual(["dir-0123456789abcdef0123456789abcdef"]);
  expect(ui.formPresent()).toBe(false);
});

/* Third outcome: an absolute directory that already carries a project keeps
   the duplicate message, and a success closes the form onto the new project. */
test("create-project: a duplicate keeps its own message, then a success selects the project", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const selections: string[] = [];
  const creations: Array<[string, string | null]> = [];
  let outcome: CreateProjectOutcome = { ok: false, code: "DUPLICATE_PROJECT" };
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return outcome;
  }, (project) => selections.push(project));
  ui.openPicker();
  ui.pick("/data/projects/fresh-idea");
  ui.submit();
  await settle();
  expect(creations).toEqual([["fresh-idea", "/data/projects/fresh-idea"]]);
  expect(ui.form().textContent).toContain("This project already exists");
  expect(ui.form().textContent).not.toContain("Directory not found");
  expect(selections).toEqual([]);

  outcome = { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  ui.submit();
  await settle();
  expect(selections).toEqual(["dir-0123456789abcdef0123456789abcdef"]);
});

/* A root outside the directories the viewer knows is refused in its own words
   (issue #1223) — the bound the suggestions honour is the bound creation has. */
test("create-project: a root outside the known areas is refused in its own words", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const ui = await openCreateForm(async () => ({ ok: false, code: "OUTSIDE_ROOTS" }));
  ui.openPicker();
  ui.typePath("/somewhere/else/entirely");
  ui.submit();
  await settle();
  expect(ui.form().textContent).toContain("outside the known project directories");
});

/* docs/design/create-project-by-name.md §5: the name is the only required
   field, and the existing-folder path is secondary and collapsed. */
test("create-project: a name alone creates the project, with no folder picker and no directory request", async () => {
  const creations: Array<[string, string | null, unknown]> = [];
  const selections: string[] = [];
  const ui = await openCreateForm(async (name, root, options) => {
    creations.push([name, root, options]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef", root: "/work/projects/pr-gram" };
  }, (project) => selections.push(project), { existing: false });

  expect(ui.trigger()).toBeNull();
  expect(suggestionQueries).toEqual([]);
  expect(ui.existingToggle()?.textContent).toBe("Use an existing folder…");
  expect(ui.existingToggle()?.getAttribute("aria-expanded")).toBe("false");

  flushSync(() => type(ui.nameInput(), "PR GRAM"));
  expect(ui.form().querySelector("[data-create-folder-preview]")?.textContent).toBe("New folder: pr-gram");
  ui.submit();
  await settle();
  expect(creations).toEqual([["PR GRAM", null, undefined]]);
  expect(selections).toEqual(["dir-0123456789abcdef0123456789abcdef"]);
  expect(suggestionQueries).toEqual([]);
});

test("create-project: an empty name still asks for a name, never for a path", async () => {
  const creations: unknown[] = [];
  const ui = await openCreateForm(async (...args) => {
    creations.push(args);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  }, undefined, { existing: false });
  ui.submit();
  await settle();
  expect(creations).toEqual([]);
  expect(ui.form().textContent).toContain("Enter a project name");
  expect(ui.form().textContent).not.toMatch(/path|directory/i);
});

test("create-project: the existing-folder section opens on demand, asks for suggestions only then, and closes back to a name-only form", async () => {
  suggestedDirs = ["/data/projects/fresh-idea"];
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  }, undefined, { existing: false });
  expect(suggestionQueries).toEqual([]);
  flushSync(() => type(ui.nameInput(), "PR GRAM"));
  ui.openExisting();
  await settle();
  expect(suggestionQueries).toEqual([""]);
  expect(ui.existingToggle()?.textContent).toBe("Back to a new folder");
  /* Nothing chosen: the picker reads as an invitation and the line under the
     name says the empty field still creates the new folder. */
  expect(ui.trigger()?.textContent).toBe("Choose a folder…");
  expect(ui.form().querySelector("[data-create-folder-preview]")?.textContent).toBe("No folder chosen: a new folder pr-gram will be created");
  /* The line follows the picker, so it reads as part of the folder choice and not as a note on the name. */
  expect(ui.trigger().compareDocumentPosition(ui.form().querySelector("[data-create-folder-preview]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  ui.openPicker();
  ui.pick("/data/projects/fresh-idea");
  expect(ui.form().querySelector("[data-create-folder-preview]")).toBeNull();
  ui.openExisting();
  await settle();
  expect(ui.trigger()).toBeNull();
  flushSync(() => type(ui.nameInput(), "Back To Names"));
  ui.submit();
  await settle();
  expect(creations).toEqual([["Back To Names", null]]);
});

test("create-project: a project that already carries the name is reported, and «Open it» selects it", async () => {
  const selections: string[] = [];
  const container = renderRail((project) => selections.push(project), {
    onCreateProject: async () => ({
      ok: false, code: "DUPLICATE_NAME", project: "repo-existing", displayName: "PR GRAM", root: "/work/projects/pr-gram",
    }),
  });
  flushSync(() => container.querySelector(`button[aria-label="Create project"]`)!.dispatchEvent(click()));
  await settle();
  const ui = createForm(container);
  flushSync(() => type(ui.nameInput(), "pr gram"));
  ui.submit();
  await settle();
  expect(ui.form().textContent).toContain("A project named «PR GRAM» already exists");
  const open = container.querySelector("[data-create-open-existing]") as unknown as HTMLElement;
  expect(open.textContent).toBe("Open it");
  flushSync(() => open.dispatchEvent(click()));
  expect(selections).toEqual(["repo-existing"]);
});

test("create-project: a taken name leaves «Open it» as the one filled action and no folder line", async () => {
  const ui = await openCreateForm(async () => ({ ok: false, code: "DUPLICATE_NAME", project: "repo-existing", displayName: "PR GRAM", root: null }), undefined, { existing: false });
  flushSync(() => type(ui.nameInput(), "PR GRAM"));
  expect(ui.form().querySelector("[data-create-folder-preview]")).not.toBeNull();
  ui.submit();
  await settle();
  expect(ui.form().querySelector("[data-create-folder-preview]")).toBeNull();
  const buttons = [...ui.form().querySelectorAll("button")] as unknown as HTMLElement[];
  expect(buttons.some((button) => button.getAttribute("type") === "submit")).toBe(false);
  expect(buttons.filter((button) => /\bbg-brand\b/.test(button.className)).map((button) => button.textContent)).toEqual(["Open it"]);
  /* «Open it» stands where Create stood, so Cancel sits beside it in the same row. */
  const openIt = ui.form().querySelector("[data-create-open-existing]") as unknown as HTMLElement;
  expect(buttons.filter((button) => button.parentElement === openIt.parentElement).map((button) => button.textContent)).toEqual(["Open it", "Cancel"]);
});

test("create-project: a projects folder inside a Git repository gives a short line without the path and no folder line", async () => {
  const ui = await openCreateForm(async () => ({ ok: false, code: "PARENT_IN_REPOSITORY", parent: "/work/projects" }), undefined, { existing: false });
  flushSync(() => type(ui.nameInput(), "PR GRAM"));
  ui.submit();
  await settle();
  const line = ui.form().querySelector('[role="alert"]')?.textContent ?? "";
  expect(line).toBe("The projects folder is inside a Git repository — choose an existing folder");
  expect(line).not.toContain("/work/projects");
  expect(ui.form().querySelector("[data-create-folder-preview]")).toBeNull();
});

test("create-project: editing the name clears the collision line", async () => {
  const ui = await openCreateForm(async () => ({ ok: false, code: "DUPLICATE_NAME", project: "repo-existing", displayName: "PR GRAM", root: null }), undefined, { existing: false });
  flushSync(() => type(ui.nameInput(), "PR GRAM"));
  ui.submit();
  await settle();
  expect(ui.form().querySelector("[data-create-open-existing]")).not.toBeNull();
  flushSync(() => type(ui.nameInput(), "PR GRAM 2"));
  expect(ui.form().querySelector("[data-create-open-existing]")).toBeNull();
  expect(ui.form().textContent).not.toContain("already exists");
});

test("create-project: no refusal on the default flow tells anyone to type a path, in either language", async () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    for (const code of ["NO_FREE_FOLDER", "PARENT_IN_REPOSITORY", "MKDIR_FAILED", "STORE_ERROR", "workspace_forbidden", "NETWORK", "INVALID_REQUEST"]) {
      const ui = await openCreateForm(async () => ({ ok: false, code, parent: "/work/projects" }), undefined, { existing: false });
      flushSync(() => type(ui.nameInput(), "PR GRAM"));
      ui.submit();
      await settle();
      const line = ui.form().querySelector('[role="alert"]')?.textContent ?? "";
      expect(line).not.toBe("");
      /* PARENT_IN_REPOSITORY names the owner's folder-choice section on purpose. */
      if (code !== "PARENT_IN_REPOSITORY") expect(line).not.toMatch(/path|шлях/i);
      flushSync(() => root?.unmount());
      root = null;
      dom.document.body.replaceChildren();
    }
  }
});

test("create-project: the folder-name preview follows Ukrainian names", async () => {
  const ui = await openCreateForm(async () => ({ ok: true, project: "dir-0123456789abcdef0123456789abcdef" }), undefined, { existing: false });
  flushSync(() => type(ui.nameInput(), "Мій проєкт"));
  expect(ui.form().querySelector("[data-create-folder-preview]")?.textContent).toBe("New folder: mii-proiekt");
  setLocale("uk");
});

test("create-project: a team member gets the default flow only, with their workspace sent", async () => {
  setTeamViewForTests({ mode: "team", me: { id: "m_1", name: "Member", color: "sky", initials: "M", role: "member", status: "active", telegram: null }, members: [], methods: { approval: true, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
  setWorkspacesForTests({
    mode: "team", canManage: false,
    workspaces: [
      { id: `w_${"a".repeat(32)}`, name: "Alpha", color: "sky", createdAt: "2026-01-01T00:00:00.000Z", projects: [] },
      { id: `w_${"b".repeat(32)}`, name: "Beta", color: "lime", createdAt: "2026-01-01T00:00:00.000Z", projects: [] },
    ],
  });
  try {
    const creations: Array<[string, string | null, unknown]> = [];
    const ui = await openCreateForm(async (name, root, options) => {
      creations.push([name, root, options]);
      return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
    }, undefined, { existing: false });
    expect(ui.existingToggle()).toBeNull();
    const select = ui.form().querySelector("[data-create-workspace]") as unknown as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect([...select.options].map((option) => option.textContent)).toEqual(["Alpha", "Beta"]);
    flushSync(() => type(ui.nameInput(), "PR GRAM"));
    ui.submit();
    await settle();
    expect(creations).toEqual([["PR GRAM", null, { workspaceId: `w_${"a".repeat(32)}` }]]);
    expect(suggestionQueries).toEqual([]);
  } finally {
    setTeamViewForTests(null);
    setWorkspacesForTests(null);
  }
});

/* The real hook and its real fetch: what goes over the wire for each flow. */
test("create-project: the hook sends {name} for a name alone, and forwards the workspace and the server's collision details", async () => {
  const bodies: unknown[] = [];
  const answers: Array<{ status: number; body: unknown }> = [
    { status: 200, body: { ok: true, project: "dir-0123456789abcdef0123456789abcdef", displayName: "PR GRAM", root: "/work/projects/pr-gram", createdAt: 1 } },
    { status: 409, body: { error: "DUPLICATE_NAME", message: "x", project: "repo-existing", displayName: "PR GRAM", root: null } },
    { status: 403, body: { error: "workspace access denied", code: "workspace_forbidden" } },
  ];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? "null"));
    const next = answers.shift()!;
    return { ok: next.status === 200, status: next.status, json: async () => next.body };
  }) as unknown as typeof fetch;
  try {
    let create!: ReturnType<typeof useProjectCuration>["createProject"];
    function Probe() {
      create = useProjectCuration([], []).createProject;
      return null;
    }
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    flushSync(() => root!.render(<Probe />));
    const ok = await create("PR GRAM", null, { workspaceId: `w_${"a".repeat(32)}` });
    const twin = await create("PR GRAM", null);
    const gate = await create("PR GRAM", null, { workspaceId: `w_${"a".repeat(32)}` });
    expect(bodies).toEqual([
      { name: "PR GRAM", workspaceId: `w_${"a".repeat(32)}` },
      { name: "PR GRAM" },
      { name: "PR GRAM", workspaceId: `w_${"a".repeat(32)}` },
    ]);
    expect(ok).toEqual({ ok: true, project: "dir-0123456789abcdef0123456789abcdef", root: "/work/projects/pr-gram" });
    expect(twin).toEqual({ ok: false, code: "DUPLICATE_NAME", message: "x", project: "repo-existing", displayName: "PR GRAM", root: null });
    expect(gate).toMatchObject({ ok: false, code: "workspace_forbidden" });
  } finally {
    globalThis.fetch = previous;
  }
});

/* Restore the real fetch for any later test file sharing this process. */
afterAll(() => {
  globalThis.fetch = realFetch;
});


test("create-project under WSL 2: the server's drives are offered, a pasted Windows path is created as its mount, and the drive gets its line", async () => {
  suggestedDirs = ["/home/user/Projects/fresh-idea"];
  suggestedWsl = { mountRoot: "/mnt/", distro: "Ubuntu", drives: ["/mnt/c", "/mnt/d"] };
  const creations: Array<[string, string | null]> = [];
  const ui = await openCreateForm(async (name, root) => {
    creations.push([name, root]);
    return { ok: true, project: "dir-0123456789abcdef0123456789abcdef" };
  });
  ui.openPicker();
  expect(ui.optionValues()).toEqual(["/home/user/Projects/fresh-idea", "/mnt/c", "/mnt/d"]);
  ui.typePath("D:\\projects\\foo");
  expect(ui.chosenRoot()).toBe("/mnt/d/projects/foo");
  expect(ui.nameInput().value).toBe("foo");
  expect(ui.form().querySelector("[data-directory-wsl-hint]")?.textContent).toContain("WSL home");
  ui.submit();
  await settle();
  expect(creations).toEqual([["foo", "/mnt/d/projects/foo"]]);
});

test("create-project off WSL: the same answer without its WSL part offers no drives and no line", async () => {
  suggestedDirs = ["/home/user/Projects/fresh-idea"];
  const ui = await openCreateForm(async () => ({ ok: true, project: "dir-0123456789abcdef0123456789abcdef" }));
  ui.openPicker();
  expect(ui.optionValues()).toEqual(["/home/user/Projects/fresh-idea"]);
  expect(ui.form().querySelector("[data-directory-drives]")).toBeNull();
  ui.typePath("/mnt/d/projects/foo");
  expect(ui.chosenRoot()).toBe("/mnt/d/projects/foo");
  expect(ui.form().querySelector("[data-directory-wsl-hint]")).toBeNull();
});
