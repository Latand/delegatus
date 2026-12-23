import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { MOBILE_LAYOUT_QUERY, mobileLayoutViewport } from "@/lib/attention/eligibility";
import { en } from "@/lib/i18n/en";
import { setLocale, translate } from "@/lib/i18n";

import { hhmm } from "../../utils";
import { CodeBlock } from "../markdown";
import type { AnswerItem } from "../items";
import { buildFeed, createFeedSession, type Item } from "../parse";
import { karaokeRoots } from "../ttsKaraoke";
import { AnswerRow } from "./Messages";
import { TimelineContext } from "./surface";
import { Timeline, TimelineItem } from "./Timeline";
import type { FileEntry } from "@/lib/types";

/*
 * The rows of the timeline, one component each, on the phone and on the
 * desktop: what a message, an answer, a thought, a call and a failed turn say
 * and offer. The rule that folds calls is in `folding.dom.test.tsx`; geometry
 * is measured in a real browser by `conversationWindow.browser.test.tsx`.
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

const copyOf = (el: Element) => [...el.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.getAttribute("aria-label") === en["feed.copyMd"]);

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

function prose(): Item {
  return { kind: "prose", ts: "2026-09-02T13:43:00Z", engine: "claude", text: "The projection lives in one module." } as Item;
}

function user(): Item {
  return { kind: "user", ts: "2026-09-02T13:41:00Z", text: "Read the issue and tell me which file owns it." } as Item;
}

test("a Codex user turn draws the same bubble whichever of its two records arrives last", () => {
  const wire = "    indented first line\nПривіт, світе 😀 \n";
  const response = JSON.stringify({ type: "response_item", timestamp: "t1", payload: { type: "message", role: "user", content: [{ type: "input_text", text: wire }] } });
  const event = JSON.stringify({ type: "event_msg", timestamp: "t1", payload: { type: "user_message", message: wire } });
  const file = { path: "/tmp/x.jsonl", engine: "codex", fmt: "codex", activity: "recent" } as FileEntry;
  for (const name of ["narrowPhone", "desktop"] as const) {
    setViewport(name);
    const bubbles = [[response, event], [event, response]].map((lines) => {
      const [item] = buildFeed(file, lines, false, "").items.filter((row) => row.kind === "user");
      const host = mount(<TimelineItem item={item!} />);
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
    const host = mount(<TimelineItem item={authTerminalRow()} />);
    const row = host.querySelector('[data-turn-error="auth"]')!;
    expect(row).toBeTruthy();
    expect(row.querySelector('[role="status"]')).toBeTruthy();
    expect(row.textContent).toContain(en["conversation.notice.signIn"]);
    /* The Viewer's own explanation and the action the operator can take —
       the provider's sentence is withheld, never echoed. */
    expect(row.textContent).toContain(en["render.turnFailedAuthBody"]);
    expect(row.textContent).toContain(en["render.turnFailedAuthHint"]);
    expect(row.textContent).not.toContain(EXPIRED);
  });
}

/* Claude's own sentence says when a limit ends and what to change; nothing else on the row does. */
for (const surface of ["narrowPhone", "desktop"] as const) for (const [code, words, reason] of [
  ["rate_limit", "You've hit your session limit · resets 3pm", "other"],
  ["server_error", "API Error: 529 Overloaded. Try again in a moment.", "other"],
  ["invalid_request", "Prompt is too long", "other"],
  ["authentication_failed", "Please run /login · your session has ended", "auth"],
] as const) test(`${surface}: a failed Claude turn says the provider's own words: ${words}`, () => {
  setViewport(surface);
  const line = JSON.stringify({ type: "assistant", uuid: "e-1", timestamp: "2026-09-20T02:49:12.136Z", isApiErrorMessage: true, error: code, message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: words }] } });
  const { items } = createFeedSession({ engine: "claude", fmt: "claude", cwd: null, showSvc: false, lineFilter: "" }).feed([line], 0);
  const row = mount(<Timeline entries={items} />).querySelector(`[data-turn-error="${reason}"]`)!;
  expect(row.querySelector(".tl-notice-text")!.textContent).toStartWith(words);
  expect(row.textContent).not.toContain(en["render.turnFailedBody"]);
  if (reason === "auth") expect(row.textContent).toContain(en["render.turnFailedAuthHint"]);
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
    const host = mount(<TimelineItem item={authTerminalRow(probe.payload)} />);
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
  const known = mount(<TimelineItem item={authTerminalRow()} />);
  expect(known.querySelector("[data-turn-error-code]")?.textContent).toBe("unauthorized");
  flushSync(() => root!.unmount());
  root = null;
  const unknown = mount(<TimelineItem item={authTerminalRow({ error: { message: "sideways", codex_error_info: `quantum_flux_${SENTINEL}` } })} />);
  expect(unknown.querySelector("[data-turn-error-code]")).toBeNull();
  expect(unknown.textContent).not.toContain(SENTINEL);
});

test("the expired-sign-in guidance reads in both languages", () => {
  const host = mount(<TimelineItem item={authTerminalRow()} />);
  const row = host.querySelector('[data-turn-error="auth"]')!;
  expect(row.textContent).toContain(en["render.turnFailedAuthBody"]);
  expect(row.textContent).toContain(en["render.turnFailedAuthHint"]);
  flushSync(() => root!.unmount());
  root = null;
  setLocale("uk");
  try {
    const ukRow = mount(<TimelineItem item={authTerminalRow()} />).querySelector('[data-turn-error="auth"]')!;
    expect(ukRow.textContent).toContain(translate("uk", "render.turnFailedAuthBody"));
    expect(ukRow.textContent).toContain(translate("uk", "render.turnFailedAuthHint"));
  } finally {
    setLocale("en");
  }
});

for (const surface of ["narrowPhone", "desktop"] as const) {
  test(`${surface}: an answer is named once in its head, with its time, and keeps Copy off the text`, () => {
    setViewport(surface);
    const host = mount(<TimelineItem item={prose()} responseDurationMs={130_000} />);
    const head = host.querySelector("[data-answer-head]")!;
    expect(head.querySelector("[data-answer-name]")!.textContent).toBe("Claude");
    expect(head.querySelector("time")!.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(head.querySelector("[data-response-duration]")!.textContent).toContain("2");
    expect(copyOf(head)).toHaveLength(1);
    const body = host.querySelector("[data-tts-body]")!;
    expect(body.textContent).toBe("The projection lives in one module.");
    expect(body.querySelector("button")).toBeNull();
    /* A control in the head finds the text it reads. */
    expect(karaokeRoots(copyOf(head)[0]!)).toEqual([body as HTMLElement]);
  });

  test(`${surface}: an own message is one block with its words, its time after them and one Copy beside them`, () => {
    setViewport(surface);
    const host = mount(<TimelineItem item={user()} />);
    const block = host.querySelector("[data-user-bubble]")!;
    expect(block.querySelector(".tl-own-body")!.textContent).toMatch(/^Read the issue and tell me which file owns it\.\d{2}:\d{2}$/);
    expect(block.querySelector(".tl-own-body button")).toBeNull();
    expect(copyOf(block)).toHaveLength(1);
  });
}

/* Where a command ran, when, and its exit code are known also of one that printed nothing. */
for (const surface of ["narrowPhone", "desktop"] as const) for (const engine of ["claude", "codex"] as const) test(`${surface}: an opened ${engine} command says its exit code, its times and its folder`, () => {
  setViewport(surface);
  const [from, to] = ["2026-09-02T13:44:01Z", "2026-09-02T13:44:04Z"];
  const lines = engine === "codex" ? [
    { type: "response_item", timestamp: from, payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "make test", workdir: "/work/shop" }) } },
    { type: "response_item", timestamp: to, payload: { type: "function_call_output", call_id: "c1", output: "Chunk ID: 1\nWall time: 3 seconds\nProcess exited with code 2\nOutput:\n" } },
  ] : [
    { type: "assistant", uuid: "a-1", timestamp: from, message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "cd /work/shop && make test" } }] } },
    { type: "user", uuid: "u-1", timestamp: to, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", is_error: true, content: "Exit code 2" }] } },
  ];
  const { items } = createFeedSession({ engine, fmt: engine, cwd: null, showSvc: false, lineFilter: "" }).feed(lines.map((line) => JSON.stringify(line)), 0);
  const host = mount(<Timeline entries={items} engine={engine} />);
  flushSync(() => host.querySelector<HTMLButtonElement>('[data-call="c1"] .tl-failed')!.click());
  const facts = host.querySelector("[data-detail-facts]")!;
  expect([...facts.children].map((fact) => fact.textContent)).toEqual(["exit code 2", `${hhmm(from)}–${hhmm(to)}`, "/work/shop"]);
  expect(facts.querySelector("button")!.getAttribute("aria-label")).toBe(en["conversation.detail.copyFolder"]);
});

for (const surface of ["narrowPhone", "desktop"] as const) test(`${surface}: a card that closed the turn says how long the turn took`, () => {
  setViewport(surface);
  const citation = { kind: "mem-citation", ts: "2026-09-02T13:44:00Z", entries: [], rolloutIds: [], raw: "", truncated: false } as unknown as Item;
  expect(mount(<TimelineItem item={citation} responseDurationMs={76_000} />).querySelector("[data-response-duration]")!.textContent!.replace(/\s/gu, " ")).toBe("turn 1 min 16 s");
});

test("a long own message opens at its beginning and whole on a press", () => {
  const text = `${"A sentence of the request. ".repeat(40)}The last words.`;
  const host = mount(<TimelineItem item={{ ...user(), text } as Item} />);
  const body = host.querySelector(".tl-own-body")!;
  expect(body.textContent).not.toContain("The last words.");
  flushSync(() => body.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
  expect(body.textContent).toContain("The last words.");
});

test("a message that brought pictures shows them in one numbered group, and a press opens one full screen", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const line = JSON.stringify({ type: "user", uuid: "u-1", timestamp: "2026-09-02T13:41:00Z", message: { role: "user", content: [
    { type: "text", text: "Three shots" }, ...[1, 2, 3].map(() => ({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } })),
  ] } });
  const entries = createFeedSession({ engine: "claude", fmt: "claude", cwd: null, showSvc: false, lineFilter: "" }).feed([line], 0).items;
  const host = mount(<Timeline entries={entries} />);
  expect(host.querySelectorAll("[data-user-bubble]")).toHaveLength(1);
  const pictures = host.querySelector("[data-user-bubble] [data-pictures]")!;
  expect(pictures.getAttribute("data-pictures")).toBe("3");
  expect([...pictures.querySelectorAll(".tl-tile-number")].map((number) => number.textContent)).toEqual(["1", "2", "3"]);
  expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
  flushSync(() => pictures.querySelector<HTMLButtonElement>('[data-tile="2"]')!.click());
  expect(dom.document.querySelector('[role="dialog"][aria-modal="true"] img')).toBeTruthy();
});

test("an attached picture is deleted from the viewer, on the second press, and its place says so", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => { asked.push(`${init?.method ?? "GET"} ${url}`); return Response.json({ ok: true }); }) as unknown as typeof fetch;
  try {
    const host = mount(<TimelineItem item={{ kind: "inbox-image", name: "screenshot.png", path: "/inbox/screenshot.png" } as Item} />);
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-tile]")!.click());
    const press = () => flushSync(() => (dom.document.querySelector('[data-delete-file] button') as unknown as HTMLButtonElement).click());
    press();
    expect(asked).toEqual([]);
    press();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toStartWith("DELETE /api/inbox?name=screenshot.png");
    expect(host.querySelector('[data-image-unavailable="deleted"]')!.textContent).toContain(en["inbox.deleted"]);
  } finally { globalThis.fetch = realFetch; }
});

test("another agent's message names it, links to its conversation and folds its length, never its Copy", () => {
  const text = `${"One line of the report.\n".repeat(20)}The verdict: approve.`;
  const host = mount(<TimelineItem item={{ kind: "tmsg", ts: "2026-09-02T13:44:00Z", peer: "reviewer", summary: "", text, senderConversationId: "conversation_reviewer" } as Item} />);
  const row = host.querySelector("[data-agent-message]")!;
  expect(row.querySelector("[data-agent-author]")!.textContent).toBe("Reviewer");
  expect(row.querySelector("[data-agent-link]")!.getAttribute("href")).toBe("#c=conversation_reviewer");
  expect(row.textContent).not.toContain("The verdict");
  expect(copyOf(row)).toHaveLength(1);
  flushSync(() => row.querySelector<HTMLButtonElement>('.tl-text-button[aria-expanded="false"]')!.click());
  expect(row.textContent).toContain("The verdict: approve.");
});

test("a system text is one closed line that opens to all of it", () => {
  const host = mount(<TimelineItem item={{ kind: "sysmsg", label: "AGENTS.md", text: "Rule one.\nRule two." } as Item} />);
  expect(host.textContent).toContain("AGENTS.md");
  expect(host.textContent).not.toContain("Rule two.");
  flushSync(() => host.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click());
  expect(host.querySelector(".tl-notice-body")!.textContent).toBe("Rule one.\nRule two.");
});

test("a record no engine adapter knows is shown by its name and opens to its bytes", () => {
  const host = mount(<TimelineItem item={{ kind: "record", ts: "2026-09-02T13:44:00Z", recordType: "future_event", summary: "something new", body: '{"a":1}' } as Item} />);
  const row = host.querySelector('[data-unknown="future_event"]')!;
  expect(row.textContent).toContain("future_event");
  expect(row.textContent).toContain("something new");
  flushSync(() => row.querySelector<HTMLButtonElement>("button")!.click());
  expect(row.textContent).toContain('{"a":1}');
});

/*
 * Read-aloud lives in the head of an answer, and nowhere else on the phone's
 * screen (the operator's call, 2026-10-02).
 */
test("the read-aloud control stands beside Copy in the head and reads the answer under it; its continuation has neither", async () => {
  setViewport("narrowPhone");
  const realFetch = globalThis.fetch;
  const info = { backend: "soniox", lockedByEnv: false, options: [{ id: "soniox", available: true, keyPath: "$CONFIG/soniox-api-key", model: "tts-rt-v2", voice: "Adrian", language: "en", cap: 4000 }] };
  globalThis.fetch = (async () => Response.json(info)) as unknown as typeof fetch;
  const answer = (key: string): AnswerItem => ({ kind: "answer", key, anchorKey: key, at: 1_772_000_000_000, text: "The projection lives in one module.", turnMs: null, streaming: false });
  try {
    const host = mount(
      <TimelineContext.Provider value={{ phone: true, engine: "claude", cwd: null, toggle: () => {} }}>
        <AnswerRow item={answer("a")} speakText="The projection lives in one module." speechId="a" />
        <AnswerRow item={answer("b")} continues />
      </TimelineContext.Provider>,
    );
    const deadline = Date.now() + 2_000;
    while (!host.querySelector("[data-tts-trigger]") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const [first, second] = [...host.querySelectorAll("[data-answer]")];
    const speak = first!.querySelector<HTMLButtonElement>("[data-answer-head] [data-tts-trigger]")!;
    expect(speak.getAttribute("aria-label")).toBe(translate("en", "tts.read"));
    expect(copyOf(first!)).toHaveLength(1);
    expect(karaokeRoots(speak)[0]).toBe(first!.querySelector<HTMLElement>("[data-tts-body]")!);
    expect(second!.querySelector("[data-answer-head], button")).toBeNull();
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* A control that shows only on hover, or dimmed over the words, cannot be
   found on a touch screen (#698). */
test("a code block's copy control is legible at rest, never dimmed onto the code", () => {
  const button = mount(<CodeBlock code={"const answer = 42;"} />).querySelector("button")!;
  expect(button.className).not.toContain("opacity-0");
  expect(button.className).not.toContain("[@media(hover:none)]:opacity-60");
});
