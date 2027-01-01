/**
 * Issue #1213 — the composer says which wait this is.
 *
 * The operator saw one spinner for a delivery that took two seconds, one that
 * took twenty-one minutes and one that never arrived. These tests pin each of
 * those renderings, expanded and collapsed.
 *
 * Self-contained: the receipt stack is rendered directly, so nothing here mocks
 * a module, touches the runtime bus, or reads any state directory.
 *
 * Send-latency slice 3 changed WHEN this surface exists, not what it says. A
 * delivery that is merely moving no longer paints anything beside the
 * composer — the message's own row carries that, and
 * `conversation/OutboxBubbles.delivery.dom.test.tsx` pins each wait's wording
 * there. The stack is what the operator turns to once something needs a
 * decision, so the cases below that describe a still-moving delivery mount it
 * the way the operator meets it: with a settled failure already in the list.
 */
import { expect, test } from "bun:test";
import { act } from "react";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { translate } from "@/lib/i18n";

import type { RuntimeReceipt } from "./runtimeModel";

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
});

const { RuntimeComposerReceipts } = await import("@/components/ConversationComposer");
const { DELIVERY_UNCERTAIN_MS } = await import("./deliveryWait");
/** One label-unit past the bound. Derived from the bound so raising the bound
    cannot leave a stale minute count asserted next to it. */
const PAST_BOUND_MS = DELIVERY_UNCERTAIN_MS + 60_000;
const PAST_BOUND_MIN = Math.round(PAST_BOUND_MS / 60_000);

const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate("en", key, params);

const SUBMITTED_AT = "2026-08-27T10:00:00.000Z";
const at = (offsetMs: number) => Date.parse(SUBMITTED_AT) + offsetMs;

function receipt(overrides: Partial<RuntimeReceipt> = {}): RuntimeReceipt {
  return {
    operationId: "op-1213",
    idempotencyKey: "msg-1213",
    conversationId: "conversation_1213",
    kind: "send",
    status: "queued",
    text: "status of the merge queue",
    at: SUBMITTED_AT,
    admittedAt: SUBMITTED_AT,
    revision: 1,
    ...overrides,
  };
}

/** The host the operator was talking to: alive, and inside a turn. The composer
    may only describe a wait as a turn boundary on this evidence. */
const BUSY = { host: "hosted", turn: "running" } as const;

interface Mounted {
  host: HTMLElement;
  root: Root;
  status: () => string;
  cleanup: () => void;
}

function mount(node: React.ReactElement): Mounted {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => { root.render(node); });
  return {
    host,
    root,
    status: () => host.querySelector("[data-runtime-receipt-status]")?.textContent ?? "",
    cleanup: () => {
      act(() => { root.unmount(); });
      host.remove();
    },
  };
}

function open(host: HTMLElement): HTMLElement {
  const details = host.querySelector("details[data-runtime-receipt-stack]") as HTMLDetailsElement;
  act(() => { details.open = true; details.dispatchEvent(new dom.Event("toggle") as unknown as Event); });
  return host.querySelector("[data-runtime-receipt-details]") as HTMLElement;
}

const noop = () => {};

/**
 * An earlier message of this conversation that failed for good.
 *
 * Its only job is to be the decision that brings the stack onto the screen,
 * so the still-moving rows beside it can be read. Older than the subject and
 * carrying different text, so it groups separately and sorts below it.
 */
const DECIDED = receipt({
  operationId: "op-decided",
  idempotencyKey: "msg-decided",
  text: "an earlier message of this conversation",
  status: "failed",
  reason: "dead-host",
  at: new Date(at(-60_000)).toISOString(),
  admittedAt: new Date(at(-60_000)).toISOString(),
});

/** Every button on the row, by its label — the row carries no control of its
    own past the ones the failure rendering always had. */
const buttonLabels = (scope: HTMLElement): string[] =>
  [...scope.querySelectorAll("button")].map((button) => button.textContent ?? "");

test("#1213 an attempt on the wire reads as transmitting and keeps its live pulse", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "delivering" }), DECIDED]}
      nowMs={at(4_000)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-status")).toBe("delivering");
  expect(chip.getAttribute("data-receipt-wait")).toBe("handing-over");
  expect(chip.textContent).toContain(t("runtime.receipt.delivering"));
  expect(details.querySelector(".animate-pulse")).not.toBeNull();
  view.cleanup();
});

test("#1213 a hand-over still running past the bound names itself", () => {
  /* The delivery queue writes `delivering` BEFORE `host.send`, so this message
     may be in front of the agent already and the queue owes it an outcome.
     Calling it undelivered would be false; going on spinning silently for
     twenty minutes and more is what the operator complained about. */
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "delivering" }), DECIDED]}
      nowMs={at(PAST_BOUND_MS)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-wait")).toBe("handing-over");
  expect(chip.textContent).toContain(t("runtime.receipt.handingOverFor", {
    waited: t("runtime.receipt.waitedMin", { n: PAST_BOUND_MIN }),
  }));
  view.cleanup();
});

test("#1213 the composer's own unconfirmed row says so, and never claims a turn boundary", () => {
  /* `composer-unconfirmed:<key>` is the composer's local row for a send whose
     admission it never saw confirmed. «Waiting for the agent to finish its
     turn» would assert the very admission that is unknown. */
  const actions: string[] = [];
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ operationId: "composer-unconfirmed:msg-1213", status: "uncertain",
        admittedAt: undefined, reason: t("composer.deliveryUnconfirmed"), resend: "verify-first" })]}
      nowMs={at(PAST_BOUND_MS)}
      localRecoveryKeys={new Set(["msg-1213"])}
      onRetry={(receipt, mode) => actions.push(`retry:${receipt.idempotencyKey}:${mode}`)}
      onDiscard={receipt => actions.push(`discard:${receipt.idempotencyKey}`)}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  expect(details.querySelector('[role="status"]')?.textContent).toBe(t("composer.deliveryChecking"));
  expect(details.querySelector("[data-receipt-uncertain-why]")?.textContent).toBe(t("composer.deliveryCheckingDetail"));
  expect(details.textContent).not.toContain(t("runtime.receipt.awaitingTurnFor", {
    waited: t("runtime.receipt.waitedMin", { n: PAST_BOUND_MIN }),
  }));
  expect(details.querySelector(".animate-pulse")).toBeNull();
  details.querySelector<HTMLButtonElement>("[data-receipt-uncertain-retry]")!.click();
  details.querySelector<HTMLButtonElement>("[data-receipt-discard]")!.click();
  expect(actions).toEqual(["retry:msg-1213:uncertain", "discard:msg-1213"]);
  view.cleanup();
});

test("#1213 an admitted message waiting for a turn boundary says so, with the elapsed wait", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" }), DECIDED]}
      nowMs={at(4 * 60_000)}
      session={BUSY}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-wait")).toBe("awaiting-turn");
  expect(chip.textContent).toBe(t("runtime.receipt.awaitingTurnFor", {
    waited: t("runtime.receipt.waitedMin", { n: 4 }),
  }));
  /* The old rendering claimed transmission was under way. It is not: the
     message is journaled and parked until the agent's turn ends. */
  expect(chip.textContent).not.toContain(t("runtime.receipt.delivering"));
  expect(view.status()).toContain(t("runtime.receipt.awaitingTurnFor", {
    waited: t("runtime.receipt.waitedMin", { n: 4 }),
  }));
  view.cleanup();
});

test("a busy queue opens for a removable send alone and never offers to discard a peer's", () => {
  const view = mount(<RuntimeComposerReceipts
    receipts={[receipt({}), receipt({ operationId: "peer", idempotencyKey: "peer", text: "Other request" })]}
    session={BUSY} nowMs={at(60_000)} removable={new Set(["op-1213"])}
    onEdit={noop} onRetry={noop} onDiscard={noop} />);
  const details = open(view.host);
  expect(details.querySelector('[data-operation="op-1213"] [data-receipt-discard]')).not.toBeNull();
  expect(details.querySelector('[data-operation="peer"]')).not.toBeNull();
  expect(details.querySelector('[data-operation="peer"] [data-receipt-discard]')).toBeNull();
  view.cleanup();
});

test("#1213 a delivery unconfirmed past the bound is terminal and explains itself", () => {
  const actions: string[] = [];
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" })]}
      removable={new Set(["op-1213"])}
      nowMs={at(PAST_BOUND_MS)}
      session={BUSY}
      onRetry={(_receipt, mode) => actions.push(`retry:${mode}`)}
      onEdit={noop}
      onDiscard={() => actions.push("discard")}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;

  expect(chip.getAttribute("data-receipt-wait")).toBe("uncertain");
  /* Says it was not delivered, and how long it waited. */
  expect(chip.textContent).toContain(t("runtime.receipt.unconfirmed", {
    waited: t("runtime.receipt.waitedMin", { n: PAST_BOUND_MIN }),
  }));
  /* Says why, and that sending it again is the only thing that moves it. */
  expect(details.querySelector("[data-receipt-uncertain-why]")?.textContent)
    .toBe(t("runtime.receipt.unconfirmedWhy"));
  /* Nothing on this row implies the message is still moving. */
  expect(details.querySelector(".animate-pulse")).toBeNull();
  expect(details.querySelector(".animate-spin")).toBeNull();
  const retry = details.querySelector("[data-receipt-uncertain-retry]") as HTMLButtonElement;
  const discard = details.querySelector("[data-receipt-discard]") as HTMLButtonElement;
  expect(buttonLabels(details)).toContain(t("runtime.receipt.retry"));
  expect(buttonLabels(details)).toContain(t("runtime.receipt.discard"));
  retry.click();
  discard.click();
  expect(actions).toEqual(["retry:uncertain", "discard"]);
  view.cleanup();
});

test("#1226 a settled unknown-fate receipt keeps the explicit same-identity retry action", () => {
  const actions: string[] = [];
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({
        status: "failed",
        reason: "delivery outcome is unverified",
        resend: "verify-first",
      })]}
      onRetry={(_receipt, mode) => actions.push(`retry:${mode}`)}
      onEdit={noop}
      onDiscard={() => actions.push("discard")}
    />,
  );
  const details = open(view.host);
  const retry = [...details.querySelectorAll("button")]
    .find((button) => button.textContent === t("runtime.receipt.retry")) as HTMLButtonElement;
  const discard = details.querySelector("[data-receipt-discard]") as HTMLButtonElement;
  retry.click();
  discard.click();
  expect(actions).toEqual(["retry:uncertain", "discard"]);
  view.cleanup();
});

test("#1213 the collapsed summary already reads differently for a delivery that is not coming", () => {
  /* Collapsed is the default, and it is the surface the operator photographed:
     the same warning badge and the same spinner for a message arriving in two
     seconds and for one that never arrives. */
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" })]}
      nowMs={at(PAST_BOUND_MS)}
      session={BUSY}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const summary = view.host.querySelector("summary")!;
  expect(summary.querySelector("[data-receipt-problem-count]")).not.toBeNull();
  expect(summary.querySelector("[data-receipt-pending-count]")).toBeNull();
  expect(summary.textContent).toContain(t("runtime.receipt.problemCount", { count: 1 }));
  expect(view.host.querySelector(".animate-spin")).toBeNull();

  /* Inside the bound the same receipt is ordinary latency — and since
     send-latency slice 3 ordinary latency paints nothing here at all. The
     message's own row carries its one progress affordance; a second count
     beside the composer was the duplicate status surface this removes. */
  const healthy = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" })]}
      nowMs={at(2 * 60_000)}
      session={BUSY}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  expect(healthy.host.querySelector("[data-runtime-receipt-stack]")).toBeNull();
  expect(healthy.host.querySelector("[data-receipt-pending-count]")).toBeNull();
  healthy.cleanup();
  view.cleanup();
});

test("#1213 a delivery that never had a host says the window is gone in its terminal row too", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" })]}
      nowMs={at(PAST_BOUND_MS)}
      session={{ host: "dead", turn: "unknown" }}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  /* The cause survives into the terminal row: telling the operator the agent
     "stayed inside a turn" when nothing was hosting the conversation at all
     sends them to look at the wrong thing. */
  expect(details.querySelector("[data-receipt-uncertain-why]")?.textContent)
    .toBe(t("runtime.receipt.unconfirmedWhyHost"));
  view.cleanup();
});

test("#1213 a delivery that lands late supersedes its own uncertain rendering", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "delivered", revision: 2 })]}
      nowMs={at(PAST_BOUND_MS)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  /* A resolved delivery renders no chrome at all — the feed bubble is the
     receipt. A success that arrives past the bound must not leave an
     "unconfirmed" row behind it. */
  expect(view.host.querySelector("[data-runtime-receipt-stack]")).toBeNull();
  view.cleanup();
});

test("#1213 a genuinely failed delivery keeps its existing failure rendering and retry", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "failed", reason: "dead-host" })]}
      nowMs={at(30_000)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-status")).toBe("failed");
  expect(chip.getAttribute("data-receipt-wait")).toBeNull();
  expect(buttonLabels(details)).toContain(t("runtime.receipt.retry"));
  view.cleanup();
});

test("#1213 a delivery stranded by a dead host says the window is gone", () => {
  /* The deployment-rollback population: every structured host is terminated at
     once and each in-flight send is left `queued` with nothing hosting the
     conversation. The host's own axis is the authority — a message already
     `queued` when its host died keeps whatever reason it had, because the
     journal returns a same-status transition untouched, so the turn axis this
     row still carries must not win. */
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" }), DECIDED]}
      nowMs={at(3 * 60_000)}
      session={{ host: "dead", turn: "running" }}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-wait")).toBe("awaiting-host");
  expect(chip.textContent).toBe(t("runtime.receipt.awaitingHostFor", {
    waited: t("runtime.receipt.waitedMin", { n: 3 }),
  }));
  expect(chip.textContent).not.toContain(t("runtime.receipt.awaitingTurnFor", {
    waited: t("runtime.receipt.waitedMin", { n: 3 }),
  }));
  expect(details.querySelector(".animate-pulse")).toBeNull();
  view.cleanup();
});

test("#1213 the row measures the wait from the admission stamp the queue never rewrites", () => {
  /* The delivery queue bounces a parked send `delivering`→`queued` on every
     auto-retry, and the journal rewrites the receipt's `at` on each transition.
     Reading `at` restarts the clock every time: the elapsed label under-reports
     and the uncertain bound is never crossed, so the row that owns nothing goes
     on spinning — the exact defect this issue is about. */
  const bounced = receipt({
    status: "queued",
    admittedAt: SUBMITTED_AT,
    /* Rewritten twenty seconds ago by the latest bounce. */
    at: new Date(at(DELIVERY_UNCERTAIN_MS + 40_000)).toISOString(),
  });
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[bounced]}
      nowMs={at(PAST_BOUND_MS)}
      session={BUSY}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-wait")).toBe("uncertain");
  expect(chip.textContent).toContain(t("runtime.receipt.unconfirmed", {
    waited: t("runtime.receipt.waitedMin", { n: PAST_BOUND_MIN }),
  }));
  view.cleanup();
});

test("#1213 a parked message with no host behind it says it is waiting, without inventing a turn", () => {
  /* No structured session reached this surface, so nothing here knows whether
     a turn is running. The journal keeps a same-status transition as a no-op
     and the queue's dead-host branch writes a raw engine error, so the
     receipt's reason cannot answer it either — and «waiting for the agent to
     finish its turn» over a conversation nothing is hosting sends the operator
     to look at the wrong thing. */
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" }), DECIDED]}
      nowMs={at(3 * 60_000)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.getAttribute("data-receipt-wait")).toBe("awaiting-handover");
  expect(chip.textContent).toBe(t("runtime.receipt.awaitingHandoverFor", {
    waited: t("runtime.receipt.waitedMin", { n: 3 }),
  }));
  expect(chip.textContent).not.toContain(t("runtime.receipt.awaitingTurnFor", {
    waited: t("runtime.receipt.waitedMin", { n: 3 }),
  }));
  view.cleanup();
});

test("#1213 an unexplained wait carries an unexplained cause into its terminal row", () => {
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" })]}
      nowMs={at(PAST_BOUND_MS)}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  expect(details.querySelector("[data-receipt-uncertain-why]")?.textContent)
    .toBe(t("runtime.receipt.unconfirmedWhyUnknown"));
  view.cleanup();
});

test("incident 2026-10-06: the stack names the wait the delivery queue recorded, its attempt and its next check", () => {
  const recorded = {
    operationId: "op-1213",
    conversationId: "conversation_1213",
    originalKey: "msg-1213",
    kind: "send",
    waitReason: "interrupt-reconciling" as const,
    detail: "no host evidence it arrived; interrupting the running turn again",
    attempt: 3,
    admittedAt: SUBMITTED_AT,
    phaseSince: new Date(at(40_000)).toISOString(),
    lastProgressAt: new Date(at(40_000)).toISOString(),
    deadlineAt: null,
    deadlinePolicy: null,
    nextWakeAt: new Date(at(41_000)).toISOString(),
    stalledSince: null,
    wakeLostAt: null,
    executorId: "executor",
    terminal: null,
    updatedAt: new Date(at(40_000)).toISOString(),
  };
  const view = mount(
    <RuntimeComposerReceipts
      receipts={[receipt({ status: "queued" }), DECIDED]}
      nowMs={at(40_500)}
      session={BUSY}
      progress={new Map([["op-1213", recorded]])}
      onRetry={noop}
      onEdit={noop}
    />,
  );
  const details = open(view.host);
  const chip = details.querySelector("[data-receipt-status]")!;
  expect(chip.textContent).toContain(t("delivery.wait.interrupt-reconciling"));
  expect(chip.textContent).toContain(t("delivery.wait.attempt", { n: 3 }));
  expect(chip.textContent).toContain(t("delivery.wait.nextCheck", { in: t("runtime.receipt.waitedSec", { n: 1 }) }));
  view.cleanup();
});
