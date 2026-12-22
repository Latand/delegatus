import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useEffect, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { MOBILE_LAYOUT_QUERY, mobileLayoutViewport } from "@/lib/attention/eligibility";
import { en } from "@/lib/i18n/en";
import { setLocale, translate } from "@/lib/i18n";
import { GalleryOwnerProvider, PictureConversation } from "./Lightbox";

import { FeedItem } from "./FeedItem";
import { buildFeed, type Item, type ToolEvent } from "./parse";
import { karaokeRoots } from "./ttsKaraoke";
import type { FileEntry } from "@/lib/types";

/*
 * Mobile v2 (#1439, lane 4; README §2.6, §4.2, §8 row 4): on the phone the
 * feed spends no column on avatars and message content reads at 15 px. A
 * message reads content first (#2148): a one-line caption, the prose, then its
 * 44 px controls in one row after the text, never over it. The desktop keeps
 * its layout and sets prose at the reading measure.
 *
 * Phone-ness is the viewport query `useIsMobile` consults; the pointer axis is
 * held at fine so the copy control's own sizing does not enter the picture.
 */

const VIEWPORTS = {
  narrowPhone: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
  shortLandscape: { width: 844, height: 390 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;
let viewport: { width: number; height: number } = VIEWPORTS.desktop;

const setViewport = (name: ViewportName) => { viewport = VIEWPORTS[name]; };

const normalize = (query: string) => String(query).replace(/\s+/g, "");
const matchMediaStub = (query: string) => ({
  matches: normalize(query) === normalize(MOBILE_LAYOUT_QUERY) ? mobileLayoutViewport(viewport) : false,
  media: String(query),
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() { return false; },
});

const dom = new Window({ url: "http://localhost/" });
(dom as unknown as { matchMedia: unknown }).matchMedia = matchMediaStub;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  HTMLDetailsElement: dom.HTMLDetailsElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  matchMedia: matchMediaStub,
});

const tr = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate("en", key, params);

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  setViewport("desktop");
  dom.document.body.replaceChildren();
});

function mount(node: ReactElement): Element {
  const el = dom.document.createElement("div");
  dom.document.body.append(el);
  root = createRoot(el as unknown as HTMLElement);
  flushSync(() => root!.render(node));
  return el as unknown as Element;
}

const classOf = (el: Element | null) => el?.getAttribute("class") ?? "";

function prose(): Item {
  return { kind: "prose", ts: "2026-09-02T13:43:00Z", engine: "claude", text: "The projection lives in one module." } as Item;
}

function user(): Item {
  return { kind: "user", ts: "2026-09-02T13:41:00Z", text: "Read the issue and tell me which file owns it." } as Item;
}

function tool(over: Partial<ToolEvent> = {}): ToolEvent {
  return {
    kind: "tool",
    id: "call-1",
    ts: "2026-09-02T13:57:00Z",
    srcCall: 0,
    family: "shell",
    tool: "Bash",
    icon: "shell",
    summary: "bun test src/lib/board",
    chips: [],
    status: "ok",
    statusLabel: "ok",
    outputPreview: "",
    outputTruncated: false,
    open: false,
    ...over,
  };
}

function tmsg(): Item {
  return { kind: "tmsg", ts: "2026-09-02T13:44:00Z", dir: "in", peer: "reviewer", summary: "", text: "APPROVE" } as Item;
}

test("phone: an agent message has no avatar column and its content reads at 15 px", () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={prose()} />);
  const message = host.querySelector('[data-mobile-message="agent"]');
  expect(message).toBeTruthy();
  /* The 26 px engine avatar and its flex column are gone. */
  expect(host.querySelector(".bg-claude")).toBeNull();
  expect(classOf(message)).not.toContain("flex");
  expect(classOf(message)).not.toContain("gap-2.5");
  /* The prose is the full width at the title size (15 px) and 1.45 leading. */
  const body = host.querySelector("[data-mobile-message-header]")!.nextElementSibling;
  expect(classOf(body)).toContain("w-full");
  expect(classOf(body)).toContain("text-title");
  expect(classOf(body)).toContain("leading-[1.45]");
  expect(classOf(body)).not.toContain("flex-1");
  /* The read-aloud anchors survive the layout change (#1022): the answer's
     identity on the message, the rendered body inside it. */
  expect(message!.getAttribute("data-tts-message")).toBe("claude:2026-09-02T13:43:00Z");
  expect(body!.querySelector("[data-tts-body]")).toBeTruthy();
});

test("phone: a message reads caption, text, then its controls; the controls' row follows the text and never covers it (#2148)", () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={prose()} speakText="The projection lives in one module." />);
  const message = host.querySelector('[data-mobile-message="agent"]')!;
  const header = host.querySelector("[data-mobile-message-header]")!;
  const actions = host.querySelector("[data-mobile-message-actions]")!;
  /* Three rows in reading order: the caption, the prose, the controls. */
  expect([...message.children]).toEqual([header, header.nextElementSibling!, actions]);
  const body = header.nextElementSibling!;
  expect(body.querySelector("[data-tts-body]")).toBeTruthy();
  /* The caption is one 20 px line with no control on it. */
  expect(classOf(header)).toContain("h-5");
  expect(classOf(header)).toContain("w-full");
  expect(header.querySelector("button")).toBeNull();
  /* Nothing is pulled over the text: no negative margin or absolute position
     on the message, the caption or the prose. */
  for (const el of [message, header, body]) {
    expect(classOf(el)).not.toMatch(/(^|\s)-m[tby]?-/);
    expect(classOf(el)).not.toContain("absolute");
  }
  expect(classOf(message)).not.toContain("my-3");
  /* The engine mark is the one avatar left: a 16 px glyph beside the name. */
  const glyph = header.querySelector('[data-engine-mark="claude"]');
  expect(glyph).toBeTruthy();
  expect(classOf(glyph)).toContain("h-4");
  expect(header.textContent).toContain("Claude");
  /* The phone's clock is HH:MM (README §5): no seconds anywhere on the line. */
  expect(header.textContent).toContain("13:43");
  expect(header.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  /* The controls' row is 44 px tall, after the text; the copy control is in
     it, and the read-aloud control joins it once the speech backend reports
     itself (it renders nothing without one, as here). */
  expect(classOf(actions)).toContain("h-11");
  const copy = actions.querySelector(`button[aria-label="${en["feed.copyMd"]}"]`)!;
  expect(copy).toBeTruthy();
  expect(host.querySelector("[data-tts-trigger]")).toBeNull();
  /* A control in that row still finds the text it reads: the read-aloud
     anchor wraps the whole message. */
  expect(karaokeRoots(copy)).toEqual([body.querySelector<HTMLElement>("[data-tts-body]")!]);
});

test("phone: the user keeps the bubble at 86% and 15 px, and its copy control sits under it (#2148)", () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={user()} />);
  const bubble = host.querySelector(".bg-user")!;
  expect(classOf(bubble)).toContain("max-w-[86%]");
  expect(classOf(bubble)).toContain("text-title");
  expect(classOf(bubble)).not.toContain("max-w-[75%]");
  /* Nothing floats beside the bubble; the control follows it. */
  expect(bubble.parentElement!.querySelector("button")).toBeNull();
  const actions = host.querySelector("[data-mobile-message-actions]")!;
  expect(actions.previousElementSibling).toBe(bubble.parentElement);
  expect(actions.querySelector(`button[aria-label="${en["feed.copyMd"]}"]`)).toBeTruthy();
});

test("a Codex user turn draws the same bubble whichever of its two records arrives last", () => {
  const wire = "    indented first line\nПривіт, світе 😀 \n";
  const response = JSON.stringify({ type: "response_item", timestamp: "t1", payload: { type: "message", role: "user", content: [{ type: "input_text", text: wire }] } });
  const event = JSON.stringify({ type: "event_msg", timestamp: "t1", payload: { type: "user_message", message: wire } });
  const file = { path: "/tmp/x.jsonl", engine: "codex", fmt: "codex", activity: "recent" } as FileEntry;
  for (const name of ["narrowPhone", "desktop"] as const) {
    setViewport(name);
    const bubbles = [[response, event], [event, response]].map((lines) => {
      const [item] = buildFeed(file, lines, false, "").items.filter((row) => row.kind === "user");
      const host = mount(<FeedItem item={item!} />);
      const bubble = host.querySelector("[data-user-bubble]")!;
      const drawn = { text: bubble.textContent, html: bubble.innerHTML };
      flushSync(() => root!.unmount());
      root = null;
      return drawn;
    });
    /* The bubble wraps pre-wrap, so the first line's indentation is drawn. */
    expect(bubbles[0]!.text!.startsWith("    indented first line")).toBe(true);
    expect(bubbles[0]!.text).toContain("Привіт, світе 😀");
    expect(bubbles[1]).toEqual(bubbles[0]!);
  }
});

test("phone: a lone tool call is one 44 px line with no chrome indent, and says when it runs", () => {
  setViewport("narrowPhone");
  const host = mount(
    <>
      <FeedItem item={tool()} />
      <FeedItem item={tool({ id: "call-2", status: "run", statusLabel: "executing…", summary: "bun test src/lib/accounts" })} />
    </>,
  );
  const lines = host.querySelectorAll("[data-mobile-tool-line]");
  expect(lines).toHaveLength(2);
  for (const line of lines) expect(classOf(line)).toContain("min-h-11");
  for (const details of host.querySelectorAll("details")) expect(classOf(details)).not.toContain("ml-9");
  expect(lines[0]!.getAttribute("data-mobile-tool-line")).toBe("done");
  /* HH:MM, never seconds, on the phone's line. */
  expect(lines[0]!.textContent).toContain("13:57");
  expect(lines[0]!.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  expect(lines[1]!.getAttribute("data-mobile-tool-line")).toBe("running");
  expect(lines[1]!.textContent).toContain(tr("mobile2.feed.running", { summary: "bun test src/lib/accounts" }));
  /* One spinner and one state word: the status chip ("executing…" with its
     own spinner) stays off the phone's running line. */
  expect(lines[1]!.querySelectorAll(".animate-spin")).toHaveLength(1);
  expect(lines[1]!.textContent).not.toContain("executing…");
});

test("phone: the running question tool renders no line, the card under it is that line; the desktop keeps it", () => {
  const asking = () => tool({ id: "call-q", tool: "AskUserQuestion", family: "other", icon: "note", status: "run", statusLabel: "running", summary: "Which format should the export endpoint default to?" });
  setViewport("narrowPhone");
  const phone = mount(<FeedItem item={asking()} />);
  expect(phone.querySelector("details")).toBeNull();
  expect(phone.textContent).toBe("");
  flushSync(() => root!.unmount());
  root = null;
  setViewport("desktop");
  const desktop = mount(<FeedItem item={asking()} />);
  expect(desktop.querySelector("details")).toBeTruthy();
  expect(desktop.textContent).toContain("Which format");
});

test("phone: internal relay cards drop the avatar-column indent too", () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={tmsg()} />);
  expect(classOf(host.firstElementChild)).not.toContain("ml-9");
});

test("desktop: every message keeps its avatar column, indent and margins, and prose is set at the agent's measure, wider than the bubble (#2179)", () => {
  setViewport("desktop");
  const host = mount(
    <>
      <FeedItem item={prose()} />
      <FeedItem item={user()} />
      <FeedItem item={tool()} />
      <FeedItem item={tmsg()} />
    </>,
  );
  expect(host.querySelector("[data-mobile-message]")).toBeNull();
  expect(host.querySelector("[data-mobile-message-header]")).toBeNull();
  expect(host.querySelector("[data-mobile-tool-line]")).toBeNull();
  expect(host.querySelector(".bg-claude")).toBeTruthy();
  expect(classOf(host.querySelector(".group\\/msg"))).toContain("my-3 flex gap-2.5");
  expect(classOf(host.querySelector("[data-tts-message]"))).toBe("min-w-0 flex-1 max-w-[clamp(68ch,85%,100ch)] whitespace-pre-wrap break-words");
  /* The operator's bubble: three quarters of the reader, up to the measure,
     with its copy control beside it as before. */
  expect(classOf(host.querySelector(".bg-user"))).toContain("max-w-[min(75%,68ch)]");
  expect(host.querySelector("[data-mobile-message-actions]")).toBeNull();
  expect(host.querySelector(".bg-user")!.parentElement!.querySelector(`button[aria-label="${en["feed.copyMd"]}"]`)).toBeTruthy();
  expect(classOf(host.querySelector("details"))).toContain("ml-9");
  expect(classOf(host.querySelector(".bg-accent-soft"))).toContain("my-3 ml-9 overflow-hidden");
});

test("short landscape: the height side of the production query selects the phone layout", () => {
  setViewport("shortLandscape");
  const host = mount(<FeedItem item={prose()} />);
  expect(host.querySelector('[data-mobile-message="agent"]')).toBeTruthy();
  expect(host.querySelector(".bg-claude")).toBeNull();
});

/*
 * A first turn that died unauthorized (#1846 recurrence). The engine wrote one
 * record and no answer, so the failed terminal is the only thing the operator
 * has to read — it must read as a failure on the phone and on the desktop
 * alike, in both languages, and it must never carry a credential.
 */
const codexFile = { path: "/tmp/auth-terminal.jsonl", engine: "codex", fmt: "codex", activity: "recent" } as FileEntry;
const EXPIRED = "Your access token could not be refreshed because your "
  + "refresh token has expired. Please log out and sign in again.";

function authTerminalRow(overrides: Record<string, unknown> = {}): Item {
  const line = JSON.stringify({
    type: "event_msg",
    timestamp: "2026-09-20T02:49:12.136Z",
    payload: {
      type: "task_complete",
      last_agent_message: null,
      error: { message: EXPIRED, codex_error_info: "unauthorized" },
      duration_ms: 1352,
      ...overrides,
    },
  });
  const row = buildFeed(codexFile, [line], false, "").items.find((item) => item.kind === "turn-error");
  if (!row) throw new Error("the parser produced no failed-turn row");
  return row;
}

for (const [surface, viewportName] of [["phone", "narrowPhone"], ["desktop", "desktop"]] as const) {
  test(`${surface}: an unauthorized first turn reads as a failure, not as a completion`, () => {
    setViewport(viewportName);
    const host = mount(<FeedItem item={authTerminalRow()} />);
    const row = host.querySelector('[data-turn-error="auth"]')!;
    expect(row).toBeTruthy();
    /* Danger hue, and the title says what happened with no assistant prose
       to lean on. */
    expect(classOf(row)).toContain("border-danger/40");
    expect(classOf(row)).toContain("bg-danger-soft");
    expect(row.querySelector(".text-danger")).toBeTruthy();
    expect(row.textContent).toContain(en["render.turnFailedAuth"]);
    expect(row.textContent).not.toContain(en["render.taskComplete"]);
    /* The Viewer's own explanation and the action the operator can take —
       the provider's sentence is withheld, never echoed. */
    expect(row.textContent).toContain(en["render.turnFailedAuthBody"]);
    expect(row.textContent).toContain(en["render.turnFailedAuthHint"]);
    expect(row.textContent).not.toContain(EXPIRED);
    /* The feed's own clock: HH:MM on the phone, the full time on the desktop. */
    expect(row.textContent).toContain("02:49");
    expect(/\d{2}:\d{2}:\d{2}/.test(row.textContent ?? "")).toBe(surface === "desktop");
    /* The phone spends no column on the avatar indent; the desktop keeps it. */
    expect(classOf(row).includes("ml-9")).toBe(surface === "desktop");
  });
}

test("a turn that really completed keeps its quiet completion note", () => {
  const line = JSON.stringify({ type: "event_msg", timestamp: "2026-09-20T02:50:00.000Z", payload: { type: "task_complete" } });
  const note = buildFeed(codexFile, [line], false, "").items.find((item) => item.kind === "note")!;
  const host = mount(<FeedItem item={note} />);
  expect(host.querySelector("[data-turn-error]")).toBeNull();
  expect(host.textContent).toContain(en["render.taskComplete"]);
});

/*
 * Rendered sentinels, review round 2. Round 1 answered a leak with more
 * patterns and more shapes kept arriving, so the row stopped echoing the
 * provider's text at all. These mount the row and read what is actually
 * painted: for every shape that got through before, and for a shape nobody
 * has classified, nothing of the record's bytes is on screen and the
 * explanation is still there to read.
 *
 * Sentinels are assembled from parts, so no credential-shaped literal is
 * committed.
 */
const SENTINEL = ["sk", "live", "9f4c2ab77d31e05c86f0"].join("_");
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27u"].join(".");
const secretKey = (...parts: string[]) => parts.join("_");

const PAINT_PROBES: Array<{ name: string; sentinel: string; payload: Record<string, unknown> }> = [
  {
    name: "a token in single quotes",
    sentinel: SENTINEL,
    payload: { error: { message: `rejected {'${secretKey("refresh", "token")}': '${SENTINEL}'}`, codex_error_info: "unauthorized" } },
  },
  {
    name: "a JSON body that arrived escaped",
    sentinel: SENTINEL,
    payload: { error: { message: `rejected {\\"${secretKey("access", "token")}\\": \\"${SENTINEL}\\"}`, codex_error_info: "unauthorized" } },
  },
  {
    name: "a credential nested three levels down",
    sentinel: SENTINEL,
    payload: { error: { message: `rejected {"a": {"b": {"${secretKey("refresh", "token")}": "${SENTINEL}"}}}`, codex_error_info: "unauthorized" } },
  },
  {
    name: "an id_token no pattern list knows",
    sentinel: JWT,
    payload: { error: { message: `rejected {"id_token": "${JWT}"}`, codex_error_info: "unauthorized" } },
  },
  {
    name: "a payload behind the error code the row falls back to",
    sentinel: JWT,
    payload: { error: undefined, last_agent_message: null, codex_error_info: `unauthorized {'id_token': '${JWT}'}` },
  },
  {
    name: "an unrecognized failure with a credential in its prose",
    sentinel: SENTINEL,
    payload: { error: { message: `quantum flux ${SENTINEL}`, codex_error_info: "quantum_flux" } },
  },
];

for (const probe of PAINT_PROBES) {
  test(`${probe.name} is never painted onto the row`, () => {
    const host = mount(<FeedItem item={authTerminalRow(probe.payload)} />);
    const row = host.querySelector("[data-turn-error]")!;
    expect(row).toBeTruthy();
    expect(row.textContent).not.toContain(probe.sentinel);
    /* A sanitized row is not a blank row: it still says what happened and
       says the provider's own words are being withheld. */
    expect(row.textContent).toContain(en["render.turnFailedWithheld"]);
    const reason = row.getAttribute("data-turn-error");
    expect(row.textContent).toContain(en[reason === "auth" ? "render.turnFailedAuthBody" : "render.turnFailedBody"]);
  });
}

test("only a recognized code is printed, and it is the Viewer's constant", () => {
  const known = mount(<FeedItem item={authTerminalRow()} />);
  expect(known.querySelector("[data-turn-error-code]")?.textContent).toBe("unauthorized");
  flushSync(() => root!.unmount());
  root = null;
  const unknown = mount(<FeedItem item={authTerminalRow({ error: { message: "sideways", codex_error_info: `quantum_flux_${SENTINEL}` } })} />);
  expect(unknown.querySelector("[data-turn-error-code]")).toBeNull();
  expect(unknown.textContent).not.toContain(SENTINEL);
});

test("the expired-sign-in guidance reads in both languages", () => {
  const host = mount(<FeedItem item={authTerminalRow()} />);
  const row = host.querySelector('[data-turn-error="auth"]')!;
  expect(row.textContent).toContain(en["render.turnFailedAuthBody"]);
  expect(row.textContent).toContain(en["render.turnFailedAuthHint"]);
  flushSync(() => root!.unmount());
  root = null;
  setLocale("uk");
  try {
    const ukRow = mount(<FeedItem item={authTerminalRow()} />).querySelector('[data-turn-error="auth"]')!;
    expect(ukRow.textContent).toContain(translate("uk", "render.turnFailedAuthBody"));
    expect(ukRow.textContent).toContain(translate("uk", "render.turnFailedAuthHint"));
  } finally {
    setLocale("en");
  }
});

/*
 * Read-aloud lives beside each assistant message on the phone, in the message's
 * own action row, and nowhere else on the screen: the conversation header no
 * longer carries a speech control (the operator's call, 2026-10-02).
 */
test("phone: the read-aloud control sits in the message's own action row, next to copy, at 44 px", async () => {
  setViewport("narrowPhone");
  const realFetch = globalThis.fetch;
  const info = { backend: "soniox", lockedByEnv: false, options: [{ id: "soniox", available: true, keyPath: "$CONFIG/soniox-api-key", model: "tts-rt-v2", voice: "Adrian", language: "en", cap: 4000 }] };
  globalThis.fetch = (async () => new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const host = mount(<FeedItem item={prose()} speakText="The projection lives in one module." speakId="claude:2026-09-02T13:43:00Z:k" />);
    const actions = host.querySelector("[data-mobile-message-actions]")!;
    const deadline = Date.now() + 2_000;
    while (!actions.querySelector("[data-tts-trigger]") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const speak = actions.querySelector<HTMLButtonElement>("[data-tts-trigger]")!;
    expect(speak).toBeTruthy();
    expect(speak.getAttribute("aria-label")).toBe(tr("tts.read"));
    expect(speak.hasAttribute("data-tts-header")).toBe(false);
    /* The control is a full 44 px target, and copy is its neighbour in the row. */
    expect(classOf(speak)).toContain("h-11");
    expect(classOf(speak)).toContain("w-11");
    expect(actions.querySelector(`button[aria-label="${en["feed.copyMd"]}"]`)).toBeTruthy();
    /* It finds the rendered text it reads aloud from the message's own anchor. */
    expect(karaokeRoots(speak)).toEqual([host.querySelector<HTMLElement>("[data-tts-body]")!]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("phone: a continuation fragment of an answer carries no read-aloud control of its own", async () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={prose()} />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector("[data-mobile-message-actions] [data-tts-trigger]")).toBeNull();
});

/* The operator's own pictures (2026-12-01): drawn on their side at the size their
   message may take, and a tap opens the viewer; an agent's picture keeps its
   compact card, without the desktop's avatar indent on the phone. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

test("phone and desktop: the operator's own picture sits on their side, readable, and opens full size", () => {
  for (const [name, bound] of [["narrowPhone", "max-h-[min(50dvh,420px)]"], ["desktop", "max-h-[360px]"]] as const) {
    setViewport(name);
    const host = mount(<FeedItem item={{ kind: "image", media: "image/png", data: PNG, own: true } as Item} />);
    const card = host.querySelector("[data-own-picture]")!;
    expect(classOf(card)).toContain("ml-auto");
    expect(classOf(card)).toContain("items-end");
    expect(classOf(card)).not.toContain("ml-9");
    const picture = card.querySelector("img")!;
    expect(classOf(picture)).toContain(bound);
    expect(classOf(picture)).not.toContain("max-h-[240px]");
    /* No pixel size or byte count under the operator's own picture. */
    expect(card.querySelector("[data-image-caption]")).toBeNull();
    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    flushSync(() => (picture as unknown as HTMLElement).click());
    expect(dom.document.querySelector('[role="dialog"][aria-modal="true"] img')).toBeTruthy();
    flushSync(() => root!.unmount());
    root = null;
    dom.document.body.replaceChildren();
  }
});

test("phone: a picture sent through the inbox takes the operator's measure too", () => {
  setViewport("narrowPhone");
  const host = mount(<FeedItem item={{ kind: "inbox-image", name: "screenshot.png", path: "/inbox/screenshot.png" } as Item} />);
  const card = host.querySelector("[data-own-picture]")!;
  expect(classOf(card)).toContain("justify-end");
  expect(classOf(card.firstElementChild)).toContain("max-w-[86%]");
  expect(classOf(card.querySelector("img"))).toContain("max-h-[min(50dvh,420px)]");
  expect(classOf(card.querySelector("img"))).toContain("max-w-full");
  /* The inbox's stored name is in the tooltip, not a monospace caption, and
     the full-size viewer names it without the absolute path. */
  expect(card.querySelector(".font-mono")).toBeNull();
  expect(card.querySelector("img")!.getAttribute("title")).toBe("screenshot.png");
  flushSync(() => (card.querySelector("img") as unknown as HTMLElement).click());
  const caption = dom.document.querySelector('[role="dialog"][aria-modal="true"] [data-lightbox-caption]');
  expect(caption?.textContent).toContain("screenshot.png");
  expect(caption?.textContent).not.toContain("/inbox/");
});

test("an agent's picture keeps its compact card; the phone drops only the avatar indent", () => {
  for (const [name, indent] of [["narrowPhone", false], ["desktop", true]] as const) {
    setViewport(name);
    const host = mount(<FeedItem item={{ kind: "image", media: "image/png", data: PNG } as Item} />);
    expect(host.querySelector("[data-own-picture]")).toBeNull();
    const picture = host.querySelector("img")!;
    expect(classOf(picture)).toContain("max-h-[240px]");
    expect(host.querySelector("[data-image-caption]")).not.toBeNull();
    expect(classOf(picture.parentElement).includes("ml-9")).toBe(indent);
    flushSync(() => root!.unmount());
    root = null;
    dom.document.body.replaceChildren();
  }
});

/* A chat mention binds no capture expectation (reportMedia/chat.test.ts: a
   pinned ordinary picture stays unavailable-unbound), so even a witnessed
   capture reads as its lane with no revision. The first visible frame is
   the verified blob with that line, and the viewer keeps the same reading. */
test("a completed chat picture shows its verified lane before opening, claims no revision, then keeps it in the viewer", async () => {
  const { withMaterialFixture } = await import("@/lib/artifact/materialFixture");
  const { projectEngineHostEvent, createEngineHostLedgerProjection } = await import("@/lib/runtime/engineHostEvents");
  const { keepChatPictures } = await import("@/lib/reportMedia/chat");
  const { chatMention } = await import("@/lib/reportMedia/mention");
  const { GET } = await import("@/app/api/image/route");
  const { NextRequest } = await import("next/server");
  await withMaterialFixture(async ({ lane, revision, render, evidence }) => {
    const conversation = "conversation_bound" as const;
    const { createHash } = await import("node:crypto");
    const bytes = Buffer.from(PNG, "base64");
    const file = evidence + "/" + createHash("sha256").update(bytes).digest("hex") + "-0-chat.png";
    await render(file, bytes);
    const item = { type: "agentMessage", id: "displayed", text: "![board](" + file + ")" };
    const event = projectEngineHostEvent(conversation, "codex:thread", createEngineHostLedgerProjection()({
      kind: "item", turnId: "turn", seq: 1, phase: "completed", item,
    }));
    if (event?.kind !== "item") throw new Error("expected projected message");
    const publish = () => keepChatPictures(conversation, event.payload, { conversationMemberships: () => [{
      conversationId: conversation, kind: "pipeline", containerId: lane.id, role: "builder", slot: "design",
      stageId: "design", stageOrder: 1, round: 1, parentConversationId: null, createdAt: lane.createdAt,
    }] }, () => lane, () => true);
    const line = JSON.stringify({ type: "response_item", timestamp: lane.createdAt, payload: { item } });
    const row = buildFeed(codexFile, [line], false, "").items.find(entry => entry.kind === "prose");
    if (!row) throw new Error("expected a transcript row");
    const expected = "/api/image?path=" + encodeURIComponent(file) + "&mention=" + chatMention(conversation, item.id);
    const original = globalThis.fetch;
    const requests: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      requests.push(String(input));
      // Hold the first real route request until after mount and intake.
      await ready;
      const headers = new Headers(init?.headers);
      headers.set("host", "localhost");
      headers.set("sec-fetch-site", "same-origin");
      return GET(new NextRequest("http://localhost" + String(input), { headers }));
    }) as unknown as typeof fetch;
    let observer: InstanceType<typeof dom.MutationObserver> | undefined;
    try {
      const host = mount(<PictureConversation.Provider value={conversation}>
        <GalleryOwnerProvider value={row}><FeedItem item={row} /></GalleryOwnerProvider>
      </PictureConversation.Provider>);
      expect(host.querySelector('img[alt="board"]')).toBeNull();
      expect(host.querySelector("[data-material-pending]")).toBeTruthy();
      const rendered = new Promise<void>((resolve, reject) => {
        observer = new dom.MutationObserver(() => {
          const first = host.querySelector('img[alt="board"]');
          if (!first) return;
          const line = host.querySelector("[data-material-source]")?.textContent ?? "";
          if (!first.getAttribute("src")?.startsWith("blob:") || !line.includes(lane.id) || line.includes(revision.slice(0, 12)))
            reject(new Error("first visible frame has no matching verified source"));
          else resolve();
        });
        observer.observe(host as unknown as Parameters<typeof observer.observe>[0], { subtree: true, childList: true, characterData: true });
      });
      expect(await publish()).toEqual([file]);
      release();
      await rendered;
      const verified = host.querySelector('img[alt="board"]')!;
      expect(verified.getAttribute("src")).toStartWith("blob:");
      const line = host.querySelector("[data-material-source]")?.textContent;
      expect(line).toBe(`${translate("en", "material.lane", { id: lane.id })} · ${translate("en", "material.unknown")}`);
      expect(line).not.toContain(lane.branch);
      flushSync(() => (verified as HTMLElement).click());
      const viewer = dom.document.querySelector('[role="dialog"]')!;
      expect(viewer.querySelector("[data-material-source]")?.textContent).toBe(line);
      expect(viewer.querySelector("img")?.getAttribute("src")).toBe(verified.getAttribute("src"));
      expect(requests).toEqual([expected]);
    } finally {
      release();
      observer?.disconnect();
      globalThis.fetch = original;
    }
  });
});

test("bound picture retries keep one selector through late readiness, denial, exhaustion and cancellation", async () => {
  const { pictureResponse } = await import("@/components/preview/MaterialSourceLine");
  const { MATERIAL_HEADER } = await import("@/lib/artifact/materialSource");
  const src = "/api/image?path=panel.png&mention=" + "a".repeat(64);
  const original = globalThis.fetch;
  try {
    for (const status of [403, 404, 200]) {
      let elapsed = 0;
      let calls = 0;
      let readyAt = Infinity;
      const controller = new AbortController();
      const request = () => pictureResponse(src, { signal: controller.signal }, true, async ms => { elapsed += ms; });
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        expect(input).toBe(src);
        expect(init?.cache).toBe("no-store");
        calls++;
        return elapsed >= readyAt ? new Response(null, { headers: { [MATERIAL_HEADER]: "present" } }) : new Response(null, { status });
      }) as unknown as typeof fetch;
      const denied = await request();
      expect(denied.status).toBe(status);
      expect(denied.headers.has(MATERIAL_HEADER)).toBe(false);
      expect([calls, elapsed]).toEqual([8, 23200]);
      elapsed = calls = 0;
      readyAt = 16000;
      expect((await request()).headers.has(MATERIAL_HEADER)).toBe(true);
      expect([calls, elapsed]).toEqual([8, 23200]);
      elapsed = calls = 0;
      await expect(pictureResponse(src, { signal: controller.signal }, true, async () => {
        controller.abort(new Error("left picture"));
      })).rejects.toThrow("left picture");
      expect(calls).toBe(1);
    }
  } finally { globalThis.fetch = original; }
});

test("ordinary chat uses the admitted current image without inventing a historical mention", () => {
  const row = { ...prose(), sourceId: "ordinary", text: "![board](/tmp/board.png)" } as Item;
  const host = mount(<PictureConversation.Provider value={null}>
    <GalleryOwnerProvider value={row}><FeedItem item={row} /></GalleryOwnerProvider>
  </PictureConversation.Provider>);
  expect(host.querySelector('img[alt="board"]')?.getAttribute("src")).toBe("/api/image?path=%2Ftmp%2Fboard.png&live=1");
});

test("a mounted bound picture can recover on focus after the last early denial", async () => {
  const { usePictureSource } = await import("@/components/preview/MaterialSourceLine");
  const { MATERIAL_HEADER } = await import("@/lib/artifact/materialSource");
  const { createHash } = await import("node:crypto");
  const bytes = Buffer.from(PNG, "base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const src = "/api/image?path=panel.png&mention=" + "a".repeat(64);
  let calls = 0, elapsed = 0;
  let ready = false;
  const wait = async (ms: number) => { elapsed += ms; };
  let fail!: () => void, show!: () => void;
  const denied = new Promise<void>(resolve => { fail = resolve; });
  const visible = new Promise<void>(resolve => { show = resolve; });
  function Probe() {
    const { failed, inspected } = usePictureSource(src, wait);
    useEffect(() => {
      if (failed) fail();
      if (inspected) show();
    }, [failed, inspected]);
    return <span>{inspected?.reading.source?.kind ?? (failed ? "unavailable" : "pending")}</span>;
  }
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    expect(input).toBe(src);
    calls++;
    return ready ? new Response(Uint8Array.from(bytes), { headers: {
      [MATERIAL_HEADER]: JSON.stringify({ sha256, source: { kind: "unknown" } }),
    } }) : new Response(null, { status: 403 });
  }) as unknown as typeof fetch;
  try {
    const host = mount(<Probe />);
    await denied;
    expect([calls, elapsed, host.textContent]).toEqual([8, 23200, "unavailable"]);
    ready = true;
    dom.dispatchEvent(new dom.Event("focus"));
    await visible;
    expect([calls, elapsed, host.textContent]).toEqual([9, 23200, "unknown"]);
  } finally { globalThis.fetch = original; }
});
