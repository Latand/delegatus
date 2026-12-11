import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { RailSystemRows } from "@/components/legatus/railSystem";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import { MOBILE_LAYOUT_QUERY, mobileLayoutViewport } from "@/lib/attention/eligibility";
import { getLocale, setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { ProjectRail } from "./ProjectRail";
import { OVERVIEW } from "./projectModel";

/* The sidebar's group under Overview, desktop (docs/design/quick-agent-launch.md,
   B1): Legatus and New agent, then one thin line, then the projects. The phone's
   sheet draws the same line (MobileSheetDivider). Rows are checked by their data
   attributes, and by the document order the eye reads them in. */

/* React needs this before `act` will drive effects. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = new Window({ url: "http://localhost/" });

let viewportWidth = 1280;
const matchMediaStub = (query: string) => ({
  matches: query === MOBILE_LAYOUT_QUERY && mobileLayoutViewport({ width: viewportWidth, height: 844 }),
  media: String(query),
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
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
  KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  matchMedia: matchMediaStub,
});

/* The rail's footers poll APIs on mount and tolerate a refusal. */
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
setRuntimeUiEnabledForTests(false);
afterAll(() => {
  setRuntimeUiEnabledForTests(null);
  globalThis.fetch = realFetch;
});

function fileEntry(project: string): FileEntry {
  return {
    path: `/sessions/${project}.jsonl`, root: "claude-projects", name: `${project}.jsonl`, project,
    title: "Session", engine: "claude", kind: "session", fmt: "claude", parent: null,
    mtime: 1_000, size: 1, activity: "idle", proc: null, pid: null, model: null,
    pendingQuestion: null, waitingInput: null,
  } as FileEntry;
}
const files = [fileEntry("CelestiaCompose"), fileEntry("harbor-docs")];

let root: Root | null = null;
function unmount() {
  if (root) act(() => root?.unmount());
  root = null;
  dom.document.body.replaceChildren();
}

afterEach(async () => {
  /* The rail's footers resolve their own failed fetches after the assertions;
     settle them inside act so React never reports an unwrapped update. */
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  unmount();
  setLocale("en");
  viewportWidth = 1280;
});

interface Calls { select: string[]; legatus: number; newAgent: number }

function rows(extra: Partial<RailSystemRows> = {}, calls?: Calls): RailSystemRows {
  return {
    legatusSelected: false, needs: 3, working: 2, tickTone: null,
    onOpenLegatus: () => { if (calls) calls.legatus += 1; },
    onNewAgent: () => { if (calls) calls.newAgent += 1; },
    ...extra,
  };
}

function renderRail(props: Partial<React.ComponentProps<typeof ProjectRail>> = {}, calls?: Calls): HTMLElement {
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  root = createRoot(container as unknown as Element);
  act(() => root!.render(
    <ProjectRail
      files={files}
      projectCatalog={[]}
      pipelines={[]}
      workflows={[]}
      archivedProjects={new Set()}
      selected={OVERVIEW}
      loaded
      now={2_000}
      needsYouCounts={new Map([["CelestiaCompose", 2]])}
      onSelect={(project) => { calls?.select.push(project); }}
      {...props}
    />,
  ));
  return container as unknown as HTMLElement;
}

const query = (host: HTMLElement, selector: string) => host.querySelector(selector) as unknown as HTMLElement | null;
const overview = (host: HTMLElement) => query(host, "[data-rail-overview]")!;
const legatus = (host: HTMLElement) => query(host, "[data-rail-legatus]")!;
const newAgent = (host: HTMLElement) => query(host, "[data-rail-new-agent]")!;
const divider = (host: HTMLElement) => query(host, "[data-rail-system-divider]");
const firstProject = (host: HTMLElement) => query(host, "[data-rail-project]")!;
const click = (node: HTMLElement) => act(() => node.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event));
/** Whether `later` stands after `earlier` in the page's reading order. */
const follows = (earlier: HTMLElement, later: HTMLElement) => {
  const all = [...dom.document.body.querySelectorAll("*")] as unknown as HTMLElement[];
  return all.indexOf(earlier) >= 0 && all.indexOf(later) > all.indexOf(earlier);
};

/** Type into the rail's controlled filter through React's own onChange. */
function typeFilter(host: HTMLElement, value: string) {
  const input = host.querySelector("input") as unknown as HTMLInputElement;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  const props = (input as unknown as Record<string, { onChange(event: unknown): void }>)[propsKey]!;
  act(() => {
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    props.onChange({ target: input, currentTarget: input });
  });
}

test("a rail without the system group draws neither its rows nor its line", () => {
  const host = renderRail();
  expect(overview(host)).not.toBeNull();
  expect(query(host, "[data-rail-system]")).toBeNull();
  expect(legatus(host)).toBeNull();
  expect(newAgent(host)).toBeNull();
  expect(divider(host)).toBeNull();
});

for (const [lang, width] of [["en", 1280], ["uk", 1280], ["en", 390], ["uk", 390]] as const) {
  test(`${width}px in ${lang}: Overview, Legatus, New agent, one line, then the projects`, () => {
    viewportWidth = width;
    setLocale(lang);
    const host = renderRail({ system: rows() });
    expect(getLocale()).toBe(lang);

    const line = divider(host)!;
    expect(host.querySelectorAll("[data-rail-system-divider]")).toHaveLength(1);
    expect(follows(overview(host), legatus(host))).toBe(true);
    expect(follows(legatus(host), newAgent(host))).toBe(true);
    expect(follows(newAgent(host), line)).toBe(true);
    expect(follows(line, firstProject(host))).toBe(true);

    /* The line follows the group and stands outside it, and no assistive technology reads it. */
    const group = query(host, "[data-rail-system]")!;
    expect(group.contains(line)).toBe(false);
    expect(group.nextElementSibling).toBe(line);
    expect(group.getAttribute("aria-label")).toBe(translate(lang, "legatus.rail.groupAria"));
    expect(line.getAttribute("aria-hidden")).toBe("true");
    expect(line.textContent).toBe("");

    /* The rows read in the language of the page. */
    expect(legatus(host).querySelector("[data-rail-label]")?.textContent).toBe(translate(lang, "legatus.rail.row"));
    expect(newAgent(host).querySelector("[data-rail-label]")?.textContent).toBe(translate(lang, "legatus.rail.newAgent"));

    /* All three rows share one height rule and one frame: the same classes decide both. */
    const heightOf = (row: HTMLElement) => row.className.split(" ").filter((name) => name.startsWith("min-h-"));
    expect(heightOf(legatus(host))).toEqual(heightOf(overview(host)));
    expect(heightOf(newAgent(host))).toEqual(heightOf(overview(host)));
    expect(heightOf(overview(host))).toEqual([width === 390 ? "min-h-11" : "min-h-[32px]"]);
    for (const row of [overview(host), legatus(host), newAgent(host)]) {
      expect(row.className).toContain("rounded-[10px]");
      expect(row.className).toContain("px-2.5");
    }
  });
}

/* Every row draws its marks at fixed distances from its right edge, so two rows
   with the same slot sequence put each number in the same column. The age slot
   is the project rows' own; Overview and Legatus close on an unnamed one. */
const markSlots = (row: HTMLElement) => ([...row.querySelectorAll("[data-rail-slot]")] as unknown as HTMLElement[])
  .filter((slot) => slot.getAttribute("data-rail-slot") !== "age")
  .map((slot) => `${slot.getAttribute("data-rail-slot")}|${slot.className}`);
const markText = (row: HTMLElement) => ([...row.querySelectorAll("[data-rail-slot]")] as unknown as HTMLElement[])
  .filter((slot) => slot.getAttribute("data-rail-slot") !== "age")
  .map((slot) => `${slot.getAttribute("data-rail-slot")}:${slot.textContent}`);
/** harbor-docs with one agent whose turn is running now. */
const liveHarbor: FileEntry = { ...fileEntry("harbor-docs"), path: "/sessions/harbor-live.jsonl", name: "harbor-live.jsonl", mtime: 1_990, activity: "live" };

for (const state of [
  {
    /* The reviewed state: no project in the list works, two orchestrators do.
       Legatus's own project is filtered out of the list and a remote seat has
       no local file, so nothing below opens the working column for it. */
    name: "idle projects, Legatus working and waiting",
    files, system: { needs: 3, working: 2 },
    overview: ["needs:2", "live:"], legatus: ["needs:3", "live:2"], waiting: ["needs:2", "live:"],
  },
  {
    name: "idle projects, Legatus working, nothing waits on Legatus",
    files, system: { needs: 0, working: 2 },
    overview: ["needs:2", "live:"], legatus: ["needs:", "live:2"], waiting: ["needs:2", "live:"],
  },
  {
    name: "idle projects and an idle Legatus",
    files, system: { needs: 0, working: 0 },
    overview: ["needs:2"], legatus: ["needs:"], waiting: ["needs:2"],
  },
  {
    name: "a project working, Legatus idle",
    files: [...files, liveHarbor], system: { needs: 0, working: 0 },
    overview: ["needs:2", "live:1"], legatus: ["needs:", "live:"], waiting: ["needs:2", "live:"],
  },
] as const) {
  test(`${state.name}: Overview, Legatus and a waiting project row draw the same columns`, () => {
    const host = renderRail({ files: [...state.files], system: rows(state.system) });
    const waitingRow = query(host, '[data-rail-project="CelestiaCompose"]')!;
    expect(markText(overview(host))).toEqual([...state.overview]);
    expect(markText(legatus(host))).toEqual([...state.legatus]);
    expect(markText(waitingRow)).toEqual([...state.waiting]);
    /* Same slots, same widths, same order on all three rows. */
    expect(markSlots(legatus(host))).toEqual(markSlots(waitingRow));
    expect(markSlots(overview(host))).toEqual(markSlots(waitingRow));
    /* New agent carries no number and no columns. */
    expect(newAgent(host).querySelector("[data-rail-slot]")).toBeNull();
  });
}

test("without the system group the rail's columns follow the projects alone", () => {
  /* The same idle list that opens a working column for a working Legatus opens none without one. */
  const host = renderRail();
  expect(markText(overview(host))).toEqual(["needs:2"]);
  expect(markText(query(host, '[data-rail-project="CelestiaCompose"]')!)).toEqual(["needs:2"]);
});

test("only the screen on show is the current page, and New agent is never current", () => {
  const onOverview = renderRail({ system: rows() });
  expect(overview(onOverview).getAttribute("aria-current")).toBe("page");
  expect(legatus(onOverview).getAttribute("aria-current")).toBeNull();
  expect(newAgent(onOverview).getAttribute("aria-current")).toBeNull();
  unmount();

  /* The Viewer keeps OVERVIEW selected while the Legatus screen is open. */
  const onLegatus = renderRail({ system: rows({ legatusSelected: true }) });
  expect(overview(onLegatus).getAttribute("aria-current")).toBeNull();
  expect(legatus(onLegatus).getAttribute("aria-current")).toBe("page");
  expect(newAgent(onLegatus).getAttribute("aria-current")).toBeNull();
  unmount();

  const onProject = renderRail({ system: rows(), selected: "harbor-docs" });
  expect(overview(onProject).getAttribute("aria-current")).toBeNull();
  expect(legatus(onProject).getAttribute("aria-current")).toBeNull();
  expect(newAgent(onProject).getAttribute("aria-current")).toBeNull();
  expect(query(onProject, '[data-rail-project="harbor-docs"]')!.getAttribute("aria-current")).toBe("page");
});

test("each row does its own one thing: Legatus opens Legatus, New agent starts a launch, neither picks a project", () => {
  const calls: Calls = { select: [], legatus: 0, newAgent: 0 };
  const host = renderRail({ system: rows({}, calls) }, calls);
  click(newAgent(host));
  expect(calls).toEqual({ select: [], legatus: 0, newAgent: 1 });
  click(legatus(host));
  expect(calls).toEqual({ select: [], legatus: 1, newAgent: 1 });
  click(overview(host));
  expect(calls).toEqual({ select: [OVERVIEW], legatus: 1, newAgent: 1 });
  /* The line is not a control. */
  click(divider(host)!);
  expect(calls).toEqual({ select: [OVERVIEW], legatus: 1, newAgent: 1 });
});

test("filtering the projects leaves the group and its line where they stand", () => {
  const host = renderRail({ system: rows() });
  const group = query(host, "[data-rail-system]")!;
  const line = divider(host)!;

  typeFilter(host, "harbor");
  expect([...host.querySelectorAll("[data-rail-project]")].map((row) => row.getAttribute("data-rail-project"))).toEqual(["harbor-docs"]);
  expect(query(host, "[data-rail-system]")).toBe(group);
  expect(divider(host)).toBe(line);
  expect(follows(newAgent(host), line)).toBe(true);
  expect(follows(line, firstProject(host))).toBe(true);

  typeFilter(host, "no such project");
  expect(host.querySelectorAll("[data-rail-project]")).toHaveLength(0);
  expect(query(host, "[data-rail-system]")).toBe(group);
  expect(divider(host)).toBe(line);
  expect(legatus(host)).not.toBeNull();
  expect(newAgent(host)).not.toBeNull();
});

test("pinning a project moves its row, never the group above the projects", () => {
  const host = renderRail({ system: rows(), crownedProjects: new Set(["harbor-docs"]) });
  const line = divider(host)!;
  expect(follows(newAgent(host), line)).toBe(true);
  /* The pinned section and every project row come after the line. */
  expect(follows(line, query(host, "[data-rail-section]")!)).toBe(true);
  for (const row of host.querySelectorAll("[data-rail-project]") as unknown as HTMLElement[]) expect(follows(line, row)).toBe(true);
  /* The pinned row leads the list. */
  expect(firstProject(host).getAttribute("data-rail-project")).toBe("harbor-docs");
});
