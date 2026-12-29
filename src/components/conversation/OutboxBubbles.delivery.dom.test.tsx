/**
 * Issue #1213 — the delivery evidence the operator can reach.
 *
 * The report's screenshot was this surface: an optimistic user bubble reading
 * «Delivering» with a spinner, for a message parked behind a turn that never
 * ended. It said the same word for a delivery that landed in twelve seconds,
 * one that landed in twenty-one minutes, and one that never landed.
 *
 * Send-latency slice 3 kept every distinction this issue won and moved it off
 * the resting row: the message itself reads one stable sentence while it is
 * unconfirmed, and the wait's own words — which turn, which host, how long —
 * are the evidence under its progress affordance, reachable by hover or by
 * opening it. So the assertions below read `transport()`, and `status()` is
 * the one sentence the operator reads without asking.
 *
 * What must NOT appear on a resting admitted row: a control. The row is the
 * composer's local mirror and owns no journal operation. `retryOutbox` refuses
 * anything but a failed entry, and `cancelOutbox` deletes the local row while
 * the server keeps holding the message — so a Retry or an X on an admitted row
 * is a button that lies.
 */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { act } from "react";

import { installActEnv } from "@/test-helpers/actEnv";
import { type TFunction, translate } from "@/lib/i18n";
import { artifactContentUrl } from "@/components/preview/artifactResource";

const translator = (locale: "en" | "uk"): TFunction => (key, params) => translate(locale, key, params);

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event,
});

const { OutboxBubblesView } = await import("@/components/conversation/OutboxBubbles");
const { outboxReceiptPatch } = await import("@/components/conversation/outbox");
type ReceiptStatus = Parameters<typeof outboxReceiptPatch>[1];
const { DELIVERY_UNCERTAIN_MS } = await import("@/components/runtime/deliveryWait");
/** One label-unit past the bound. Derived from the bound so raising the bound
    cannot leave a stale minute count asserted next to it. */
const PAST_BOUND_MS = DELIVERY_UNCERTAIN_MS + 60_000;
const PAST_BOUND_MIN = Math.round(PAST_BOUND_MS / 60_000);
type Entry = Parameters<typeof OutboxBubblesView>[0]["entries"][number];
type Session = NonNullable<Parameters<typeof OutboxBubblesView>[0]["session"]>;

/** The host the operator was talking to: alive, and inside a turn. The bubble
    may only name a turn boundary on the host's own evidence. */
const BUSY: Session = { host: "hosted", turn: "running" };

const SUBMITTED_AT = 1_772_000_000_000;

function entry(overrides: Partial<Entry>): Entry {
  return {
    id: "key-1213",
    text: "status of the merge queue",
    images: 0,
    at: SUBMITTED_AT,
    state: "delivering",
    ...overrides,
  } as Entry;
}

async function render(node: React.ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => createRoot(host).render(node));
  return host;
}

/** The one sentence on the resting row: three states, never the transport's. */
const status = (host: HTMLElement) => host.querySelector("[data-outbox-status]")?.textContent ?? "";
/** The transport evidence, as the affordance publishes it for hover and as its
    disclosure renders it. */
const transport = (host: HTMLElement) =>
  host.querySelector("[data-outbox-progress]")?.getAttribute("title") ?? "";
/** The same evidence after the operator opens the affordance — the assertion
    that hover and disclosure can never drift apart. */
async function disclosed(host: HTMLElement): Promise<string> {
  const toggle = host.querySelector<HTMLButtonElement>("[data-outbox-progress]");
  if (!toggle) return "";
  await act(async () => toggle.click());
  return host.querySelector("[data-outbox-transport]")?.textContent ?? "";
}
const phase = (host: HTMLElement) => host.querySelector("[data-outbox-entry]")?.getAttribute("data-outbox-wait");
const rowPhase = (host: HTMLElement) => host.querySelector("[data-outbox-entry]")?.getAttribute("data-message-row");

let checked = 0;

async function bubble(
  overrides: Partial<Entry>,
  nowMs: number,
  locale: "en" | "uk" = "en",
  session: Session | null = BUSY,
) {
  document.body.replaceChildren();
  checked = 0;
  return render(
    <OutboxBubblesView
      entries={[entry(overrides)]}
      t={translator(locale)}
      nowMs={nowMs}
      onCancel={() => {}}
      onRetry={() => {}}
      /* Production wires this to a re-read of the runtime under the message's
         own operation; here it only has to be reachable. */
      onCheck={() => { checked += 1; }}
      session={session}
    />,
  );
}

test.each(["match", "foreign", "different opening"])("a confirmed receipt loads full text only for its own operation and summary (%s)", async mode => {
  const operationId = "cold-" + mode.replace(" ", "-");
  const summary = "a".repeat(240);
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async input => {
    requests.push(String(input));
    return Response.json({ texts: [{
      operationId: mode === "foreign" ? "other" : operationId,
      text: (mode === "different opening" ? "other" : summary) + " complete",
    }] });
  }) as typeof fetch;
  try {
    const host = await bubble({ operationId, receiptSummary: true, text: summary, state: "delivered" }, SUBMITTED_AT);
    expect(requests).toEqual([`/api/runtime/delivery-progress?operationId=${operationId}&text=1`]);
    expect(host.querySelector("[data-user-bubble]")?.textContent).toContain(summary + (mode === "match" ? " complete" : "…"));
    expect(host.querySelector("[data-outbox-retry]")).toBeNull();
  } finally { globalThis.fetch = original; }
});

test("#1213 an attempt on the wire keeps the wording it always had, as evidence", async () => {
  const host = await bubble({}, SUBMITTED_AT + 4_000);
  expect(phase(host)).toBe("handing-over");
  expect(rowPhase(host)).toBe("pending");
  expect(transport(host)).toBe(translate("en", "outbox.delivering"));
  /* Hover and disclosure are the same sentence, never two versions of it. */
  expect(await disclosed(host)).toBe(translate("en", "outbox.delivering"));
  /* And the row itself says the one thing that is true of every unconfirmed
     delivery, so it does not change as the transport does. */
  expect(status(host)).toBe(translate("en", "outbox.awaitingConfirmation"));
  expect(host.querySelector(".animate-spin")).not.toBeNull();
});

test("#1213 a message parked at a turn boundary says which wait it is in, and its age", async () => {
  for (const locale of ["en", "uk"] as const) {
    const host = await bubble({ awaitingTurn: true }, SUBMITTED_AT + 4 * 60_000, locale);
    expect(phase(host)).toBe("awaiting-turn");
    expect(transport(host)).toBe(translate(locale, "runtime.receipt.awaitingTurnFor", {
      waited: translate(locale, "runtime.receipt.waitedMin", { n: 4 }),
    }));
    /* The lie the operator reported: nothing is being transmitted. The word is
       not in the evidence, and the row does not claim it either. */
    expect(host.textContent).not.toContain(translate(locale, "outbox.delivering"));
    expect(status(host)).toBe(translate(locale, "outbox.awaitingConfirmation"));
  }
});

test("unconfirmed rows stop spinning and copy the original words without sending", async () => {
  const { OperatorMessageRow } = await import("./OperatorMessageRow");
  const local = entry({ deliveryUncertain: true, text: "keep  both spaces" });
  const host = document.createElement("div");
  const root = createRoot(host);
  const checks: string[] = [];
  const sends: string[] = [];
  const actions = {
    onCheck: (row: Entry) => { checks.push(row.id); },
    onCancel() {},
    onRetry: (id: string) => { sends.push(id); },
  };
  const clipboard = navigator.clipboard;
  const previous = clipboard.writeText;
  const copied: string[] = [];
  clipboard.writeText = async text => { copied.push(text); };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ operatorMessages: [] })) as unknown as typeof fetch;
  try {
    for (const projected of [false, true]) {
      await act(async () => root.render(projected
        ? <OperatorMessageRow conversationId="conversation_copy" entry={local} submissionId={local.id} actions={actions} />
        : <OutboxBubblesView entries={[local]} nowMs={SUBMITTED_AT} t={translator("en")} {...actions} />));
      expect(host.querySelector(".animate-spin, [data-outbox-retry]")).toBeNull();
      // The projected row keeps Copy in the delivery menu beside Check status.
      await act(async () => host.querySelector<HTMLButtonElement>(projected ? "[data-message-copy]" : "button[aria-label]")!.click());
      expect(copied.at(-1)).toBe(local.text);
      if (!projected) await disclosed(host);
      await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-check]")!.click());
    }
    expect(copied).toEqual([local.text, local.text]);
    expect(checks).toEqual([local.id, local.id]);
    expect(sends).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    clipboard.writeText = previous;
    globalThis.fetch = original;
  }
});

test("past the bound the message stays unconfirmed — never 'not sent' — and offers Check status", async () => {
  for (const locale of ["en", "uk"] as const) {
    const host = await bubble({ awaitingTurn: true }, SUBMITTED_AT + PAST_BOUND_MS, locale);
    expect(phase(host)).toBe("uncertain");
    /* The evidence keeps the whole sentence, with the age that earned it. */
    expect(transport(host)).toBe(translate(locale, "runtime.receipt.unconfirmed", {
      waited: translate(locale, "runtime.receipt.waitedMin", { n: PAST_BOUND_MIN }),
    }));
    /* A transport timeout is not proof the message was not sent, so the row
       stays pending confirmation and never becomes a failure. */
    expect(rowPhase(host)).toBe("pending");
    expect(status(host)).toBe(translate(locale, "outbox.awaitingConfirmation"));
    expect(host.querySelector("[data-outbox-failure]")).toBeNull();
    /* And the one thing that can settle it is offered under the disclosure,
       against the original identity — never a second send. */
    await disclosed(host);
    const check = host.querySelector<HTMLButtonElement>("[data-outbox-check]");
    expect(check).not.toBeNull();
    expect(host.querySelector("[data-outbox-retry]")).toBeNull();
    await act(async () => check!.click());
    expect(checked).toBe(1);
  }
});

test("a deploy-stale local failure waits for its operation, then hides resend on delivery", async () => {
  const pending = await bubble({ state: "failed", operationId: "operation-restart",
    error: "runtime host is unavailable" }, SUBMITTED_AT + 60_000, "uk");
  expect(rowPhase(pending)).toBe("pending");
  expect(pending.querySelector("[data-outbox-failure], [data-outbox-retry], [data-outbox-operation-retry]")).toBeNull();

  const delivered = await bubble({ state: "failed", operationId: "operation-restart",
    deliveryReceipt: { operationId: "operation-restart", idempotencyKey: "key-1213",
      conversationId: "conv", kind: "send", status: "delivered", at: new Date(SUBMITTED_AT + 30_000).toISOString(), revision: 1 },
  }, SUBMITTED_AT + 60_000, "uk");
  expect(rowPhase(delivered)).toBe("confirmed");
  expect(delivered.querySelector("[data-outbox-failure], [data-outbox-retry], [data-outbox-operation-retry]")).toBeNull();
});

test("a failed operation shows resend only while a handler can carry it", async () => {
  const failed = entry({ state: "failed", operationId: "operation-failed", deliveryReceipt: {
    operationId: "operation-failed", idempotencyKey: "key-1213", conversationId: "conv",
    kind: "send", status: "failed", resend: "safe", reason: "host failed before delivery",
    at: new Date(SUBMITTED_AT + 30_000).toISOString(), revision: 1,
  } });
  const withoutHandler = await render(<OutboxBubblesView entries={[failed]} t={translator("uk")}
    nowMs={SUBMITTED_AT + 60_000} onCancel={() => {}} onRetry={() => {}} />);
  expect(withoutHandler.querySelector("[data-outbox-operation-retry]")).toBeNull();
  let retries = 0;
  const withHandler = await render(<OutboxBubblesView entries={[failed]} t={translator("uk")}
    nowMs={SUBMITTED_AT + 60_000} onCancel={() => {}} onRetry={() => {}}
    onRetryOperation={() => { retries += 1; }} />);
  const button = withHandler.querySelector<HTMLButtonElement>("[data-outbox-operation-retry]");
  expect(button?.textContent).toBe(translate("uk", "outbox.action.retry"));
  await act(async () => button!.click());
  expect(retries).toBe(1);
});

/**
 * Replay the composer's own receipt→bubble projection over a receipt sequence
 * and render what the operator is looking at after each one.
 *
 * The projection is the real one ({@link outboxReceiptPatch}); only the store
 * and the effect that calls it are stood in for here, so the wording asserted
 * below is the wording the composer produces.
 */
async function drive(statuses: readonly ReceiptStatus[], nowMs: number) {
  let projected: Partial<Entry> = {};
  const seen: { transport: string; status: string; phase: string | null | undefined }[] = [];
  for (const receiptStatus of statuses) {
    const patch = outboxReceiptPatch(entry(projected), receiptStatus);
    if (patch) projected = { ...projected, ...patch };
    const host = await bubble(projected, nowMs);
    seen.push({ transport: transport(host), status: status(host), phase: phase(host) });
  }
  return seen;
}

test("#1213 a send parked at a turn boundary stops reading as an attempt on the wire", async () => {
  /* The defect the operator photographed, at its root: `pending`, `queued`,
     `delivering` and `applying` all project to ONE `delivering` bubble state, so
     a reconciliation guard that compares state alone never sees the delivery
     queue park this send behind a turn — and the bubble keeps the spinner and
     the bare word «Delivering» for as long as the turn runs. */
  const nowMs = SUBMITTED_AT + 4 * 60_000;
  const [onWire, parked] = await drive(["delivering", "queued"], nowMs);
  expect(onWire!.phase).toBe("handing-over");
  expect(onWire!.transport).toBe(translate("en", "outbox.delivering"));
  expect(parked!.phase).toBe("awaiting-turn");
  expect(parked!.transport).toBe(translate("en", "runtime.receipt.awaitingTurnFor", {
    waited: translate("en", "runtime.receipt.waitedMin", { n: 4 }),
  }));
});

test("#1213 a send taken off the park and put on the wire stops claiming a turn boundary", async () => {
  /* The same guard in the other direction: the queue reaches the turn boundary
     and moves the send `queued`→`delivering`, and the bubble would go on saying
     the agent is mid-turn while the message is genuinely being handed over. */
  const nowMs = SUBMITTED_AT + 4 * 60_000;
  const [, handingOver] = await drive(["queued", "delivering"], nowMs);
  expect(handingOver!.phase).toBe("handing-over");
  expect(handingOver!.transport).toBe(translate("en", "outbox.delivering"));
});

test("#1213 an admission the request path never confirmed leaves the bubble alone", async () => {
  /* `pending`, `applying` and `uncertain` prove nothing about a hand-over, so
     none of them may write a turn boundary onto the bubble — that flag is a
     claim about where the message IS. */
  for (const status of ["pending", "applying"] as const) {
    expect(outboxReceiptPatch({ state: "delivering" }, status)).toBeNull();
    expect(outboxReceiptPatch({ state: "delivering", awaitingTurn: true }, status)).toBeNull();
  }
});

test("#1213 no admitted bubble offers a control that cannot act on the message", async () => {
  /* Both of these would be lies: `retryOutbox` ignores a `delivering` entry,
     and `cancelOutbox` drops the bubble while the server still holds the send
     — the operator would believe a message was withdrawn that later arrives. */
  for (const nowMs of [SUBMITTED_AT + 4_000, SUBMITTED_AT + PAST_BOUND_MS]) {
    const host = await bubble({ awaitingTurn: true }, nowMs);
    expect(host.querySelector("[data-outbox-retry]")).toBeNull();
    expect(host.querySelector("[data-outbox-cancel]")).toBeNull();
  }
});

test("a queued message can still be taken back, and a failure gets exactly one action", async () => {
  const queued = await bubble({ state: "queued" }, SUBMITTED_AT + DELIVERY_UNCERTAIN_MS);
  /* Never handed to the server at all — taking it back is honest. It is one
     tap behind the affordance so the resting row stays the message itself. */
  expect(queued.querySelector("[data-outbox-cancel='key-1213']")).toBeNull();
  await disclosed(queued);
  expect(queued.querySelector("[data-outbox-cancel='key-1213']")).not.toBeNull();

  /* A proven failure is the one state that adds anything to the row: a reason
     in the interface language and ONE action, never a retry beside a cancel
     beside a status word. */
  const failed = await bubble({ state: "failed", error: "pane is gone" }, SUBMITTED_AT + 60_000);
  expect(rowPhase(failed)).toBe("failed");
  expect(status(failed)).toBe(translate("en", "outbox.failure.generic"));
  expect(failed.querySelectorAll("[data-outbox-retry], [data-outbox-cancel], [data-outbox-check], [data-outbox-clear]")).toHaveLength(1);
  expect(failed.querySelector("[data-outbox-retry='key-1213']")).not.toBeNull();
  /* The raw sentence is not thrown away: it is one tap behind the reason. */
  const reason = failed.querySelector<HTMLButtonElement>("[data-outbox-reason]")!;
  expect(failed.textContent).not.toContain("pane is gone");
  await act(async () => reason.click());
  expect(failed.querySelector("[data-outbox-raw]")?.textContent).toBe("pane is gone");
});

test("#1213 a delivery stranded by a host that went away is not called a turn boundary", async () => {
  /* The rollback population: a deployment terminates every structured host and
     each parked message stays exactly where it was. The bubble reads the same
     host axis the composer does, so it says the window is gone instead of
     naming a turn on an agent that is not there. */
  const host = await bubble(
    { awaitingTurn: true },
    SUBMITTED_AT + 3 * 60_000,
    "en",
    { host: "dead", turn: "running" },
  );
  expect(phase(host)).toBe("awaiting-host");
  expect(transport(host)).toBe(translate("en", "runtime.receipt.awaitingHostFor", {
    waited: translate("en", "runtime.receipt.waitedMin", { n: 3 }),
  }));
  expect(transport(host)).not.toContain(translate("en", "runtime.receipt.awaitingTurnFor", {
    waited: translate("en", "runtime.receipt.waitedMin", { n: 3 }),
  }));
});

test("#1213 with no host behind the feed the bubble says it is waiting without naming a turn", async () => {
  /* A legacy surface with nothing structured behind it knows only that the
     message was admitted. Claiming a turn there is an invention, and the same
     invention would become the explanation on the terminal row. */
  const host = await bubble({ awaitingTurn: true }, SUBMITTED_AT + 3 * 60_000, "en", null);
  expect(phase(host)).toBe("awaiting-handover");
  expect(transport(host)).toBe(translate("en", "runtime.receipt.awaitingHandoverFor", {
    waited: translate("en", "runtime.receipt.waitedMin", { n: 3 }),
  }));
});

test("#1224 a bubble for a document-only submission names its attachment instead of rendering blank", async () => {
  /* An attachment-only message has no text of its own, and the count came from
     the images alone — so the operator's document appeared as an empty bubble
     with a status chip under it. */
  const host = await bubble({ text: "", images: 0, files: 1 }, SUBMITTED_AT + 1_000);
  expect(host.textContent).toContain(translate("en", "composer.attachmentsCount", { count: 1 }));

  /* An images-only submission keeps the wording it always had. */
  const images = await bubble({ text: "", images: 2 }, SUBMITTED_AT + 1_000);
  expect(images.textContent).toContain(translate("en", "composer.imagesCount", { count: 2 }));
});

test("a converted long message shows its file chip and retains the original retry text", async () => {
  const original = "я".repeat(30_000);
  const text = "The full message is attached as message.txt. Read the file in full before responding.\n/inbox/files/fixture/message.txt";
  const host = await bubble({ text: original, state: "delivered", textAttachment: {
    name: "message.txt", path: "/inbox/files/fixture/message.txt", text,
  } }, SUBMITTED_AT + 1_000);
  expect(host.querySelector("[data-text-attachment]")?.textContent).toContain("message.txt");
  expect(host.textContent).not.toContain(original);
});

test("the transcript's converted marker survives a following image path", async () => {
  const text = "The full message is attached as message-2.txt. Read the file in full before responding.\n/inbox/files/fixture/notes.log\n/inbox/files/fixture/message-2.txt\n/inbox/image.png";
  const host = await bubble({ text, state: "delivered", images: 1 }, SUBMITTED_AT + 1_000);
  expect(host.querySelector("[data-text-attachment]")?.textContent).toContain("message-2.txt");
});

test("a converted message shows its chip for Windows drive and UNC inbox paths", async () => {
  const slash = String.fromCharCode(92);
  for (const pointer of [
    ["C:", "inbox", "files", "message.txt"].join(slash),
    slash.repeat(2) + ["files.example", "inbox", "message.txt"].join(slash),
  ]) {
    const text = `The full message is attached as message.txt. Read the file in full before responding.\n${pointer}`;
    const host = await bubble({ text, state: "delivered" }, SUBMITTED_AT + 1_000);
    const chip = host.querySelector("[data-text-attachment]");
    expect(chip?.textContent).toContain("message.txt");
    expect(chip?.getAttribute("href")).toBe(artifactContentUrl(pointer));
  }
});

test("a converted message keeps the operator's own count beside the file chip, counting no file twice", async () => {
  for (const counts of [{ files: 3, images: 0 }, { files: 0, images: 3 }]) {
    const paths = [
      ...Array.from({ length: counts.files }, (_, n) => `/inbox/files/fixture/notes-${n}.log`),
      "/inbox/files/fixture/message.txt",
    ];
    const text = ["The full message is attached as message.txt. Read the file in full before responding.",
      "The message begins: Привіт, це початок довгого експорту", ...paths].join("\n");
    const host = await bubble({ text: "я".repeat(30_000), state: "delivered", ...counts,
      textAttachment: { name: "message.txt", path: paths.at(-1)!, text } }, SUBMITTED_AT + 1_000);
    const label = counts.files
      ? translate("en", "composer.attachmentsCount", { count: 3 }) : translate("en", "composer.imagesCount", { count: 3 });
    expect(host.textContent).toContain(label);
    expect(host.textContent).not.toContain(translate("en", "composer.attachmentsCount", { count: 4 }));
    expect(host.querySelector("[data-text-attachment]")?.textContent).toContain("message.txt");
    expect(host.querySelectorAll("[data-text-attachment]")).toHaveLength(1);
  }
});

test("a converted message shows the operator's opening words, never a bare counter", async () => {
  const marker = ["The full message is attached as message.txt. Read the file in full before responding.",
    "The message begins: Привіт, це початок довгого експорту", "/inbox/files/fixture/notes.log", "/inbox/files/fixture/message.txt"].join("\n");
  /* A transcript row on another device: no outbox entry, only the marker. */
  const host = await bubble({ text: marker, state: "delivered" }, SUBMITTED_AT + 1_000);
  expect(host.querySelector("[data-text-excerpt]")?.textContent).toBe("Привіт, це початок довгого експорту");
  expect(host.textContent).toContain(translate("en", "composer.attachmentsCount", { count: 1 }));
  expect(host.querySelector("[data-text-attachment] svg")).not.toBeNull();
  expect(host.querySelector("[data-text-attachment]")?.textContent?.trim()).toBe("message.txt");
  expect(host.textContent).not.toContain("📎");
  expect(host.textContent).not.toContain("The full message is attached");
});

test("a plain conversion has the excerpt and the chip and no counter", async () => {
  const marker = ["The full message is attached as message.txt. Read the file in full before responding.",
    "The message begins: Привіт", "/inbox/files/fixture/message.txt"].join("\n");
  const host = await bubble({ text: marker, state: "delivered" }, SUBMITTED_AT + 1_000);
  expect(host.querySelector("[data-text-excerpt]")?.textContent).toBe("Привіт");
  expect(host.textContent).not.toContain("attachment");
});

/**
 * Sending into a host that is gone.
 *
 * The operator presses Send once and the Viewer raises the agent on the way to
 * delivering. The bubble is the message's one delivery state, so it has to walk
 * that sequence out loud — and the two host phases are not the same fact:
 * «nothing is hosting this» and «it is starting again» call for different
 * decisions, and only the second is progress. Both are read from the
 * conversation's own host axis, never inferred from the fact that a send was
 * made.
 */
const GONE: Session = { host: "unhosted", turn: "unknown" };
const RESUMING: Session = { host: "recovering", turn: "unknown" };

test("a send into a gone host walks queued → resuming host → delivering → delivered", async () => {
  for (const locale of ["en", "uk"] as const) {
    /* Queued: the operator's press landed in the local queue, nothing has been
       handed over yet. */
    let host = await bubble({ state: "queued" }, SUBMITTED_AT + 2_000, locale, GONE);
    expect(transport(host)).toBe(translate(locale, "outbox.queued"));
    const resting = status(host);

    /* Admitted while the conversation still has no host. A server-held
       admission with no receipt yet used to flatten this into a bare "held";
       the host axis knows more than that and the bubble now says it. */
    host = await bubble({ state: "delivering", acceptedHeld: true }, SUBMITTED_AT + 60_000, locale, GONE);
    expect(phase(host)).toBe("awaiting-host");
    expect(transport(host)).toBe(translate(locale, "runtime.receipt.awaitingHostFor", {
      waited: translate(locale, "runtime.receipt.waitedMin", { n: 1 }),
    }));
    expect(status(host)).toBe(resting);

    /* The send's own recovery is under way: progress, and it reads and spins
       like progress rather than sitting in the red "nothing is hosting" state. */
    host = await bubble({ state: "delivering", acceptedHeld: true }, SUBMITTED_AT + 60_000, locale, RESUMING);
    expect(phase(host)).toBe("resuming-host");
    expect(transport(host)).toBe(translate(locale, "runtime.receipt.resumingHostFor", {
      waited: translate(locale, "runtime.receipt.waitedMin", { n: 1 }),
    }));
    expect(status(host)).toBe(resting);
    expect(host.querySelector(".animate-spin")).not.toBeNull();

    /* The host came back and the message is being put in front of the agent. */
    host = await bubble({ state: "delivering" }, SUBMITTED_AT + 4_000, locale, { host: "hosted", turn: "idle" });
    expect(transport(host)).toBe(translate(locale, "outbox.delivering"));
    expect(status(host)).toBe(resting);

    /* Arrival is the only visible change in the whole walk: the affordance
       goes, and the row is already the message's final form. */
    host = await bubble({ state: "delivered" }, SUBMITTED_AT + 8_000, locale, { host: "hosted", turn: "idle" });
    expect(rowPhase(host)).toBe("confirmed");
    expect(host.querySelector("[data-outbox-progress]")).toBeNull();
    expect(host.querySelector("[data-outbox-failure]")).toBeNull();
  }
});

test("a resume that failed reads in the interface language, keeps the raw reason and offers one retry", async () => {
  /* The server retries a contended resume on its own doubling backoff and only
     then settles the operation failed, carrying the reason it failed for. That
     sentence is English prose written by the runtime, and the operator
     photographed it inside a Ukrainian interface. The row reads a sentence in
     the interface language; the raw one stays one tap away, because it names
     the attempt count a report needs. One same-key retry, as before. */
  const reason = "structured host recovery failed after 12 contended attempts: account is busy";
  let retried = 0;
  document.body.replaceChildren();
  const host = await render(
    <OutboxBubblesView
      entries={[entry({ state: "failed", error: reason })]}
      t={translator("en")}
      nowMs={SUBMITTED_AT + 120_000}
      onCancel={() => {}}
      onRetry={() => { retried += 1; }}
      session={GONE}
    />,
  );
  expect(status(host)).toBe(translate("en", "outbox.failure.hostBusy"));
  expect(status(host)).not.toBe(translate("en", "outbox.failed"));
  expect(host.innerHTML).not.toContain(reason);
  const retry = host.querySelector("[data-outbox-retry='key-1213']") as HTMLButtonElement;
  expect(retry).toBeTruthy();
  await act(async () => retry.click());
  expect(retried).toBe(1);
});

test("the same failure reads in Ukrainian, with the runtime's English sentence behind it", async () => {
  /* The exact defect the operator reported: raw English internal text inside
     the Ukrainian interface. */
  const reason = "structured host recovery failed after 12 contended attempts: account is busy";
  document.body.replaceChildren();
  const host = await render(
    <OutboxBubblesView
      entries={[entry({ state: "failed", error: reason })]}
      t={translator("uk")}
      nowMs={SUBMITTED_AT + 120_000}
      onCancel={() => {}}
      onRetry={() => {}}
      session={GONE}
    />,
  );
  expect(status(host)).toBe(translate("uk", "outbox.failure.hostBusy"));
  const reasonButton = host.querySelector<HTMLButtonElement>("[data-outbox-reason]")!;
  expect(reasonButton.textContent).not.toContain("account is busy");
  await act(async () => reasonButton.click());
  expect(host.querySelector("[data-outbox-raw]")?.textContent).toBe(reason);
});

test("a hand-over the queue recorded as stalled says so under the message at rest, once, in both languages", async () => {
  const { resetDeliveryProgressPollerForTests } = await import("@/hooks/useDeliveryProgress");
  const at = (ms: number) => new Date(SUBMITTED_AT + ms).toISOString();
  const record = {
    operationId: "operation-stalled", conversationId: "conversation_stalled", originalKey: "key-1213", kind: "send",
    waitReason: "dispatching" as const, detail: null, attempt: 1, admittedAt: at(0), phaseSince: at(0),
    lastProgressAt: at(0), deadlineAt: null, deadlinePolicy: null, nextWakeAt: null, stalledSince: null,
    wakeLostAt: null, executorId: "executor", terminal: null, updatedAt: at(0),
  };
  const stalledLine = (host: HTMLElement) => host.querySelector("[data-outbox-stalled-status]")?.textContent ?? null;
  try {
    for (const locale of ["en", "uk"] as const) {
      /* Moving: the spinner and nothing under the bubble. */
      await act(async () => resetDeliveryProgressPollerForTests(new Map([[record.operationId, record]]), SUBMITTED_AT + 2_000));
      const host = await bubble({ operationId: record.operationId }, SUBMITTED_AT + 2_000, locale);
      expect(stalledLine(host)).toBeNull();

      /* The queue marks the stall; the next read shows it with no hover or click. */
      await act(async () => resetDeliveryProgressPollerForTests(
        new Map([[record.operationId, { ...record, stalledSince: at(4_000), updatedAt: at(4_000) }]]), SUBMITTED_AT + 6_000));
      expect(stalledLine(host)).toBe(translate(locale, "delivery.stalled.status", {
        duration: translate(locale, "runtime.receipt.waitedSec", { n: 6 }),
        reason: translate(locale, "delivery.wait.dispatching"),
      }));
      expect(host.querySelector("[data-outbox-detail]")).toBeNull();
      expect(host.querySelectorAll("[data-outbox-stalled]").length).toBe(1);
      expect(status(host)).toBe(translate(locale, "outbox.awaitingConfirmation"));

      /* Opened, the disclosure carries the record and the resting line steps
         aside: the stall is written in one place at a time. */
      expect(await disclosed(host)).toContain(translate(locale, "delivery.wait.dispatching"));
      expect(stalledLine(host)).toBeNull();

      /* Progress clears it. */
      await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-progress]")!.click());
      await act(async () => resetDeliveryProgressPollerForTests(
        new Map([[record.operationId, { ...record, lastProgressAt: at(7_000), updatedAt: at(7_000) }]]), SUBMITTED_AT + 7_000));
      expect(stalledLine(host)).toBeNull();
    }
  } finally {
    await act(async () => resetDeliveryProgressPollerForTests());
  }
});

test("a restart refused for Telegram says its one sentence once, and the disclosure repeats nothing", async () => {
  /* The queue's sentence is on the row and the send route's differently
     wrapped copy of it is on the receipt. The operator read the cause twice in
     the runtime's English inside a Ukrainian interface. */
  const queued = "structured host recovery failed: telegram MCP connector is not connected at launch";
  const routed = "conversation host was reclaimed; automatic resume did not establish a deliverable host: telegram MCP connector is not connected at launch";
  for (const lang of ["en", "uk"] as const) {
    document.body.replaceChildren();
    const host = await render(
      <OutboxBubblesView
        entries={[entry({
          state: "failed",
          error: queued,
          deliveryReceipt: {
            operationId: "op-telegram", idempotencyKey: "key-1213", conversationId: "conversation_1213", kind: "send",
            status: "failed", reason: routed, at: new Date(SUBMITTED_AT).toISOString(), revision: 2,
          },
        })]}
        t={translator(lang)}
        nowMs={SUBMITTED_AT + 120_000}
        onCancel={() => {}}
        onRetry={() => {}}
        onRetryOperation={() => {}}
        session={GONE}
      />,
    );
    const sentence = translate(lang, "outbox.failure.telegramOff");
    expect(status(host)).toBe(sentence);
    const reasonButton = host.querySelector<HTMLButtonElement>("[data-outbox-reason]")!;
    expect(reasonButton.getAttribute("title")).toBeNull();
    await act(async () => reasonButton.click());
    expect(host.querySelector("[data-outbox-detail]")).not.toBeNull();
    expect(host.querySelector("[data-outbox-raw]")).toBeNull();
    expect(host.querySelector("[data-outbox-transport]")).toBeNull();
    expect(host.textContent!.split(sentence)).toHaveLength(2);
    expect(host.textContent).not.toMatch(/MCP|connector|reclaimed/);
  }
});

test("a raw sentence the receipt repeats behind another wrapper is printed once", async () => {
  const cause = "the engine closed the stream";
  document.body.replaceChildren();
  const host = await render(
    <OutboxBubblesView
      entries={[entry({
        state: "failed",
        error: cause,
        deliveryReceipt: {
          operationId: "op-wrapped", idempotencyKey: "key-1213", conversationId: "conversation_1213", kind: "send",
          status: "failed", reason: `delivery stopped: ${cause}`, at: new Date(SUBMITTED_AT).toISOString(), revision: 2,
        },
      })]}
      t={translator("en")}
      nowMs={SUBMITTED_AT + 120_000}
      onCancel={() => {}}
      onRetry={() => {}}
      onRetryOperation={() => {}}
      session={GONE}
    />,
  );
  await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-reason]")!.click());
  expect(host.querySelector("[data-outbox-raw]")?.textContent).toBe(`delivery stopped: ${cause}`);
  expect(host.querySelector("[data-outbox-transport]")).toBeNull();
  expect(host.querySelector("[data-outbox-detail]")!.textContent!.split(cause)).toHaveLength(2);
});


test.each([false, true])("archive message rows retain evidence without delivery actions (uncertain: %s)", async uncertain => {
  const { ConversationMessageRow } = await import("./OutboxBubbles");
  let effects = 0;
  const action = () => { effects++; };
  const host = await render(<ConversationMessageRow readOnly entry={entry(uncertain
    ? { state: "delivering", operationId: "retained-operation", deliveryUncertain: true }
    : { state: "failed", error: "Retained refusal" })} t={translator("en")} nowMs={SUBMITTED_AT + PAST_BOUND_MS}
    actions={{ onRetry: action, onCancel: action, onClear: action, onEdit: action, onCheck: action, onDiscard: action }} />);
  expect(host.textContent).toContain("status of the merge queue");
  await disclosed(host);
  expect(host.querySelector("[data-outbox-retry], [data-outbox-edit], [data-outbox-check], [data-outbox-cancel], [data-outbox-clear], [data-outbox-discard]")).toBeNull();
  expect(effects).toBe(0);
});

test("operator delivery evidence follows adoption and a late check only reads the original submission", async () => {
  const { OperatorMessageRow } = await import("./OperatorMessageRow");
  const original = globalThis.fetch;
  const methods: string[] = [];
  const conversationId = "conversation_panel", submissionId = "key-1213";
  let reading: object = { state: "unknown" };
  const host = document.createElement("div");
  const root = createRoot(host);
  const local = entry({ state: "failed", operationId: "panel", deliveryReceipt: {
    operationId: "panel", idempotencyKey: submissionId, conversationId, kind: "send", status: "failed",
    resend: "safe", at: new Date(SUBMITTED_AT).toISOString(), revision: 1,
  } });
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    methods.push([init?.method ?? "GET", url.searchParams.get("submissionId")].join(" "));
    return Response.json({ operatorMessages: [{ conversationId, submissionId, operationId: url.searchParams.get("operationId") ?? undefined, ...reading }] });
  }) as typeof fetch;
  let interrupts = 0;
  const actions = { onCancel() {}, onRetry() {}, onRetryOperation() {}, async onInterruptQueue() { interrupts++; } };
  /* Adoption keeps the submission beside its record, as the feed binds it;
     the submission's send time is what places it in the queue. */
  const draw = (canonical: boolean) => act(async () => root.render(<OperatorMessageRow conversationId={conversationId}
    entry={local} submissionId={submissionId} actions={actions}
    canonical={canonical ? { text: local.text } : null} />));
  try {
    await draw(false);
    expect(host.querySelector("[data-outbox-operation-retry]")).toBeNull();
    reading = { state: "lost", proof: "rejected" };
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-check]")!.click());
    expect(host.querySelector("[data-outbox-operation-retry]")).not.toBeNull();
    const node = host.querySelector("[data-message-row]");
    reading = { state: "accepted", wait: "awaiting-turn" };
    await draw(true);
    expect(host.querySelector("[data-message-row]")).toBe(node);
    expect(host.querySelector("[data-operator-delivery=accepted]")).not.toBeNull();
    /* A wait for the turn reads as a queue, in words beside the time. */
    expect(host.querySelector("[data-waiting-turn]")!.textContent).toBe(
      `${host.querySelector("[data-waiting-turn] time")!.textContent} · Waiting for the current turn to finish`);
    expect(host.querySelector("[data-waiting-turn] svg")).toBeNull();
    expect(host.querySelector("[data-outbox-status]")?.closest(".sr-only")).not.toBeNull();
    const interrupt = () => host.querySelector<HTMLButtonElement>("[data-outbox-interrupt]")!;
    await act(async () => interrupt().click());
    expect(interrupts).toBe(1);
    reading = { state: "confirmed", proof: "claude-input" };
    await act(async () => interrupt().click());
    expect(interrupts).toBe(1);
    expect(interrupt()).toBeNull();
    reading = { state: "unknown" };
    await draw(false);
    reading = { state: "confirmed", proof: "claude-input" };
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-check]")!.click());
    expect(host.querySelectorAll("[data-operator-delivery=confirmed]")).toHaveLength(1);
    expect(host.querySelector("[data-delivery-evidence]")?.textContent).toContain("Claude");
    expect(host.querySelector("[data-outbox-check], [data-outbox-operation-retry]")).toBeNull();
    expect(methods).toEqual(Array(9).fill("GET key-1213"));
  } finally { await act(async () => root.unmount()); globalThis.fetch = original; }
});

/* The queue hands the next turn to the oldest waiting message, so «interrupt
   and send» is offered there only: on a later message it would release an
   earlier one, and a second press would stop that message's own turn. */
test("only the oldest waiting message offers the interrupt, and pressing it interrupts once", async () => {
  const { OperatorMessageRow } = await import("./OperatorMessageRow");
  const original = globalThis.fetch;
  const conversationId = "conversation_queue_head";
  const states: Record<string, object> = { "key-first": { state: "accepted", wait: "awaiting-turn" }, "key-second": { state: "accepted", wait: "awaiting-turn" } };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const keys = url.searchParams.getAll("submissionId"), operations = url.searchParams.getAll("operationId");
    return Response.json({ operatorMessages: keys.map((submissionId, index) => ({ conversationId, submissionId,
      operationId: operations[index], ...states[submissionId] })) });
  }) as typeof fetch;
  let interrupts = 0;
  const actions = { onCancel() {}, onRetry() {}, onRetryOperation() {}, async onInterruptQueue() { interrupts++; } };
  const queued = (id: string, at: number) => entry({ id, at, operationId: `${id}-op`, deliveryReceipt: {
    operationId: `${id}-op`, idempotencyKey: id, conversationId, kind: "send", status: "queued",
    resend: "not-needed", at: new Date(at).toISOString(), revision: 1,
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  /* The later message is drawn first, so order on screen cannot decide it. */
  const rows = [queued("key-second", SUBMITTED_AT + 1_000), queued("key-first", SUBMITTED_AT)];
  const offered = () => [...host.querySelectorAll("[data-outbox-interrupt]")].map(button => button.getAttribute("data-outbox-interrupt"));
  try {
    await act(async () => root.render(<>{rows.map(row => <OperatorMessageRow key={row.id} conversationId={conversationId}
      submissionId={row.id} entry={row} canonical={null} actions={actions} />)}</>));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelectorAll("[data-waiting-turn]")).toHaveLength(2);
    expect(offered()).toEqual(["key-first"]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-interrupt=key-first]")!.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(interrupts).toBe(1);
    /* The turn the interrupt ended handed itself to the first message. */
    states["key-first"] = { state: "confirmed", proof: "claude-input" };
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-interrupt=key-first]")?.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(interrupts).toBe(1);
    expect(offered()).toEqual(["key-second"]);
  } finally { await act(async () => root.unmount()); host.remove(); globalThis.fetch = original; }
});

test("a revision change keeps the last reported state drawn until the new answer arrives", async () => {
  const { OperatorMessageRow } = await import("./OperatorMessageRow");
  const original = globalThis.fetch;
  const conversationId = "conversation_revision", submissionId = "key-revision";
  const pending: Array<(value: object) => void> = [];
  globalThis.fetch = ((input: RequestInfo | URL) => new Promise<Response>(resolve => pending.push(value => resolve(Response.json({ operatorMessages: [{
    conversationId, submissionId, operationId: new URL(String(input), "http://localhost").searchParams.get("operationId") ?? undefined, ...value,
  }] }))))) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const local = entry({ id: submissionId, operationId: "revision", deliveryReceipt: {
    operationId: "revision", idempotencyKey: submissionId, conversationId, kind: "send", status: "queued",
    resend: "not-needed", at: new Date(SUBMITTED_AT).toISOString(), revision: 1,
  } });
  const actions = { onCancel() {}, onRetry() {}, onRetryOperation() {} };
  const draw = (next: { canonical?: boolean; revision?: number }) => act(async () => root.render(<OperatorMessageRow
    conversationId={conversationId} submissionId={submissionId} actions={actions}
    entry={next.canonical ? null : { ...local, deliveryReceipt: { ...local.deliveryReceipt!, revision: next.revision ?? 1 } }}
    canonical={next.canonical ? { text: local.text } : null} />));
  const state = () => host.querySelector("[data-operator-delivery]")?.getAttribute("data-operator-delivery");
  // Every value the attribute held, including ones replaced within one task.
  const seen: Array<string | null | undefined> = [];
  const observer = new dom.MutationObserver(records => {
    for (const record of records) {
      if (record.type === "attributes") seen.push(record.oldValue, (record.target as unknown as Element).getAttribute("data-operator-delivery"));
      for (const node of record.addedNodes) {
        const element = node as unknown as Element;
        if (typeof element.querySelectorAll !== "function") continue;
        for (const row of [element, ...element.querySelectorAll("[data-operator-delivery]")])
          if (row.hasAttribute?.("data-operator-delivery")) seen.push(row.getAttribute("data-operator-delivery"));
      }
    }
  });
  try {
    await draw({});
    await act(async () => pending.shift()!({ state: "accepted", wait: "awaiting-turn" }));
    expect(state()).toBe("accepted");
    observer.observe(host as unknown as Parameters<typeof observer.observe>[0], { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["data-operator-delivery"] });

    // A newer receipt revision re-reads the message and keeps «accepted» meanwhile.
    await draw({ revision: 2 });
    expect(pending).toHaveLength(1);
    expect(state()).toBe("accepted");
    expect(host.querySelector("[data-outbox-check]")).toBeNull();
    await act(async () => pending.shift()!({ state: "accepted" }));

    // Adoption: the canonical row arrives, its check is still pending.
    await draw({ canonical: true });
    expect(pending).toHaveLength(1);
    expect(state()).toBe("accepted");
    expect(host.querySelector("[data-outbox-check]")).toBeNull();
    await act(async () => pending.shift()!({ state: "confirmed", proof: "codex-rollout" }));
    expect(state()).toBe("confirmed");
    expect(seen).toContain("confirmed");
    expect(seen.filter(value => value !== "accepted" && value !== "confirmed")).toEqual([]);
  } finally {
    observer.disconnect();
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("a team member's failed message names that member, and its retry stays on the original key", async () => {
  const { OperatorMessageRow } = await import("./OperatorMessageRow");
  const { MessageProvenanceProvider, provenanceLookupFor } = await import("@/components/feed/messageProvenance");
  const original = globalThis.fetch;
  const conversationId = "conversation_peer", submissionId = "key-peer";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    return Response.json({ operatorMessages: [{ conversationId, submissionId, operationId: url.searchParams.get("operationId") ?? undefined,
      state: "lost", proof: "journal-fence" }] });
  }) as typeof fetch;
  const peer = { memberId: "m_peer", name: "Member B", color: "teal", initials: "MB" } as const;
  const lookup = provenanceLookupFor({ senders: { [submissionId]: peer } }, []);
  const retried: string[] = [];
  const failed = entry({ id: submissionId, state: "failed", operationId: "peer-op", deliveryReceipt: {
    operationId: "peer-op", idempotencyKey: submissionId, conversationId, kind: "send", status: "failed",
    resend: "safe", at: new Date(SUBMITTED_AT).toISOString(), revision: 2,
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MessageProvenanceProvider value={lookup}>
      <OperatorMessageRow conversationId={conversationId} submissionId={submissionId} entry={failed} canonical={null}
        actions={{ onCancel() {}, onRetry() {}, onRetryOperation(e) { retried.push(`${e.id}:${messageRowOperationIdOf(e)}`); } }} />
    </MessageProvenanceProvider>));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector("[data-operator-delivery=lost]")).not.toBeNull();
    const sender = host.querySelector("[data-message-sender]");
    expect(sender?.getAttribute("data-message-sender")).toBe("m_peer");
    expect(sender?.textContent).toBe("Member B");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outbox-operation-retry]")!.click());
    expect(retried).toEqual(["key-peer:peer-op"]);
  } finally { await act(async () => root.unmount()); host.remove(); globalThis.fetch = original; }
});

function messageRowOperationIdOf(value: { operationId?: string; deliveryReceipt?: { operationId: string } }) {
  return value.operationId ?? value.deliveryReceipt?.operationId ?? null;
}
