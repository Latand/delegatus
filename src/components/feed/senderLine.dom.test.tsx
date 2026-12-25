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
const settle = async (fn: () => void) => act(async () => {
  fn();
  for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setTimeout(resolve, 1));
});
/** The person's row: its name, its words, and what it says of its time or its delivery. */
const rowOf = (container: HTMLElement) => {
  const body = [...container.querySelectorAll(".tl-own-body")].at(-1)!;
  return {
    first: body.firstElementChild?.hasAttribute("data-message-sender") ? body.firstElementChild.textContent : null,
    time: body.querySelector(".tl-own-time, .tl-own-status time")?.textContent ?? null,
    words: body.querySelector(".tl-own-status [data-delivery-line] > span")?.textContent ?? null,
  };
};

for (const [name, entry, state, words] of [
  ["being sent", { state: "delivering" }, null, null],
  ["waiting for the turn", { state: "delivered", operationId: "op" }, { state: "accepted", wait: "awaiting-turn" }, "Waiting for the current turn to finish"],
  ["accepted", { state: "delivered", operationId: "op" }, { state: "accepted" }, "Accepted"],
  ["unconfirmed", { state: "delivered", operationId: "op" }, { state: "unknown" }, "Delivery unconfirmed"],
  ["failed", { state: "failed", operationId: "op" }, { state: "lost", proof: "journal-fence" }, null],
  ["delivered live", { state: "delivered", operationId: "op" }, { state: "confirmed", proof: "claude-input" }, null],
] as const) test(`a message ${name} shows its sender first and its time`, async () => {
  setTeamViewForTests({ mode: "team", me: { id: MIRA.memberId, name: MIRA.name, color: MIRA.color, role: "owner", status: "active", telegram: null }, members: [], methods: {} } as never);
  globalThis.fetch = (async (input: RequestInfo | URL) => String(input).startsWith("/api/runtime/delivery-progress") && state
    ? Response.json({ operatorMessages: [{ conversationId: CARD, submissionId: "key", operationId: "op", ...state }] })
    : new Response("{}", { status: 404 })) as typeof fetch;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await settle(() => root!.render(<OperatorMessageRow conversationId={CARD} submissionId="key" canonical={null}
    entry={{ id: "key", text: "Review the auth seam again", at: AT, images: 0, ...entry }} />));
  const row = rowOf(container);
  expect(row.first).toBe("Mira Koval");
  expect(row.time).toContain(new Date(AT).getMinutes().toString().padStart(2, "0"));
  expect(row.time).toMatch(/\d\d:\d\d/);
  if (words) expect(row.words).toBe(words);
  if (state?.state === "lost") expect(row.words).toBeTruthy();
});

/* After a reload only the transcript is left. A message Claude took through the
   SDK keeps its time beside its engine id, and a picture has none of its own. */
const PNG = "iVBORw0KGgo=";
const TOKEN = "9f".repeat(32);
const claudeRecord = (content: unknown) => JSON.stringify({ type: "user", uuid: "uuid-1", timestamp: TS, promptSource: "sdk", message: { role: "user", content } });
const codexRecord = (text: string, picture = false) => JSON.stringify({ type: "response_item", timestamp: TS, payload: { type: "message", role: "user", content: [
  { type: "input_text", text: `<!-- llv:structured-user dedup=${TOKEN} origin=operator -->\n${text}` },
  ...(picture ? [{ type: "input_image", image_url: `data:image/png;base64,${PNG}` }] : []),
] } });
/* The ledger is asked for a message that has words; the picture's comes in the same answer. */
const claudeWords = claudeRecord("Review the auth seam again").replace("uuid-1", "uuid-0");
const claudePicture = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } };
for (const [name, engine, ...lines] of [
  ["Claude words", "claude", claudeRecord("Review the auth seam again")],
  ["Claude words with a picture", "claude", claudeRecord([{ type: "text", text: "Review the auth seam again" }, claudePicture])],
  ["a Claude picture alone", "claude", claudeWords, claudeRecord([claudePicture])],
  ["Codex words", "codex", codexRecord("Review the auth seam again")],
  ["a Codex picture alone", "codex", codexRecord("", true)],
] as const) test(`${name} read back after a reload shows its sender first and its time`, async () => {
  setRuntimeUiEnabledForTests(false);
  setLogFeedDependenciesForTests({ useLogTail: () => ({
    lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false, setPaused() {}, clear() {},
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }) });
  globalThis.fetch = (async (input: RequestInfo | URL) => String(input).startsWith("/api/log/provenance")
    ? Response.json({ messages: { "uuid-0": { origin: "operator", submissionId: "sub-0" }, "uuid-1": { origin: "operator", submissionId: "sub-1" } }, occurrences: [], submissions: { [TOKEN]: "sub-1" }, senders: { "sub-1": MIRA } })
    : String(input).startsWith("/api/runtime/delivery-progress")
      ? Response.json({ operatorMessages: [{ conversationId: CARD, submissionId: "sub-1", state: "confirmed", proof: "claude-transcript" }] })
      : new Response("{}", { status: 404 })) as typeof fetch;
  const file = { path: `/${engine}-sender.jsonl`, root: engine === "claude" ? "claude-projects" : "codex-sessions", name: "sender.jsonl", project: "viewer", engine, kind: "session",
    fmt: engine, parent: null, conversationId: CARD, generation: 1, activity: "idle", mtime: 1 } as unknown as FileEntry;
  const feed = () => <LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => {}} paused={false} follow={false} setFollow={() => {}} />;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await settle(() => root!.render(feed()));
  await settle(() => root!.render(feed()));
  expect(container.querySelectorAll(".tl-own-body")).toHaveLength(lines.length);
  expect(rowOf(container)).toEqual({ first: "Mira Koval", time: clockTime(TS), words: null });
});
