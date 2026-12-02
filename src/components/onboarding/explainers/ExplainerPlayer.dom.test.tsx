import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

/*
 * The player of the setup guide's two shows (docs/design/onboarding-explainers
 * §9): paging by button, segment, key and swipe; the one start by itself, what
 * stops it and what holds it; reduced motion; the Legatus disclosure. The
 * animation clock is a stub whose movements end at once, and the 3 s hold
 * after each slide is run by hand.
 */

const dom = new Window({ url: "http://localhost/" });
const HOLD_MS = 3000;
let reduce = false;
let stageWidth = 646;
let visibility = "visible";
const holds = new Map<number, () => void>();
const views: { callback: (entries: { intersectionRatio: number }[]) => void }[] = [];
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
let handle = 1_000_000;

class StubResizeObserver { observe() {} disconnect() {} }
class StubIntersectionObserver {
  entry: (typeof views)[number];
  constructor(callback: (entries: { intersectionRatio: number }[]) => void) { this.entry = { callback }; }
  observe() { views.push(this.entry); }
  disconnect() { const at = views.indexOf(this.entry); if (at >= 0) views.splice(at, 1); }
}
let animated = 0;
const element = dom.Element.prototype as unknown as Record<string, unknown>;
element.animate = () => { animated += 1; return { finished: Promise.resolve(), cancel() {}, finish() {} }; };
element.getAnimations = () => [];
element.getTotalLength = () => 100;
element.getBoundingClientRect = () => ({ width: stageWidth, height: 300, top: 0, left: 0, right: stageWidth, bottom: 300, x: 0, y: 0 });
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({ matches: query.includes("reduced-motion") && reduce, addEventListener() {}, removeEventListener() {} });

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
beforeEach(() => { reduce = false; stageWidth = 646; visibility = "visible"; animated = 0; });
afterEach(async () => {
  const previous = mounted;
  mounted = null;
  if (previous) { await act(async () => { previous.root.unmount(); }); previous.host.remove(); }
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
  button(host, "toggle").focus();
  await press(button(host, "toggle"));
  while (await passHold()) { /* to the last slide */ }
  expect(at(host)).toBe(5);
  expect(document.activeElement?.hasAttribute("data-xp-next")).toBe(true);
});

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
  expect(animated).toBe(0);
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
  disclosure.focus();
  await press(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(disclosure.getAttribute("aria-controls")!)?.contains(player(host))).toBe(true);
  expect([player(host).dataset.xpPlayer, playing(host)]).toEqual(["legatus", true]);
  await press(disclosure);
  expect([disclosure.getAttribute("aria-expanded"), player(host)]).toEqual(["false", null as unknown as HTMLElement]);
  expect(document.activeElement === disclosure).toBe(true);
});
