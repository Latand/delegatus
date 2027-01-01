/**
 * Unconfirmed delivery, variant 1 (chosen 2026-12-19): a message whose
 * delivery nobody could confirm and that has no feed row of its own is drawn
 * in the feed as the operator's message, with the bubble's one indicator; the
 * indicator opens its menu. The composer keeps its rules for what each
 * message is offered; only where they are drawn moved, and the list above the
 * composer is gone while a feed paints them.
 */
import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";
import { setLocale, translate } from "@/lib/i18n";

const dom = new Window({ width: 1280, height: 800 });
installActEnv();
let phone = false;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  NodeFilter: dom.NodeFilter,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  DOMRect: dom.DOMRect,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
});
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: phone, media: query, addEventListener() {}, removeEventListener() {},
});

const { RuntimeComposerReceipts } = await import("../ConversationComposer");
const { UnconfirmedMessageRows } = await import("./UnconfirmedMessageRows");
const { UnconfirmedCounter } = await import("./UnconfirmedCounter");
const { resetFullDeliveryTextForTests } = await import("@/hooks/useFullDeliveryText");
const { resetUnconfirmedDeliveriesForTests } = await import("./unconfirmedDeliveries");
const { UNCONFIRMED_RECEIPT_PREFIX } = await import("./messageRow");

const CONVERSATION = "conversation-unconfirmed";

afterEach(() => {
  setLocale("en");
  phone = false;
  resetUnconfirmedDeliveriesForTests();
  resetFullDeliveryTextForTests();
  document.body.replaceChildren();
});

const unknown = (operationId: string, minute: number, overrides: Partial<RuntimeReceipt> = {}): RuntimeReceipt => ({
  operationId,
  idempotencyKey: `${operationId}-key`,
  conversationId: CONVERSATION,
  kind: "send",
  status: "failed",
  text: `Message ${operationId}\nsecond line`,
  at: `2026-12-18T21:${String(minute).padStart(2, "0")}:00.000Z`,
  revision: 3,
  reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified",
  resend: "verify-first",
  ...overrides,
});

type ReceiptsProps = Parameters<typeof RuntimeComposerReceipts>[0];

/** The composer's receipt list with its chip slot and the counter beside it,
    and, unless `feed` is false, the feed rows that paint the messages. */
function Surface({ feed = true, ...props }: Partial<ReceiptsProps> & { feed?: boolean; receipts: RuntimeReceipt[] }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <>
      <div data-log-feed-scroller="">{feed ? <UnconfirmedMessageRows conversation={CONVERSATION} /> : null}</div>
      <span data-composer-row="">
        <span ref={setSlot} data-chip-slot="" />
        <UnconfirmedCounter cardId={CONVERSATION} />
      </span>
      <RuntimeComposerReceipts onRetry={() => {}} onEdit={() => {}} chipMount={slot} feedConversation={CONVERSATION} {...props} />
    </>
  );
}

async function render(node: React.ReactNode): Promise<{ host: HTMLElement; root: Root; rerender: (next: React.ReactNode) => Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(node); });
  return { host, root, rerender: async (next) => { await act(async () => { root.render(next); }); } };
}

async function press(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("nothing to press");
  await act(async () => { (element as HTMLElement).click(); });
}

const menuOf = (id: string) => document.querySelector(`[data-message-menu-for='${id}-key']`);
const items = (id: string) => [...(menuOf(id)?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
const indicator = (id: string) => document.querySelector(`[data-unconfirmed-indicator='${id}']`);

test.each(["en", "uk"] as const)("the feed paints each unconfirmed message, oldest first, and the composer only counts them (%s)", async (locale) => {
  setLocale(locale);
  const { host, root } = await render(<Surface receipts={[unknown("newer", 20), unknown("older", 10)]} />);
  try {
    expect([...host.querySelectorAll("[data-unconfirmed-message]")].map((row) => row.getAttribute("data-unconfirmed-message"))).toEqual(["older", "newer"]);
    /* One indicator, inside each message's own bubble. */
    for (const id of ["older", "newer"]) expect(indicator(id)!.closest("[data-user-bubble]")).not.toBeNull();
    /* No list above the composer: no card, no chip, no explanation. */
    expect(host.querySelector("[data-runtime-receipt-stack]")).toBeNull();
    expect(host.querySelector("[data-delivery-check-card]")).toBeNull();
    expect(host.querySelector("[data-receipts-chip]")).toBeNull();
    expect(host.textContent).not.toContain(translate(locale, "composer.deliveryCheckEndedDetail"));
    const counter = host.querySelector("[data-composer-row] [data-unconfirmed-counter]")!;
    expect(counter.textContent).toBe("2");
    expect(counter.getAttribute("aria-label")).toBe(translate(locale, "composer.unconfirmed.counterAria", { count: 2 }));
    expect(indicator("older")!.getAttribute("aria-label")).toBe(translate(locale, "composer.deliveryCheckEnded"));
  } finally { await act(async () => root.unmount()); }
});

test.each(["en", "uk"] as const)("the state stands in words beside the time, with no glyph (%s)", async (locale) => {
  setLocale(locale);
  const { root } = await render(<Surface receipts={[unknown("told", 10)]} />);
  try {
    const time = indicator("told")!.querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe("2026-12-18T21:10:00.000Z");
    expect(time.textContent).toMatch(/\d{2}:\d{2}/);
    expect(indicator("told")!.textContent).toBe(`${time.textContent} · ${translate(locale, "composer.deliveryCheckEnded")}`);
    expect(indicator("told")!.querySelector("svg")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("a restored receipt with a proven journal loss offers one explicit terminal retry", async () => {
  const prior = globalThis.fetch;
  const receipt = unknown("fenced", 4);
  globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ operatorMessages: [{
    operationId: receipt.operationId, conversationId: CONVERSATION, submissionId: receipt.idempotencyKey,
    state: "lost", proof: "journal-fence",
  }] })) as typeof fetch;
  const retried: unknown[] = [];
  const { host, root } = await render(<Surface receipts={[receipt]} onRetry={(r, mode) => retried.push([r.operationId, mode])} />);
  try {
    expect(host.querySelector("[data-delivery-line]")?.textContent).toContain("Not delivered");
    expect(host.querySelector("[data-unconfirmed-counter]")).toBeNull();
    expect(host.querySelector("[data-lost-counter]")?.textContent).toContain("Not delivered");
    expect(retried).toEqual([]);
    await press(host.querySelector("[data-send-again]"));
    expect(retried).toEqual([["fenced", undefined]]);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = prior;
  }
});

test("a message longer than its receipt's summary is read in full; until then the cut is marked", async () => {
  const words = `${"One sentence of a long report. ".repeat(30)}The last word is here.`;
  const summary = words.slice(0, 240);
  const answers: { [operationId: string]: string } = { long: words, other: `Another message. ${words}` };
  const asked: string[] = [];
  let release = () => {};
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const operationId = url.searchParams.get("operationId")!;
    if (url.searchParams.has("submissionId")) return Response.json({ operatorMessages: [] });
    asked.push(`${url.pathname} ${operationId} ${url.searchParams.get("text")}`);
    await opened;
    return Response.json({ texts: [{ operationId, text: answers[operationId] }] });
  }) as typeof fetch;
  const bubble = (id: string) => document.querySelector(`[data-unconfirmed-message='${id}'] [data-user-bubble]`)!;
  const { root } = await render(<Surface receipts={[unknown("short", 5), unknown("long", 10, { text: summary }), unknown("other", 20, { text: summary })]} />);
  try {
    expect(bubble("long").textContent).toContain(`${summary.trim()}…`);
    await act(async () => { release(); await Bun.sleep(20); });
    expect(bubble("long").textContent).toContain("The last word is here.");
    /* Unfolded: every word is on the screen, not behind a disclosure. */
    expect(bubble("long").querySelector("[data-closes-above]")!.getAttribute("aria-expanded")).toBe("true");
    /* Words that do not continue the receipt's own are another message's. */
    expect(bubble("other").textContent).not.toContain("Another message.");
    expect(asked.sort()).toEqual(["/api/runtime/delivery-progress long 1", "/api/runtime/delivery-progress other 1"]);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previous;
  }
});

test("the menu offers Retry, Discard in red and Copy; Retry asks for the original operation's check once", async () => {
  const retried: [string, string | undefined][] = [];
  const discarded: string[] = [];
  const { root } = await render(<Surface receipts={[unknown("only", 10)]}
    onRetry={(receipt, mode) => retried.push([receipt.operationId, mode])} onDiscard={(receipt) => discarded.push(receipt.operationId)} />);
  try {
    expect(items("only").map((item) => item.textContent)).toEqual([
      translate("en", "runtime.receipt.retry"), translate("en", "runtime.receipt.discard"), translate("en", "common.copy"),
    ]);
    expect(items("only")[1]!.className).toContain("text-danger");
    expect(items("only")[0]!.className).not.toContain("text-danger");
    await press(items("only")[0]);
    expect(retried).toEqual([["only", "uncertain"]]);
    await press(items("only")[1]);
    expect(discarded).toEqual(["only"]);
  } finally { await act(async () => root.unmount()); }
});

test("a message whose complete copy is retained is re-checked, never resent", async () => {
  const rechecked: string[] = [];
  const retried: string[] = [];
  const receipt = unknown("kept", 10);
  const { root } = await render(<Surface receipts={[receipt]} payloadRecoveryKeys={new Set([receipt.idempotencyKey])}
    onRetry={(r) => retried.push(r.operationId)} onRecheck={(r) => rechecked.push(r!.operationId)} onDiscard={() => {}} />);
  try {
    expect(items("kept")[0]!.textContent).toBe(translate("en", "composer.payloadRecheck"));
    await press(items("kept")[0]);
    expect(rechecked).toEqual(["kept"]);
    expect(retried).toEqual([]);
  } finally { await act(async () => root.unmount()); }
});

test("Discard is held while the message is being handed over, and says why", async () => {
  const discarded: string[] = [];
  const { root } = await render(<Surface receipts={[unknown("moving", 10, { status: "delivering" })]}
    onDiscard={(receipt) => discarded.push(receipt.operationId)} />);
  try {
    expect(indicator("moving")!.getAttribute("aria-label")).toBe(translate("en", "composer.deliveryChecking"));
    const discard = items("moving")[1]!;
    expect(discard.disabled).toBe(true);
    expect(discard.textContent).toContain(translate("en", "composer.deliveryDiscardHandover"));
    await press(discard);
    expect(discarded).toEqual([]);
  } finally { await act(async () => root.unmount()); }
});

test("while the composer cannot act, Retry and Discard are disabled and Copy stays", async () => {
  const { root } = await render(<Surface receipts={[unknown("busy", 10)]} actionsDisabled onDiscard={() => {}} />);
  try {
    expect(items("busy").map((item) => item.disabled)).toEqual([true, true, false]);
  } finally { await act(async () => root.unmount()); }
});

test("an injection and an unadmitted send without a retained copy are offered Copy alone", async () => {
  const { root } = await render(<Surface receipts={[
    unknown("inject", 10, { kind: "inject" }),
    unknown(`${UNCONFIRMED_RECEIPT_PREFIX}local`, 11),
  ]} onDiscard={() => {}} />);
  try {
    for (const id of ["inject", `${UNCONFIRMED_RECEIPT_PREFIX}local`]) {
      expect(items(id).map((item) => item.textContent)).toEqual([translate("en", "common.copy")]);
    }
  } finally { await act(async () => root.unmount()); }
});

test("on a phone the counter opens the oldest message's sheet at the document root, its first line pinned", async () => {
  phone = true;
  setLocale("uk");
  const { host, root } = await render(<Surface receipts={[unknown("third", 30), unknown("first", 10), unknown("second", 20)]} onDiscard={() => {}} />);
  try {
    expect(document.querySelector("[data-message-menu]")).toBeNull();
    await press(host.querySelector("[data-unconfirmed-counter]"));
    const sheet = menuOf("first")!;
    expect(sheet).not.toBeNull();
    expect(host.contains(sheet)).toBe(false);
    expect(document.querySelectorAll("[data-message-menu]")).toHaveLength(1);
    expect(document.querySelector("[data-message-excerpt]")!.textContent).toBe("Message first");
    expect(indicator("first")!.getAttribute("aria-expanded")).toBe("true");
    expect(indicator("second")!.getAttribute("aria-expanded")).toBe("false");
    expect(items("first").map((item) => item.textContent)).toEqual([
      translate("uk", "runtime.receipt.retry"), translate("uk", "runtime.receipt.discard"), translate("uk", "common.copy"),
    ]);
    /* An entry closes the sheet. */
    await press(items("first")[2]);
    expect(document.querySelector("[data-message-menu]")).toBeNull();
    /* The indicator opens its own message's sheet. */
    await press(indicator("second"));
    expect(menuOf("second")).not.toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("a Discard that did not take is said in its message's menu and turns the indicator red", async () => {
  const sentence = translate("en", "composer.deliveryDiscardFailed");
  const { root } = await render(<Surface receipts={[unknown("refused", 10)]} discardFailures={new Map([["refused", sentence]])} onDiscard={() => {}} />);
  try {
    expect(items("refused")[1]!.textContent).toContain(sentence);
    expect(indicator("refused")!.querySelector("[data-delivery-dot]")!.getAttribute("data-delivery-dot")).toBe("failed");
    expect(indicator("refused")!.innerHTML).toContain("text-danger");
  } finally { await act(async () => root.unmount()); }
});

test("a settled message leaves the feed and the count", async () => {
  const receipts = [unknown("a", 10), unknown("b", 20)];
  const { host, root, rerender } = await render(<Surface receipts={receipts} />);
  try {
    await rerender(<Surface receipts={[{ ...receipts[0]!, status: "delivered", resend: undefined, revision: 4 }, receipts[1]!]} />);
    expect([...host.querySelectorAll("[data-unconfirmed-message]")].map((row) => row.getAttribute("data-unconfirmed-message"))).toEqual(["b"]);
    expect(host.querySelector("[data-unconfirmed-counter]")!.textContent).toBe("1");
    await rerender(<Surface receipts={[{ ...receipts[1]!, reason: "delivery-discarded", revision: 4 }]} />);
    expect(host.querySelector("[data-unconfirmed-message]")).toBeNull();
    expect(host.querySelector("[data-unconfirmed-counter]")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("with no feed to paint them, the composer keeps listing them itself and counts none", async () => {
  const { host, root } = await render(<Surface feed={false} receipts={[unknown("alone", 10)]} onDiscard={() => {}} />);
  try {
    expect(host.querySelector("[data-unconfirmed-message]")).toBeNull();
    expect(host.querySelector("[data-unconfirmed-counter]")).toBeNull();
    expect(host.querySelector("[data-delivery-check-card]")).not.toBeNull();
    expect(host.querySelector("[data-receipts-chip]")).not.toBeNull();
  } finally { await act(async () => root.unmount()); }
});

/* Receipts cover every send to the conversation, a team member's included: a
   member's unconfirmed message is drawn under that member's name. */
test("a team member's unconfirmed message names that member, and the viewer's own names nobody", async () => {
  const { MessageProvenanceProvider, provenanceLookupFor } = await import("@/components/feed/messageProvenance");
  const peer = { memberId: "m_peer", name: "Member B", color: "teal", initials: "MB" } as const;
  const lookup = provenanceLookupFor({ senders: { "theirs-key": peer } }, []);
  const { host, root } = await render(<MessageProvenanceProvider value={lookup}>
    <Surface receipts={[unknown("theirs", 10), unknown("mine", 20)]} />
  </MessageProvenanceProvider>);
  try {
    const row = (id: string) => host.querySelector(`[data-unconfirmed-message='${id}']`)!;
    const sender = row("theirs").querySelector("[data-message-sender]");
    expect(sender?.getAttribute("data-message-sender")).toBe("m_peer");
    expect(sender?.textContent).toBe("Member B");
    expect(row("mine").querySelector("[data-message-sender]")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("a restored receipt loses its warning and count when the delivery read confirms it", async () => {
  const prior = globalThis.fetch;
  const receipt = unknown("restored", 4);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const params = new URL(String(input), "http://localhost").searchParams;
    return Response.json({ operatorMessages: [{
      operationId: params.get("operationId"), conversationId: params.get("conversationId"), submissionId: params.get("submissionId"),
      state: "confirmed", proof: "delivery-progress",
    }] });
  }) as typeof fetch;
  const { host, root } = await render(<Surface receipts={[receipt]} />);
  try {
    expect(host.querySelector("[data-user-bubble]")?.textContent).toContain("Message restored");
    expect(host.querySelector("[data-operator-delivery=confirmed]")).not.toBeNull();
    expect(host.querySelector("[data-unconfirmed-counter], [data-unconfirmed-indicator], [data-send-again]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = prior;
  }
});

for (const canonical of [false, true]) for (const verified of [false, true]) {
  test.each(["en", "uk"] as const)(`recovered handoff requires proof (canonical=${canonical}, verified=${verified}, %s)`, async locale => {
    setLocale(locale);
    const { OperatorMessageRow } = await import("./OperatorMessageRow");
    const prior = globalThis.fetch;
    const receipt = {
      ...unknown(`handoff-${locale}-${canonical}-${verified}`, 4),
      status: "delivered" as const, observationOrder: 1, reason: null, resend: "not-needed" as const,
      text: "Check this screenshot", redirectedTo: { conversationId: "conversation_next", operationId: "next" },
    };
    const reads: (string | null)[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const params = new URL(String(input), "http://localhost").searchParams;
      reads.push(params.get("operationId"));
      return Response.json({ operatorMessages: [{
        operationId: params.get("operationId"), conversationId: params.get("conversationId"), submissionId: params.get("submissionId"),
        ...(verified ? { state: "confirmed", proof: "claude-input", redirected: true } : { state: "unknown" }),
      }] });
    }) as typeof fetch;
    try {
      const { host, root } = await render(canonical
        ? <OperatorMessageRow conversationId={CONVERSATION} submissionId={receipt.idempotencyKey} restoredOperationId={receipt.operationId}
            entry={null} canonical={{ text: receipt.text }} at={Date.parse(receipt.at)} />
        : <Surface receipts={[receipt]} />);
      try {
        expect(reads).toEqual([receipt.operationId]);
        expect(host.textContent).toContain(receipt.text);
        expect(host.textContent?.includes(locale === "uk" ? "Передано новому оркестратору" : "Passed to the new orchestrator")).toBe(verified);
        expect(!!host.querySelector("[data-operator-delivery=confirmed]")).toBe(verified);
        expect(!!host.querySelector("[data-operator-delivery=unknown]")).toBe(!verified);
        expect(host.querySelector("[data-send-again], [data-unconfirmed-retry]")).toBeNull();
      } finally { await act(async () => root.unmount()); }
    } finally { globalThis.fetch = prior; }
  });
}
