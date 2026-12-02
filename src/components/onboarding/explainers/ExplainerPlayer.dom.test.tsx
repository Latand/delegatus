import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

/*
 * The player of the setup guide's two shows (docs/design/onboarding-explainers
 * §9): paging by button, segment, key and swipe; the one start by itself, what
 * stops it and what holds it; reduced motion; the Legatus disclosure; what a
 * slide's movement carries over from the slide before. The animation clock is
 * a stub whose movements end at once, or stand still while `frozen`, and the
 * 3 s hold after each slide is run by hand.
 */

const dom = new Window({ url: "http://localhost/" });
const HOLD_MS = 3000;
let reduce = false;
const motionChanged = new Set<() => void>();
let stageWidth = 646;
let visibility = "visible";
const holds = new Map<number, () => void>();
const views: { callback: (entries: { intersectionRatio: number }[]) => void; drawn?: boolean }[] = [];
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
let handle = 1_000_000;

class StubResizeObserver { observe() {} disconnect() {} }
class StubIntersectionObserver {
  entry: (typeof views)[number];
  constructor(callback: (entries: { intersectionRatio: number }[]) => void) { this.entry = { callback }; }
  observe(target: Element) { this.entry.drawn = target.querySelector("[data-xp-stage]") !== null; views.push(this.entry); }
  disconnect() { const at = views.indexOf(this.entry); if (at >= 0) views.splice(at, 1); }
}
/** Every movement started, with its keyframes, so a test can read what is drawn at a moment of the slide. */
type Movement = { node: Element; frames: Record<string, unknown>[]; delay: number; duration: number; fill: string; state: "running" | "finished" | "idle" };
let movements: Movement[] = [];
let frozen = false;
const element = dom.Element.prototype as unknown as Record<string, unknown>;
element.animate = function (this: Element, frames: Movement["frames"], options: { delay?: number; duration: number; fill?: string }) {
  const movement: Movement = { node: this, frames, delay: options.delay ?? 0, duration: options.duration, fill: options.fill ?? "none", state: "running" };
  movements.push(movement);
  let end = () => {};
  const finished = new Promise<void>((resolve) => { end = resolve; });
  const stop = (state: Movement["state"]) => { if (movement.state === "running" || state === "idle") movement.state = state; end(); };
  if (!frozen) queueMicrotask(() => stop("finished"));
  return Object.assign(movement, { finished, cancel: () => stop("idle"), finish: () => stop("finished") });
};
element.getAnimations = function (this: Element) { return movements.filter((movement) => movement.state !== "idle" && this.contains(movement.node)); };
/** As the document counts them: the movement of a dot that left the page is drawn nowhere. */
const runningNow = () => movements.filter((movement) => movement.state === "running" && movement.node.isConnected).length;
element.getTotalLength = () => 100;
element.getBoundingClientRect = () => ({ width: stageWidth, height: 300, top: 0, left: 0, right: stageWidth, bottom: 300, x: 0, y: 0 });
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({
  get matches() { return query.includes("reduced-motion") && reduce; },
  addEventListener: (_: string, changed: () => void) => { motionChanged.add(changed); },
  removeEventListener: (_: string, changed: () => void) => { motionChanged.delete(changed); },
});

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, Event: dom.Event,
  ResizeObserver: StubResizeObserver, IntersectionObserver: StubIntersectionObserver,
  CSSTransition: class {}, CSSAnimation: class {}, CSS: { escape: (value: string) => value },
  setTimeout: (callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== HOLD_MS) return realSetTimeout(callback, ms, ...rest);
    holds.set(++handle, callback);
    return handle;
  },
  clearTimeout: (id: Parameters<typeof realClearTimeout>[0]) => { if (!holds.delete(id as unknown as number)) realClearTimeout(id); },
});

const { ExplainerPlayer, HOLD_MS: hold } = await import("./ExplainerPlayer");
const { LegatusExplainer } = await import("./LegatusExplainer");
const { ORCHESTRATOR_MOVEMENT } = await import("./orchestratorShow");
const { resetLocaleForTests, setLocale, translate } = await import("@/lib/i18n");
const LAST = ORCHESTRATOR_MOVEMENT.length;

let mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement } | null = null;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => { root.render(node); });
  await settle();
  return host;
}
beforeEach(() => { reduce = false; stageWidth = 646; visibility = "visible"; movements = []; frozen = false; });
async function unmount() {
  const previous = mounted;
  mounted = null;
  if (previous) { await act(async () => { previous.root.unmount(); }); previous.host.remove(); }
}
afterEach(async () => {
  await unmount();
  expect(holds.size).toBe(0);
  expect(views).toEqual([]);
  resetLocaleForTests();
});
afterAll(() => { Object.assign(globalThis, { setTimeout: realSetTimeout, clearTimeout: realClearTimeout }); void dom.happyDOM.close(); });

const player = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-xp-player]")!;
const at = (host: HTMLElement) => Number(player(host).dataset.xpSlide);
const playing = (host: HTMLElement) => player(host).hasAttribute("data-xp-playing");
const caption = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-xp-caption]")!;
const button = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-xp-${name}]`)!;
const press = async (target: HTMLElement) => { await act(async () => { target.click(); }); await settle(); };
const fire = async (target: Element, type: string, init: Record<string, unknown> = {}) => {
  const event = new dom.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, init);
  await act(async () => { target.dispatchEvent(event as unknown as Event); });
  await settle();
  return event;
};
const key = (host: HTMLElement, name: string, init: Record<string, unknown> = {}) => fire(button(host, "next"), "keydown", { key: name, ...init });
const scrollIntoView = async () => { await act(async () => { for (const view of [...views]) view.callback([{ intersectionRatio: 0.7 }]); }); await settle(); };
const setReduced = async (on: boolean) => { reduce = on; await act(async () => { for (const changed of [...motionChanged]) changed(); }); await settle(); };
/** The 3 s after a slide pass; false when the show is holding or has ended. */
const passHold = async () => {
  const due = [...holds.entries()];
  if (!due.length) return false;
  for (const [id, callback] of due) { holds.delete(id); await act(async () => { callback(); }); }
  await settle();
  return true;
};

test("Back, Next, the segments and the keys page the show, and its ends stay put", async () => {
  expect(hold).toBe(HOLD_MS);
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="off" />);
  expect(at(host)).toBe(1);
  expect(button(host, "back").getAttribute("aria-disabled")).toBe("true");
  await press(button(host, "back"));
  expect(at(host)).toBe(1);
  await press(button(host, "next"));
  expect(at(host)).toBe(2);
  expect(caption(host).getAttribute("aria-live")).toBe("polite");
  expect(caption(host).textContent).toContain(translate("en", "onboarding.show.orchestrator.2.sr"));
  await press(host.querySelector<HTMLElement>('[data-xp-segment="5"]')!);
  expect(at(host)).toBe(5);
  expect(host.querySelector('[data-xp-segment="5"]')?.getAttribute("aria-current")).toBe("step");
  await key(host, "ArrowLeft");
  expect(at(host)).toBe(4);
  await key(host, "End");
  expect(at(host)).toBe(LAST);
  /* An arrow on the last slide stays there; only Play again starts over. */
  await key(host, "ArrowRight");
  expect(at(host)).toBe(LAST);
  expect(button(host, "next").getAttribute("aria-label")).toBe("Play again");
  await key(host, "Home");
  expect(at(host)).toBe(1);
  /* Alt+← is the browser's own Back. */
  const alt = await key(host, "ArrowRight", { altKey: true });
  expect([at(host), alt.defaultPrevented]).toEqual([1, false]);
  expect(host.querySelector("[role=group]")?.getAttribute("aria-label")).toBe(`1 of ${LAST}`);
});

test("a horizontal swipe pages on touch; a vertical one and a mouse drag do not", async () => {
  stageWidth = 334;
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="off" />);
  expect(player(host).dataset.xpLayout).toBe("narrow");
  expect(host.querySelectorAll("button[data-xp-segment]").length).toBe(0);
  const surface = button(host, "swipe");
  const drag = async (dx: number, dy: number, pointerType = "touch") => {
    for (const [type, f] of [["pointerdown", 0], ["pointermove", 0.5], ["pointerup", 1]] as const) await fire(surface, type, { pointerType, clientX: 200 + dx * f, clientY: 200 + dy * f });
  };
  await drag(-80, 6);
  expect(at(host)).toBe(2);
  await drag(80, 6);
  expect(at(host)).toBe(1);
  await drag(-50, 200);
  expect(at(host)).toBe(1);
  await drag(-80, 0, "mouse");
  expect(at(host)).toBe(1);
});

test("the orchestrator's show plays once by itself from the moment it is in view, to its last slide", async () => {
  let spent = 0;
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" onAutoplayed={() => { spent += 1; }} />);
  expect([playing(host), spent]).toEqual([false, 0]);
  await scrollIntoView();
  expect([playing(host), spent, at(host)]).toEqual([true, 1, 1]);
  expect(caption(host).getAttribute("aria-live")).toBe("off");
  expect(button(host, "toggle").getAttribute("aria-label")).toBe("Pause");
  const seen = [at(host)];
  while (await passHold()) seen.push(at(host));
  expect(seen).toEqual(Array.from({ length: LAST }, (_, i) => i + 1));
  expect(playing(host)).toBe(false);
  await scrollIntoView();
  expect([at(host), spent]).toEqual([LAST, 1]);
  expect(host.querySelector("[data-xp-toggle]")).toBeNull();
  /* Play again starts over, and plays though the pointer that pressed it is still there. */
  await fire(player(host), "pointerover", { pointerType: "mouse" });
  await press(button(host, "next"));
  expect([at(host), playing(host), spent]).toEqual([1, true, 1]);
  expect(await passHold()).toBe(true);
  expect(at(host)).toBe(2);
});

test("a page turned by hand ends the show's playing for good, before and after it started", async () => {
  let spent = 0;
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" onAutoplayed={() => { spent += 1; }} />);
  await press(button(host, "next"));
  await scrollIntoView();
  expect([at(host), playing(host), spent]).toEqual([2, false, 1]);
  await press(button(host, "toggle"));
  expect(playing(host)).toBe(true);
  await key(host, "ArrowRight");
  expect([at(host), playing(host)]).toEqual([3, false]);
  expect(await passHold()).toBe(false);
});

test("Pause stops it on its slide and Play goes on from there", async () => {
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" />);
  await scrollIntoView();
  await passHold();
  await press(button(host, "toggle"));
  expect([at(host), playing(host), await passHold()]).toEqual([2, false, false]);
  expect(button(host, "toggle").getAttribute("aria-label")).toBe("Play");
  await press(button(host, "toggle"));
  expect([playing(host), await passHold(), at(host)]).toEqual([true, true, 3]);
});

test("it waits while a mouse is over it, focus is in it or the page is hidden", async () => {
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" />);
  visibility = "hidden";
  await scrollIntoView();
  expect(playing(host)).toBe(false);
  visibility = "visible";
  await fire(document.documentElement.ownerDocument as unknown as Element, "visibilitychange");
  expect(playing(host)).toBe(true);
  for (const [enter, leave] of [
    [() => fire(player(host), "pointerover", { pointerType: "mouse" }), () => fire(player(host), "pointerout", { pointerType: "mouse" })],
    [() => fire(button(host, "next"), "focusin"), () => fire(button(host, "next"), "focusout")],
    [async () => { visibility = "hidden"; await fire(document as unknown as Element, "visibilitychange"); }, async () => { visibility = "visible"; await fire(document as unknown as Element, "visibilitychange"); }],
  ] as const) {
    const slide = at(host);
    await enter();
    expect([playing(host), await passHold(), at(host)]).toEqual([true, false, slide]);
    await leave();
    expect([await passHold(), at(host)]).toEqual([true, slide + 1]);
  }
  /* A finger leaves no hover behind. */
  await fire(player(host), "pointerover", { pointerType: "touch" });
  expect(await passHold()).toBe(true);
});

test("when the show ends on its own, focus that stood on Pause goes to Play again", async () => {
  const host = await render(<ExplainerPlayer show="legatus" autoplay="off" />);
  await act(async () => { button(host, "toggle").focus(); });
  await press(button(host, "toggle"));
  while (await passHold()) { /* to the last slide */ }
  expect(at(host)).toBe(5);
  expect(document.activeElement?.hasAttribute("data-xp-next")).toBe(true);
});

test("until it starts, and on the way back, it stands on slide 1 whole; a start, Play and a page still move", async () => {
  frozen = true;
  let host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" />);
  expect([at(host), playing(host), player(host).hasAttribute("data-xp-settled"), runningNow()]).toEqual([1, false, true, 0]);
  /* 60 % is taken of the drawn stage, never of the space kept for it. */
  expect(views.map((view) => view.drawn)).toEqual([true]);
  await scrollIntoView();
  expect([playing(host), player(host).hasAttribute("data-xp-settled")]).toEqual([true, false]);
  expect(runningNow()).toBeGreaterThan(0);
  /* The step is left and opened again: the show has had its start. */
  await unmount();
  movements = [];
  host = await render(<ExplainerPlayer show="orchestrator" autoplay="off" />);
  expect([at(host), playing(host), player(host).hasAttribute("data-xp-settled"), runningNow()]).toEqual([1, false, true, 0]);
  /* A key that stays on slide 1 moves nothing either; Play plays slide 1 from its beginning. */
  await key(host, "Home");
  expect(runningNow()).toBe(0);
  await press(button(host, "toggle"));
  expect([at(host), playing(host), runningNow() > 0]).toEqual([1, true, true]);
  await press(button(host, "next"));
  expect([at(host), playing(host), runningNow() > 0]).toEqual([2, false, true]);
});

for (const [show, last] of [["orchestrator", LAST], ["legatus", 5]] as const) for (const name of ["End", "ArrowRight"]) {
  test(`${name} from the focused Play reaches the last slide of the ${show} show with focus in the player`, async () => {
    const host = await render(<ExplainerPlayer show={show} autoplay="off" />);
    await act(async () => { button(host, "toggle").focus(); });
    const onFocused = (pressed: string) => fire(document.activeElement!, "keydown", { key: pressed });
    for (let i = 0; i < last && at(host) < last; i++) await onFocused(name);
    expect(at(host)).toBe(last);
    expect(document.activeElement?.hasAttribute("data-xp-next")).toBe(true);
    await onFocused("Home");
    expect(at(host)).toBe(1);
  });
}

test("reduced motion switched on inside a movement ends the show on that slide, whole, and switching it off starts nothing", async () => {
  frozen = true;
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" />);
  await scrollIntoView();
  await act(async () => { button(host, "toggle").focus(); });
  expect(runningNow()).toBeGreaterThan(0);
  await setReduced(true);
  expect([at(host), playing(host), player(host).hasAttribute("data-xp-settled"), runningNow()]).toEqual([1, false, true, 0]);
  expect(movements.every((movement) => movement.state === "idle" || !movement.node.isConnected)).toBe(true);
  expect(host.querySelector("[data-xp-stage]")?.hasAttribute("data-xp-still")).toBe(true);
  expect(document.activeElement?.hasAttribute("data-xp-next")).toBe(true);
  expect([await passHold(), at(host)]).toEqual([false, 1]);
  await setReduced(false);
  expect([at(host), playing(host), runningNow(), await passHold()]).toEqual([1, false, 0, false]);
});

/** An item's own opacity `ms` into the slide, from the movements laid over it (the last one that says anything wins). */
const opacityAt = (node: Element, ms: number) => {
  let drawn = 1;
  for (const { node: target, frames, delay, duration, fill } of movements) {
    if (target !== node || !frames.some((frame) => "opacity" in frame)) continue;
    const progress = (ms - delay) / duration;
    if (progress < 0 && fill !== "backwards" && fill !== "both") continue;
    if (progress > 1 && fill !== "forwards" && fill !== "both") continue;
    const stops = frames.map((frame, i) => [Number(frame.offset ?? i / (frames.length - 1)), Number(frame.opacity)] as const);
    const p = Math.min(1, Math.max(0, progress));
    const next = stops.findIndex(([offset]) => offset >= p);
    const [a, b] = [stops[Math.max(0, next - 1)]!, stops[next]!];
    drawn = b[0] === a[0] ? b[1] : a[1] + (b[1] - a[1]) * (p - a[0]) / (b[0] - a[0]);
  }
  return drawn;
};
for (const width of [646, 334]) {
  /** Opens a slide and returns the items that match and are drawn `ms` into it. */
  const opened = async (show: "orchestrator" | "legatus", slide: number) => {
    stageWidth = width;
    const host = await render(<ExplainerPlayer show={show} autoplay="off" />);
    while (at(host) < slide) { movements = []; await press(button(host, "next")); }
    return (ms: number, match: (item: Element) => unknown) => [...host.querySelectorAll("[data-xp-item]")].filter((item) => match(item) && opacityAt(item, ms) > 0.01);
  };

  test(`what replaces another thing in its place waits for its moment, ${width} px`, async () => {
    const needs = translate("en", "decisions.waiting", { count: 1 });
    const chips = await opened("legatus", 3);
    const chipTexts = (ms: number) => chips(ms, (item) => item.textContent?.startsWith(translate("en", "decisions.tab"))).map((item) => item.textContent);
    for (const ms of [0, 600, 1190]) expect(chipTexts(ms)).toEqual([needs]);
    expect(chipTexts(2400)).toEqual([translate("en", "decisions.tab")]);
    await unmount();

    const faces = await opened("legatus", 5);
    const legatus = (ms: number) => faces(ms, (item) => item.querySelector(":scope > * > * > [data-xp-disc=legatus]")).map((item) => [item.textContent!.includes(translate("en", "legatus.title")), item.querySelector(".xp-off") !== null]);
    for (const ms of [0, 1000, 1890]) expect(legatus(ms)).toEqual([[true, false]]);
    expect(legatus(2100)).toEqual([[true, true]]);
  });

  test(`what stood on the slide before stays drawn until its own movement, ${width} px`, async () => {
    for (const [show, slide, id, until] of [["orchestrator", 6, "log", 650], ["orchestrator", 5, "row-checked", 900], ["legatus", 4, "answer", 1000]] as const) {
      const drawn = await opened(show, slide);
      for (const ms of [0, 60, 120, until / 2, until]) {
        const [item] = drawn(ms, (node) => node.getAttribute("data-xp-item") === id);
        expect([show, slide, ms, item ? opacityAt(item, ms) : 0]).toEqual([show, slide, ms, 1]);
      }
      await unmount();
    }
  });
}

test("under reduced motion nothing plays or animates, and every slide is its final picture", async () => {
  reduce = true;
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="view" />);
  await scrollIntoView();
  expect(host.querySelector("[data-xp-toggle]")).toBeNull();
  for (let slide = 1; slide <= LAST; slide++) {
    expect([at(host), playing(host), player(host).hasAttribute("data-xp-settled")]).toEqual([slide, false, true]);
    expect(host.querySelector("[data-xp-stage]")?.hasAttribute("data-xp-still")).toBe(true);
    if (slide < LAST) await press(button(host, "next"));
  }
  expect(movements).toEqual([]);
  await press(button(host, "next"));
  expect([at(host), playing(host)]).toEqual([1, false]);
});

test("the stage draws the product's characters, Legatus among them, and the one shared file of the shown language", async () => {
  reduce = true;
  setLocale("uk");
  const host = await render(<ExplainerPlayer show="orchestrator" autoplay="off" />);
  await key(host, "End");
  expect([...host.querySelectorAll<HTMLElement>("[data-role-avatar]")].map((face) => face.dataset.roleAvatar).sort()).toEqual(["builder", "legatus", "orchestrator", "reviewer"]);
  expect(player(host).getAttribute("aria-label")).toBe("Як працює оркестратор");
  await press(host.querySelector<HTMLElement>('[data-xp-segment="4"]')!);
  expect(host.querySelector(".xp-tile-lamp")?.getAttribute("style")).toContain("/brand/schemes/uk/02-tasks.svg");
  /* The picture is hidden from a screen reader; its words are the caption's. */
  expect(host.querySelector("[data-xp-stage]")?.getAttribute("aria-hidden")).toBe("true");
});

test("How Legatus works opens under its button, plays as it opens, and closing it keeps the focus there", async () => {
  const host = await render(<LegatusExplainer />);
  const disclosure = button(host, "disclosure");
  expect([disclosure.getAttribute("aria-expanded"), player(host)]).toEqual(["false", null as unknown as HTMLElement]);
  await act(async () => { disclosure.focus(); });
  await press(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(disclosure.getAttribute("aria-controls")!)?.contains(player(host))).toBe(true);
  expect([player(host).dataset.xpPlayer, playing(host)]).toEqual(["legatus", true]);
  await press(disclosure);
  expect([disclosure.getAttribute("aria-expanded"), player(host)]).toEqual(["false", null as unknown as HTMLElement]);
  expect(document.activeElement === disclosure).toBe(true);
});
