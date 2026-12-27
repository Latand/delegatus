import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

/* The model glyph in front of a stage (docs/design/model-glyphs.md): what it
   draws for each model and state, what it leaves to the host's own mark, and
   the name it carries in both languages. */

const dom = new Window({ url: "http://localhost/", width: 800, height: 600 });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, localStorage: dom.localStorage };
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; } });
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { ModelMark, StageGlyph } = await import("./StageGlyph");
const { StageIdentity } = await import("./identityMarks");
const { setLocale } = await import("@/lib/i18n");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  setLocale("en");
});

function mount(node: React.ReactNode): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(node));
  return host;
}

test("a running stage draws its model moving; a settled one carries its state as a badge", () => {
  const host = mount(
    <>
      <StageGlyph state="running" model={{ engine: "claude", model: "fable" }} motion="ordinary" fallback="mark" />
      <StageGlyph state="passed" model={{ engine: "codex", model: "gpt-6-sol" }} fallback="mark" />
      <StageGlyph state="failed" model={{ engine: "codex", model: "gpt-5.6-terra" }} fallback="mark" />
      <StageGlyph state="needs_decision" model={{ engine: "claude", model: "haiku" }} fallback="mark" />
      <StageGlyph state="pending" model={{ engine: "codex", model: "gpt-6-luna" }} fallback="dot" />
    </>,
  );
  const glyphs = [...host.querySelectorAll<HTMLElement>(".mglyph")];
  expect(glyphs.map((glyph) => [glyph.dataset.glyph, glyph.dataset.glyphState, glyph.dataset.live ?? null, Boolean(glyph.querySelector(".mg-badge"))])).toEqual([
    ["fable", "running", "1", false],
    ["sol", "passed", null, true],
    ["terra", "failed", null, true],
    ["haiku", "needs", null, true],
    ["luna", "waiting", null, false],
  ]);
  /* The badge takes the stage's tone from the one tone map. */
  expect(glyphs.map((glyph) => glyph.className.match(/tone-\w+/)?.[0])).toEqual(["tone-active", "tone-ok", "tone-bad", "tone-needs", "tone-idle"]);
  expect(host.querySelector(".pmark, .pdot")).toBeNull();
});

test("a host that prints the state word draws the glyph without a badge, so it keeps all of its ink", () => {
  const host = mount(
    <>
      <StageGlyph state="failed" model={{ engine: "codex", model: "gpt-6-astra" }} fallback="dot" badge={false} />
      <StageGlyph state="passed" model={{ engine: "claude", model: "sonnet" }} fallback="mark" badge={false} />
    </>,
  );
  expect([...host.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => [glyph.dataset.glyphState, Boolean(glyph.querySelector(".mg-badge"))])).toEqual([["failed", false], ["passed", false]]);
});

test("a stage pane's header draws the glyph named, or its tone dot for a model with none", () => {
  const host = mount(
    <>
      <span data-case="glyph"><StageGlyph state="running" model={{ engine: "claude", model: "haiku" }} fallback="tone" named title="Running" /></span>
      <span data-case="dot"><StageGlyph state="running" model={{ engine: "codex", model: "gpt-5.5" }} fallback="tone" named title="Running" /></span>
      <span data-case="settled-dot"><StageGlyph state="passed" model={{ engine: "codex", model: "gpt-5.5" }} fallback="tone" title="Passed" /></span>
    </>,
  );
  const glyph = host.querySelector<HTMLElement>('[data-case="glyph"] .mglyph')!;
  expect([glyph.dataset.glyph, glyph.getAttribute("role"), glyph.getAttribute("aria-label"), glyph.title]).toEqual(["haiku", "img", "Haiku 5.5: running", "Running"]);
  const dot = host.querySelector<HTMLElement>('[data-case="dot"] span')!;
  expect(dot.className).toContain("animate-pulse");
  expect([dot.style.backgroundColor, dot.title]).toEqual(["var(--color-accent)", "Running"]);
  const settled = host.querySelector<HTMLElement>('[data-case="settled-dot"] span')!;
  expect(settled.className).not.toContain("animate-pulse");
  expect(settled.style.backgroundColor).toBe("var(--color-success)");
});

test("each Claude model draws an object of its own", () => {
  const host = mount(
    <>
      {["opus", "sonnet", "haiku", "fable"].map((model) => <StageGlyph key={model} state="running" model={{ engine: "claude", model }} fallback="mark" />)}
    </>,
  );
  const drawings = [...host.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => glyph.querySelector("svg")!.innerHTML);
  expect(new Set(drawings).size).toBe(4);
  /* Each moves in its own way: the spark turns and breathes, the quill writes,
     the blossom sways, the fox tilts its head. */
  expect([...host.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => [...glyph.querySelectorAll("[class*=mg-]")].map((node) => node.getAttribute("class")).filter((name) => /mg-(turn|breathe|write|sway|tilt)/.test(name ?? "")))).toEqual([
    ["mg-turn", "mg-breathe"], ["mg-fill mg-write"], ["mg-fill mg-sway"], ["mg-fill mg-tilt"],
  ]);
});

test("Astra is a star: a filled disc, a white-hot core and eight rays, long and short in turn", () => {
  const host = mount(<StageGlyph state="running" model={{ engine: "codex", model: "gpt-6-astra" }} fallback="mark" />);
  const corona = host.querySelector(".mg-corona")!.getAttribute("d")!;
  /* A star of eight points is sixteen vertices, the points at even places. */
  const vertices = corona.slice(1, -1).split("L").map((pair) => pair.split(" ").map(Number));
  expect(vertices).toHaveLength(16);
  const reach = vertices.filter((_, index) => index % 2 === 0).map(([x, y]) => Math.round(Math.hypot(x - 8, y - 8) * 10) / 10);
  /* Twelve equal teeth read as a cog at 1×: the rays alternate, long then short. */
  expect(reach).toEqual([8.2, 6.9, 8.2, 6.9, 8.2, 6.9, 8.2, 6.9]);
  expect(host.querySelectorAll("circle.mg-fill")).toHaveLength(1);
  const core = host.querySelector("circle.mg-core")!;
  expect(core.getAttribute("fill")).toBe(`url(#${host.querySelector("radialGradient")!.id})`);
});

test("a settled stage whose conversation works again moves while keeping its badge", () => {
  const host = mount(<StageGlyph state="passed" model={{ engine: "claude", model: "opus" }} live motion="ordinary" fallback="mark" />);
  const glyph = host.querySelector<HTMLElement>(".mglyph")!;
  expect(glyph.dataset.live).toBe("1");
  expect(glyph.dataset.glyphState).toBe("passed");
  expect(glyph.querySelector(".mg-badge")).not.toBeNull();
});

/* docs/design/model-icon-motion-brief.md: the glyph moves only at the motion
   its host computed, and a host that computed none leaves it still. */
test("a glyph moves at its tier only while its agent works, holds still otherwise, and drains while it waits for its agent", () => {
  const sol = { engine: "codex", model: "gpt-6.1-sol" };
  const host = mount(
    <>
      <StageGlyph state="running" model={sol} motion="ordinary" fallback="mark" />
      <StageGlyph state="running" model={sol} motion="fast" fallback="mark" />
      <StageGlyph state="reviewing" model={{ engine: "codex", model: "gpt-6-astra" }} motion="ultra" fallback="mark" />
      <StageGlyph state="running" model={sol} motion="still" fallback="mark" />
      <StageGlyph state="committing" model={sol} fallback="mark" />
      <StageGlyph state="running" model={sol} motion="waiting" fallback="mark" />
      <StageGlyph state="pending" model={sol} motion="waiting" fallback="mark" />
    </>,
  );
  expect([...host.querySelectorAll<HTMLElement>(".mglyph")].map((glyph) => [glyph.dataset.glyphState, glyph.dataset.live ?? null, glyph.dataset.tier ?? null])).toEqual([
    ["running", "1", "ordinary"],
    ["running", "1", "fast"],
    ["running", "1", "ultra"],
    ["running", null, null],
    ["running", null, null],
    ["waiting", null, null],
    ["waiting", null, null],
  ]);
});

test("a model with no glyph keeps exactly the mark or dot its host drew", () => {
  const host = mount(
    <>
      <StageGlyph state="running" model={{ engine: "codex", model: "gpt-5.5" }} fallback="mark" />
      <StageGlyph state="failed" model={{ engine: "copilot", model: "auto" }} fallback="mark" />
      <StageGlyph state="running" model={null} fallback="dot" />
    </>,
  );
  expect(host.querySelector(".mglyph")).toBeNull();
  expect([...host.querySelectorAll(".pmark")].map((mark) => [mark.getAttribute("data-mark"), mark.getAttribute("data-live")])).toEqual([["dot", "1"], ["cross", null]]);
  expect(host.querySelectorAll("i.pdot[aria-hidden=true]")).toHaveLength(1);
});

test("the glyph is decoration beside a host label, and says model and state where it is named, in en and uk", () => {
  const quiet = mount(<StageGlyph state="running" model={{ engine: "codex", model: "gpt-6-astra" }} fallback="dot" />);
  expect(quiet.querySelector(".mglyph")!.getAttribute("aria-hidden")).toBe("true");
  expect(quiet.querySelector("[role=img]")).toBeNull();

  const named = <StageGlyph state="running" model={{ engine: "codex", model: "gpt-6-astra" }} fallback="dot" named />;
  expect(mount(named).querySelector("[role=img]")!.getAttribute("aria-label")).toBe("GPT-6-Astra: running");
  setLocale("uk");
  expect(mount(named).querySelector("[role=img]")!.getAttribute("aria-label")).toBe("GPT-6-Astra: працює");
});

test("each Luna, Terra and Astra draws with an id of its own, so two on one page do not share a mask", () => {
  const host = mount(
    <>
      <StageGlyph state="running" model={{ engine: "codex", model: "gpt-6-luna" }} fallback="dot" />
      <StageGlyph state="pending" model={{ engine: "codex", model: "gpt-5.6-luna" }} fallback="dot" />
      <StageGlyph state="running" model={{ engine: "codex", model: "gpt-5.6-terra" }} fallback="dot" />
      <StageGlyph state="running" model={{ engine: "codex", model: "gpt-6-astra" }} fallback="dot" />
    </>,
  );
  const ids = [...host.querySelectorAll("mask, clipPath, radialGradient")].map((element) => element.id);
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(4);
  expect(host.querySelectorAll("[mask]")[1]!.getAttribute("mask")).toBe(`url(#${ids[1]})`);
});

test("beside a drawn glyph the identity draws no second engine mark; a model without a glyph keeps it", () => {
  const identity = (engine: string, model: string) => ({ engine, model, modelLabel: model, effort: "high", source: "launched" as const, modelIsDefault: false, next: null });
  const host = mount(
    <>
      <span data-case="glyph"><StageIdentity identity={identity("claude", "opus")} density="node" glyph /></span>
      <span data-case="no-glyph"><StageIdentity identity={identity("codex", "gpt-5.5")} density="node" glyph /></span>
      <span data-case="alone"><StageIdentity identity={identity("claude", "opus")} density="node" /></span>
    </>,
  );
  const mark = (name: string) => host.querySelector(`[data-case="${name}"] [data-engine-mark]`)?.getAttribute("data-engine-mark") ?? null;
  expect([mark("glyph"), mark("no-glyph"), mark("alone")]).toEqual([null, "codex", "claude"]);
  /* The model's name and the effort stay as words and ladder. */
  expect(host.querySelector('[data-case="glyph"] .imodel')?.textContent).toBe("opus");
  expect(host.querySelector('[data-case="glyph"] [data-effort-pills]')).not.toBeNull();
});

/* Where a stage ran, in both languages: the mark on every density, the words where a row has room. */
test.each([["en", "Claude Code cloud", "Local after Claude Code cloud failure: model training is on", "cloud", "local · cloud failed"],
  ["uk", "Хмара Claude Code", "Локально після збою (Хмара Claude Code): model training is on", "хмара", "локально · збій хмари"]] as const)("the identity says where a stage ran (%s)", (locale, cloud, moved, shortCloud, shortLocal) => {
  setLocale(locale);
  const base = { engine: "claude", model: "opus", modelLabel: "Opus", effort: "high", source: "launched" as const, modelIsDefault: true, next: null };
  const draw = (place: { provider: "claude" | "codex"; movedLocal: boolean; reason: string | null } | undefined, density: "header" | "node" | "line" | "chip", words = true) => {
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host); roots.push(root);
    flushSync(() => root.render(<StageIdentity identity={{ ...base, ...(place ? { place } : {}) }} density={density} words={words} />));
    return host.querySelector(".pident")!;
  };
  const onCloudPlace = { provider: "claude", movedLocal: false, reason: null } as const, localPlace = { provider: "claude", movedLocal: true, reason: "model training is on" } as const;
  const shapeOf = (element: Element, place: string) => element.querySelector(`[data-stage-place='${place}'] svg`)!.innerHTML;
  const running = draw(onCloudPlace, "header");
  expect(running.querySelector("[data-stage-place='cloud']")?.textContent).toBe(cloud);
  expect(running.getAttribute("title")).toContain(cloud);
  const fellBack = draw(localPlace, "header");
  expect(fellBack.querySelector("[data-stage-place='moved-local']")?.textContent).toBe(moved);
  expect(fellBack.getAttribute("title")).toContain(moved);
  /* Every density but the roomy one draws the short word, and the two places differ in mark and word. */
  for (const density of ["node", "line"] as const) {
    const onCloud = draw(onCloudPlace, density), onLocal = draw(localPlace, density);
    expect(onCloud.querySelector("[data-stage-place='cloud']")?.textContent).toBe(shortCloud);
    expect(onLocal.querySelector("[data-stage-place='moved-local']")?.textContent).toBe(shortLocal);
    expect(shapeOf(onCloud, "cloud")).not.toBe(shapeOf(onLocal, "moved-local"));
    expect(onCloud.getAttribute("title")).toContain(cloud);
  }
  /* A chip, and a graph zoomed below the legible floor, keep only the differing marks. */
  for (const [density, words] of [["chip", true], ["node", false]] as const) {
    const onCloud = draw(onCloudPlace, density, words), onLocal = draw(localPlace, density, words);
    expect(onCloud.querySelector("[data-stage-place]")?.textContent).toBe("");
    expect(shapeOf(onCloud, "cloud")).not.toBe(shapeOf(onLocal, "moved-local"));
  }
  expect(draw(undefined, "header").querySelector("[data-stage-place]")).toBeNull();
});

test("Neon draws the periodic-table Ne tile across all five states", () => {
  const neon = { engine: "antigravity", model: "gemini-4-neon" };
  const host = mount(
    <>
      <StageGlyph state="running" model={neon} motion="ordinary" fallback="mark" />
      <StageGlyph state="pending" model={neon} motion="waiting" fallback="mark" />
      <StageGlyph state="passed" model={neon} fallback="mark" />
      <StageGlyph state="failed" model={neon} fallback="mark" />
      <StageGlyph state="needs_decision" model={neon} fallback="mark" />
      <StageGlyph state="running" model={neon} motion="still" fallback="mark" />
    </>,
  );
  const glyphs = [...host.querySelectorAll<HTMLElement>(".mglyph")];
  expect(glyphs.map((glyph) => [glyph.dataset.glyph, glyph.dataset.glyphEngine, glyph.dataset.glyphState, glyph.dataset.live ?? null, glyph.dataset.tier ?? null, Boolean(glyph.querySelector(".mg-badge"))])).toEqual([
    ["neon", "antigravity", "running", "1", "ordinary", false],
    ["neon", "antigravity", "waiting", null, null, false],
    ["neon", "antigravity", "passed", null, null, true],
    ["neon", "antigravity", "failed", null, null, true],
    ["neon", "antigravity", "needs", null, null, true],
    ["neon", "antigravity", "running", null, null, false],
  ]);
  expect(glyphs[0]!.querySelector("rect.mg-tile")).not.toBeNull();
  expect(glyphs[0]!.querySelector("rect.mg-neon-gas")).not.toBeNull();
  expect(glyphs[0]!.querySelectorAll(".mg-neon-num")).toHaveLength(2);
  expect(glyphs[0]!.querySelector("path.mg-neon-sym")).not.toBeNull();
  expect(host.querySelectorAll(".pmark")).toHaveLength(0);
});

/* The Antigravity catalogue, drawn: every model has its own glyph in all five
   states, and only an uncatalogued id keeps the host's mark. */
const AGY_GLYPHS: ReadonlyArray<readonly [model: string, kind: string]> = [
  ["gemini-4-neon", "neon"], ["gemini-4-argon", "argon"], ["gemini-4-hydrogen", "hydrogen"], ["gemini-3.8-flash", "flash"],
  ["claude-opus-5-5", "opus"], ["claude-sonnet-5-5", "sonnet"], ["gpt-oss-120b-medium", "oss"],
  ["gemini-pro-orchestrator-neon", "orch-neon"], ["gemini-pro-orchestrator-g1-pro", "orch-argon"],
];

test("every Antigravity model draws its own glyph in the five states, and an unknown id keeps the mark", () => {
  const states = [
    ["running", "ordinary", "running", true, false], ["pending", "waiting", "waiting", false, false], ["passed", "still", "passed", false, true],
    ["failed", "still", "failed", false, true], ["needs_decision", "still", "needs", false, true],
  ] as const;
  const host = mount(
    <>
      {AGY_GLYPHS.map(([model]) => states.map(([state, motion]) => (
        <StageGlyph key={`${model}-${state}`} state={state} model={{ engine: "antigravity", model }} motion={motion} fallback="mark" />
      )))}
      <StageGlyph state="running" model={{ engine: "antigravity", model: "gemini-9-krypton" }} motion="ordinary" fallback="mark" />
    </>,
  );
  const glyphs = [...host.querySelectorAll<HTMLElement>(".mglyph")];
  expect(glyphs).toHaveLength(AGY_GLYPHS.length * states.length);
  AGY_GLYPHS.forEach(([, kind], row) => states.forEach(([, , reading, live, badge], column) => {
    const glyph = glyphs[row * states.length + column]!;
    expect([glyph.dataset.glyph, glyph.dataset.glyphEngine, glyph.dataset.glyphState, glyph.dataset.live === "1", Boolean(glyph.querySelector(".mg-badge"))]).toEqual([kind, "antigravity", reading, live, badge]);
    expect(glyph.querySelector("svg")!.children.length).toBeGreaterThan(0);
  }));
  expect(host.querySelectorAll(".pmark")).toHaveLength(1);
  /* The seven Antigravity-only drawings differ from each other and from the Claude glyphs they sit beside. */
  const drawn = new Map<string, string>();
  for (const glyph of glyphs) drawn.set(glyph.dataset.glyph!, glyph.querySelector("svg")!.innerHTML.replace(/id="[^"]*"|url\(#[^)]*\)/g, ""));
  expect(new Set(drawn.values()).size).toBe(AGY_GLYPHS.length);
});

test("the element cells keep their own frame and symbol, and an orchestrator adds a cue to its base element's cell", () => {
  const draw = (model: string) => mount(<StageGlyph state="running" model={{ engine: "antigravity", model }} motion="still" fallback="mark" />).querySelector(".mglyph")!;
  const symbol = (glyph: Element) => glyph.querySelector("path.mg-neon-sym")!.getAttribute("d");
  for (const model of ["gemini-4-neon", "gemini-4-argon", "gemini-4-hydrogen"]) {
    const glyph = draw(model);
    expect(glyph.classList.contains("g-cell")).toBe(true);
    expect(glyph.querySelector("rect.mg-tile")).not.toBeNull();
    expect(glyph.querySelector("rect.mg-neon-gas")).not.toBeNull();
    expect(glyph.querySelector(".mg-cue")).toBeNull();
  }
  expect(new Set(["gemini-4-neon", "gemini-4-argon", "gemini-4-hydrogen"].map((model) => symbol(draw(model)))).size).toBe(3);
  expect(symbol(draw("gemini-pro-orchestrator-neon"))).toBe(symbol(draw("gemini-4-neon")));
  expect(symbol(draw("gemini-pro-orchestrator-g1-pro"))).toBe(symbol(draw("gemini-4-argon")));
  for (const model of ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-g1-pro"]) {
    expect(draw(model).querySelectorAll(".mg-cue circle")).toHaveLength(3);
  }
  expect(draw("gemini-3.8-flash").classList.contains("g-cell")).toBe(false);
  expect(draw("gpt-oss-120b-medium").querySelector("path.mg-ring")).not.toBeNull();
});

test("every Antigravity glyph's accessible name is the catalogue label", () => {
  for (const [model, label] of [["gemini-4-hydrogen", "Gemini 4 Hydrogen"], ["gemini-3.8-flash", "Gemini 3.8 Flash"], ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"], ["gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon)"], ["claude-sonnet-5-5", "Claude Sonnet 5.5"]] as const) {
    const named = <StageGlyph state="running" model={{ engine: "antigravity", model }} motion="ordinary" fallback="dot" named />;
    expect(mount(named).querySelector("[role=img]")!.getAttribute("aria-label")).toBe(`${label}: running`);
  }
});

test("Neon glyph carries the catalogue label in en and uk, and StageIdentity omits the engine mark only when the glyph draws", () => {
  const named = <StageGlyph state="running" model={{ engine: "antigravity", model: "gemini-4-neon" }} motion="ordinary" fallback="dot" named />;
  expect(mount(named).querySelector("[role=img]")!.getAttribute("aria-label")).toBe("Gemini 4 Neon: running");
  setLocale("uk");
  expect(mount(named).querySelector("[role=img]")!.getAttribute("aria-label")).toBe("Gemini 4 Neon: працює");
  setLocale("en");

  const identity = (model: string) => ({ engine: "antigravity", model, modelLabel: model, effort: "high", source: "launched" as const, modelIsDefault: false, next: null });
  const host = mount(
    <>
      <span data-case="neon-glyph"><StageIdentity identity={identity("gemini-4-neon")} density="node" glyph /></span>
      <span data-case="argon-fallback"><StageIdentity identity={identity("gemini-9-krypton")} density="node" glyph /></span>
      <span data-case="alone"><StageIdentity identity={identity("gemini-4-neon")} density="node" /></span>
    </>,
  );
  const mark = (name: string) => host.querySelector(`[data-case="${name}"] [data-engine-mark]`)?.getAttribute("data-engine-mark") ?? null;
  expect([mark("neon-glyph"), mark("argon-fallback"), mark("alone")]).toEqual([null, "antigravity", "antigravity"]);
});

test("every periodic-table cell places its settled status badge top-right while other model glyphs keep theirs bottom-right", () => {
  const style = document.createElement("style");
  style.textContent = fs.readFileSync(path.join(import.meta.dir, "modelGlyph.css"), "utf8");
  document.head.append(style);
  try {
    const neon = { engine: "antigravity", model: "gemini-4-neon" };
    const host = mount(
      <>
        <span data-case="argon-passed"><StageGlyph state="passed" model={{ engine: "antigravity", model: "gemini-4-argon" }} fallback="mark" /></span>
        <span data-case="orch-failed"><StageGlyph state="failed" model={{ engine: "antigravity", model: "gemini-pro-orchestrator-neon" }} fallback="mark" /></span>
        <span data-case="flash-passed"><StageGlyph state="passed" model={{ engine: "antigravity", model: "gemini-3.8-flash" }} fallback="mark" /></span>
        <span data-case="neon-passed"><StageGlyph state="passed" model={neon} fallback="mark" /></span>
        <span data-case="neon-failed"><StageGlyph state="failed" model={neon} fallback="mark" /></span>
        <span data-case="neon-needs"><StageGlyph state="needs_decision" model={neon} fallback="mark" /></span>
        <span data-case="sol-passed"><StageGlyph state="passed" model={{ engine: "codex", model: "gpt-6-sol" }} fallback="mark" /></span>
        <span data-case="terra-failed"><StageGlyph state="failed" model={{ engine: "codex", model: "gpt-5.6-terra" }} fallback="mark" /></span>
        <span data-case="haiku-needs"><StageGlyph state="needs_decision" model={{ engine: "claude", model: "haiku" }} fallback="mark" /></span>
      </>,
    );

    for (const key of ["neon-passed", "neon-failed", "neon-needs", "argon-passed", "orch-failed"]) {
      const badge = host.querySelector<HTMLElement>(`[data-case="${key}"] .mglyph.g-cell .mg-badge`);
      expect(badge, `${key} renders .mg-badge inside .mglyph.g-cell`).not.toBeNull();
      const computed = window.getComputedStyle(badge!);
      expect([computed.top, computed.right, computed.bottom], `${key} top-right badge`).toEqual(["-4px", "-4px", "auto"]);
    }

    for (const key of ["sol-passed", "terra-failed", "haiku-needs", "flash-passed"]) {
      const badge = host.querySelector<HTMLElement>(`[data-case="${key}"] .mglyph .mg-badge`);
      expect(badge, `${key} renders .mg-badge`).not.toBeNull();
      const computed = window.getComputedStyle(badge!);
      expect([computed.right, computed.bottom], `${key} bottom-right badge`).toEqual(["-4px", "-4px"]);
      expect(computed.top, `${key} does not lift badge to top-right`).not.toBe("-4px");
    }
  } finally {
    style.remove();
  }
});

test("a model's mark outside a stage is its glyph at rest with no state and no badge, and an unknown model keeps its engine's mark", () => {
  const host = mount(
    <>
      <ModelMark engine="claude" model="opus" />
      <ModelMark engine="codex" model="gpt-6.3-astra" size={16} />
      <ModelMark engine="antigravity" model="gemini-4-neon" />
      <ModelMark engine="copilot" model="auto" />
    </>,
  );
  const glyphs = [...host.querySelectorAll(".mglyph")];
  expect(glyphs.map((glyph) => glyph.getAttribute("data-glyph-engine"))).toEqual(["claude", "codex", "antigravity"]);
  for (const glyph of glyphs) {
    expect(glyph.getAttribute("data-glyph")).toBeTruthy();
    expect(glyph.getAttribute("aria-hidden")).toBe("true");
    expect(glyph.getAttribute("data-state")).toBeNull();
    expect(glyph.querySelector(".mg-badge")).toBeNull();
  }
  expect((glyphs[1] as HTMLElement).style.getPropertyValue("--glyph-size")).toBe("16px");
  expect(host.querySelectorAll("[data-engine-mark]")).toHaveLength(1);
  expect(host.querySelector("[data-engine-mark]")?.getAttribute("data-engine-mark")).toBe("copilot");
});
