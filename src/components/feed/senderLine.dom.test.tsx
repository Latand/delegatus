import { afterAll, afterEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { structuredUserReference } from "@/lib/runtime/codexStructuredUserText";
import { deliveryDedupToken, nativeQueueDeliveryKey } from "@/lib/runtime/deliveryDedup";
import type { MessageSender } from "@/lib/team/contract";
import type { FileEntry } from "@/lib/types";
import { installActEnv } from "@/test-helpers/actEnv";

import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { MessageProvenanceProvider, provenanceLookupFor } from "./messageProvenance";
import type { Item } from "./parse";

/*
 * The sender line (sign-in-and-team §6.7): in a team, each human message
 * names who sent it, reached through the identity the feed already binds a
 * record to its submission with — the Claude ledger's submission id, the
 * Codex marker's delivery token. A message nobody can name draws no line at
 * all.
 */

const dom = new Window({ url: "http://127.0.0.1:8898/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  CustomEvent: dom.CustomEvent,
  MutationObserver: dom.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});
installActEnv();

const { LogFeed } = await import("../LogFeed");
const { setLogFeedDependenciesForTests } = await import("../logFeedDependencies");
const { setRuntimeUiEnabledForTests } = await import("@/hooks/runtimeBus");
const { setTeamViewForTests } = await import("../team/teamClient");
const { OperatorMessageRow } = await import("../conversation/OperatorMessageRow");
const { resetMessageProvenanceCacheForTests } = await import("./messageProvenance");
const { resetDeliveryProgressPollerForTests } = await import("@/hooks/useDeliveryProgress");
const { clockTime } = await import("../utils");

const realFetch = globalThis.fetch;
let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.replaceChildren();
  globalThis.fetch = realFetch;
  setTeamViewForTests(null);
  setLogFeedDependenciesForTests(null);
  setRuntimeUiEnabledForTests(null);
  resetMessageProvenanceCacheForTests();
  resetDeliveryProgressPollerForTests();
});
afterAll(() => dom.close());

const MIRA: MessageSender = { memberId: "m_mira", name: "Mira Koval", color: "violet", initials: "MK" };
const OLEH: MessageSender = { memberId: "m_oleh", name: "Oleh", color: "teal", initials: "OL" };
const TS = "2026-09-26T10:00:00.000Z";

function render(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container as unknown as HTMLElement;
}

function senderOf(container: HTMLElement): { id: string | null; text: string } | null {
  const line = container.querySelector("[data-message-sender]");
  return line ? { id: line.getAttribute("data-message-sender"), text: line.textContent ?? "" } : null;
}

test("a delivered Claude message names its member through the ledger's submission id", () => {
  const item = { kind: "sysmsg", label: "system", text: "Review the auth seam again", deliveredMessage: { engineMessageId: "uuid-claude-1", ts: TS } } as Item;
  const lookup = provenanceLookupFor({
    messages: { "uuid-claude-1": { origin: "operator", submissionId: "sub-mira-1" } },
    senders: { "sub-mira-1": MIRA },
  }, [item]);
  const container = render(<MessageProvenanceProvider value={lookup}><TimelineItem item={item} /></MessageProvenanceProvider>);
  expect(container.querySelector("[data-user-bubble]")?.textContent).toContain("Review the auth seam again");
  expect(senderOf(container)).toEqual({ id: "m_mira", text: "Mira Koval" });
  expect(container.querySelector("[data-member-avatar]")?.getAttribute("data-member-avatar")).toBe("violet");
});

test("a structured Codex message names its member through the marker's delivery token", () => {
  const token = crypto.createHash("sha256").update("operation-oleh-1").digest("hex");
  const item = { kind: "user", ts: TS, text: "Check the Host pin too", structuredUserRef: structuredUserReference(token, true) } as Item;
  const lookup = provenanceLookupFor({ submissions: { [token]: "sub-oleh-1" }, senders: { "sub-oleh-1": OLEH } }, [item]);
  const container = render(<MessageProvenanceProvider value={lookup}><TimelineItem item={item} /></MessageProvenanceProvider>);
  expect(senderOf(container)).toEqual({ id: "m_oleh", text: "Oleh" });
});

test("a queued Codex message names its member through its version's delivery token", () => {
  /* The record of a queued message names `<entry>-v<revision>`, which no
     outbox row is filed under, so the route names the sender by the token
     alone and leaves `submissions` untouched. */
  const token = deliveryDedupToken(nativeQueueDeliveryKey("operation-queued-1", 2));
  const item = { kind: "user", ts: TS, text: "Then rerun the gate", structuredUserRef: structuredUserReference(token, true) } as Item;
  const lookup = provenanceLookupFor({ senders: { [token]: MIRA } }, [item]);
  const container = render(<MessageProvenanceProvider value={lookup}><TimelineItem item={item} /></MessageProvenanceProvider>);
  expect(senderOf(container)).toEqual({ id: "m_mira", text: "Mira Koval" });
  expect(lookup.submissionFor(token)).toBeNull();
});

test("a message nobody can name draws no sender line", () => {
  const item = { kind: "user", ts: TS, text: "sent before the team existed" } as Item;
  const lookup = provenanceLookupFor({ senders: { "sub-mira-1": MIRA } }, [item]);
  const container = render(<MessageProvenanceProvider value={lookup}><TimelineItem item={item} /></MessageProvenanceProvider>);
  expect(container.querySelector("[data-user-bubble]")).not.toBeNull();
  expect(senderOf(container)).toBeNull();
  expect(container.textContent).not.toContain("Unknown");
});

test("an agent's relay keeps its internal card and names no person", () => {
  const item = { kind: "sysmsg", label: "system", text: "relayed findings", deliveredMessage: { engineMessageId: "uuid-agent-1", ts: TS } } as Item;
  const lookup = provenanceLookupFor({
    messages: { "uuid-agent-1": { origin: "agent", senderRole: "reviewer", submissionId: "sub-agent-1" } },
    senders: {},
  }, [item]);
  const container = render(<MessageProvenanceProvider value={lookup}><TimelineItem item={item} /></MessageProvenanceProvider>);
  expect(container.textContent).toContain("Reviewer");
  expect(senderOf(container)).toBeNull();
});

/* ---------- the name before the words, and when it was sent ---------- */

const CARD = "conversation_sender_line";
const AT = Date.parse(TS);
/** The page's server: a reply for each route it asks, and a wait until a route's reply has been read and drawn. */
function server(replies: Record<string, unknown>) {
  const waiting = new Map(Object.keys(replies).map((route) => [route, Promise.withResolvers<void>()]));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const route = Object.keys(replies).find((known) => String(input).startsWith(known));
    if (!route) return new Response("{}", { status: 404 });
    return { ok: true, status: 200, json: async () => { waiting.get(route)!.resolve(); return replies[route]; } } as Response;
  }) as typeof fetch;
  /* The reader goes on in microtasks, all of them done before the next timer. */
  return (route: string) => act(async () => {
    const unasked = Promise.withResolvers<void>(), limit = setTimeout(() => unasked.reject(new Error(`${route} was never asked`)), 5000);
    await Promise.race([waiting.get(route)!.promise, unasked.promise]).finally(() => clearTimeout(limit));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
const PROGRESS = "/api/runtime/delivery-progress", LEDGER = "/api/log/provenance";
const mount = (node: ReactNode) => act(async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  root.render(node);
});
/** The person's row: its name, its words, and what it says of its time or its delivery. */
const rowOf = (container: ParentNode) => {
  const body = [...container.querySelectorAll(".tl-own-body")].at(-1)!;
  return {
    first: body.firstElementChild?.hasAttribute("data-message-sender") ? body.firstElementChild.textContent : null,
    time: body.querySelector(".tl-own-time, .tl-own-status time")?.textContent ?? null,
    words: body.querySelector(".tl-own-status [data-delivery-line] > span")?.textContent ?? null,
  };
};
const signedIn = () => setTeamViewForTests({ mode: "team", me: { id: MIRA.memberId, name: MIRA.name, color: MIRA.color, role: "owner", status: "active", telegram: null }, members: [], methods: {} } as never);

for (const [name, entry, reply, words] of [
  ["waiting for the turn", "delivered", { state: "accepted", wait: "awaiting-turn" }, "Waiting for the current turn to finish"],
  ["accepted", "delivered", { state: "accepted" }, "Accepted"],
  ["unconfirmed", "delivered", { state: "unknown" }, "Delivery unconfirmed"],
  ["failed", "failed", { state: "lost", proof: "journal-fence" }, "Not delivered"],
  ["delivered live", "delivered", { state: "confirmed", proof: "claude-input" }, null],
] as const) test(`a message ${name} shows its sender first and its time`, async () => {
  signedIn();
  const drawn = server({ [PROGRESS]: { operatorMessages: [{ conversationId: CARD, submissionId: "key", operationId: "op", ...reply }] } });
  await mount(<OperatorMessageRow conversationId={CARD} submissionId="key" canonical={null}
    entry={{ id: "key", text: "Review the auth seam again", at: AT, images: 0, operationId: "op", state: entry }} />);
  await drawn(PROGRESS);
  expect(document.querySelector("[data-operator-delivery]")?.getAttribute("data-operator-delivery")).toBe(reply.state);
  const row = rowOf(document);
  expect({ first: row.first, words: row.words }).toEqual({ first: "Mira Koval", words });
  /* A state says the day too; a delivered message has the clock alone. */
  if (reply.state === "confirmed") expect(row.time).toBe(clockTime(AT));
  else expect(row.time).toEndWith(clockTime(AT));
});

test("a message being sent shows its sender first, its time and the sign that it is on its way", async () => {
  signedIn();
  server({});
  await mount(<OperatorMessageRow conversationId={CARD} submissionId="key" canonical={null}
    entry={{ id: "key", text: "Review the auth seam again", at: AT, images: 0, state: "delivering" }} />);
  expect(rowOf(document)).toEqual({ first: "Mira Koval", time: clockTime(AT), words: null });
  expect(document.querySelector("[data-outbox-progress=key]")).not.toBeNull();
  expect(document.querySelector("[data-operator-delivery]")).toBeNull();
});

/* After a reload only the transcript is left. A message Claude took through the
   SDK keeps its time beside its engine id, and a picture has none of its own. */
const PNG = "iVBORw0KGgo=";
const TOKEN = "9f".repeat(32);
const WORDS = "Review the auth seam again";
const claudeRecord = (content: unknown, by: object = { promptSource: "sdk" }) => JSON.stringify({ type: "user", uuid: "uuid-1", timestamp: TS, ...by, message: { role: "user", content } });
const claudePicture = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } };
const claudeCall = (id: string, seconds: number) => JSON.stringify({ type: "assistant", timestamp: new Date(AT + seconds * 1000).toISOString(),
  message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: `echo ${id}` } }] } });
const codexContent = (text: string, picture: boolean) => [
  { type: "input_text", text: `<!-- llv:structured-user dedup=${TOKEN} origin=operator -->\n${text}` },
  ...(picture ? [{ type: "input_image", image_url: `data:image/png;base64,${PNG}` }] : []),
];
/* A picture the composer saved as a file: the record names it in its text. */
const INBOX = "/workspace/.claude/viewer-inbox/photo.png";
const OPERATOR = { origin: "operator", submissionId: "sub-1" };

/** The feed of one conversation, read cold from `lines`, once the server has said whose the messages are. */
async function reloaded(engine: "claude" | "codex", lines: string[], messages: Record<string, unknown> = { "uuid-1": OPERATOR }): Promise<Document> {
  setRuntimeUiEnabledForTests(false);
  setLogFeedDependenciesForTests({ useLogTail: () => ({
    lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false, setPaused() {}, clear() {},
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }) });
  const drawn = server({ [LEDGER]: { messages, occurrences: [], submissions: { [TOKEN]: "sub-1" }, senders: { "sub-1": MIRA } },
    [PROGRESS]: { operatorMessages: [{ conversationId: CARD, submissionId: "sub-1", state: "confirmed", proof: "claude-transcript" }] } });
  const file = { path: `/${engine}-sender.jsonl`, root: engine === "claude" ? "claude-projects" : "codex-sessions", name: "sender.jsonl", project: "viewer", engine, kind: "session",
    fmt: engine, parent: null, conversationId: CARD, generation: 1, activity: "idle", mtime: 1 } as unknown as FileEntry;
  await mount(<LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => {}} paused={false} follow={false} setFollow={() => {}} />);
  await drawn(LEDGER);
  return document;
}
const own = (page: ParentNode) => page.querySelectorAll(".tl-own-body").length;

for (const [name, content] of [
  ["words", WORDS],
  ["words with a picture", [{ type: "text", text: WORDS }, claudePicture]],
  ["a picture alone", [claudePicture]],
] as const) test(`Claude ${name} read back after a reload shows its sender first and its time`, async () => {
  const page = await reloaded("claude", [claudeRecord(content)]);
  expect(own(page)).toBe(1);
  expect(rowOf(page)).toEqual({ first: "Mira Koval", time: clockTime(TS), words: null });
  expect(page.querySelectorAll(".tl-own img")).toHaveLength(name === "words" ? 0 : 1);
  expect(page.querySelector(".tl-own [data-copy]")).not.toBeNull();
});

for (const [name, messages] of [["an agent sent", { "uuid-1": { origin: "agent", senderRole: "reviewer", submissionId: "sub-1" } }], ["nobody is known to have sent", {}]] as const)
  test(`a Claude picture ${name} is no message of a person`, async () => {
    const page = await reloaded("claude", [claudeRecord([claudePicture])], messages);
    expect(page.querySelectorAll(".tl img")).toHaveLength(1);
    expect(own(page)).toBe(0);
    expect(page.querySelector("[data-message-sender]")).toBeNull();
  });

/* A Codex record can hold the time on itself, on the message's own start, or
   on both; the picture reads the one the words read. */
const LATER = new Date(AT + 120_000).toISOString();
const item = (content: unknown, times: object, envelope: object = {}) => JSON.stringify({ type: "event_msg", ...envelope,
  payload: { type: "item_completed", ...times, item: { type: "UserMessage", content } } });
const response = (timestamp: unknown) => (content: unknown) => JSON.stringify({ type: "response_item", timestamp, payload: { type: "message", role: "user", content } });
for (const [when, record, at] of [
  ["its record", response(TS), AT],
  ["its own start alone", (content: unknown) => item(content, { started_at_ms: AT, completed_at_ms: AT + 1000 }), AT],
  ["its own start, in a later record", (content: unknown) => item(content, { started_at_ms: AT, completed_at_ms: AT + 1000 }, { timestamp: LATER }), AT],
  ["a record at zero", response(0), 0],
  ["its own start at zero", (content: unknown) => item(content, { started_at_ms: 0, completed_at_ms: 1000 }), 0],
] as const) for (const [name, text, picture] of [["words", WORDS, false], ["a picture alone", "", true], ["a picture attached as a file", INBOX, false]] as const)
  test(`Codex ${name} timed by ${when} shows its sender first and that time`, async () => {
    const page = await reloaded("codex", [record(codexContent(text, picture))]);
    expect(own(page)).toBe(1);
    expect(rowOf(page)).toEqual({ first: "Mira Koval", time: clockTime(at), words: null });
  });

/* The clock on a message is only read. A call the engine recorded late has an
   earlier start than the message above it, and stays under it. */
for (const [name, content] of [["words", WORDS], ["a picture", [claudePicture]]] as const)
  test(`the time on ${name} moves no row of the feed`, async () => {
    const page = await reloaded("claude", [claudeCall("before", -10), claudeRecord(content), claudeCall("late", -5)]);
    const order = [...page.querySelectorAll("[data-feed-kind]")].map((row) => row.querySelector(".tl-own-root") ? "message" : row.textContent?.match(/echo (\w+)/)?.[1] ?? row.textContent);
    expect(order).toEqual(["before", "message", "late"]);
    expect(rowOf(page).time).toBe(clockTime(TS));
  });
