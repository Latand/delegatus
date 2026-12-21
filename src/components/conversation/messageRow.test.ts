/**
 * The three states a sent message is ever in (send-latency slice 3).
 *
 * The vocabulary the operator used to read — accepted, queued, delivering,
 * held, recovering, delivered — is transport bookkeeping. This pins the
 * collapse: which of those become "waiting for confirmation", which prove
 * arrival, which are a failure that needs a decision, and what each failure
 * reads as in both interface languages.
 */
import { expect, test } from "bun:test";

import { type MessageKey, type TFunction, translate } from "@/lib/i18n";

import { evidenceRepeats, messageRowModel } from "./messageRow";
import type { OutboxEntry } from "./outbox";

const t = (locale: "en" | "uk"): TFunction => (key, params) => translate(locale, key, params);
const AT = 1_772_400_000_000;

const entry = (overrides: Partial<OutboxEntry>): OutboxEntry =>
  ({ id: "key", text: "status of the merge queue", images: 0, at: AT, state: "queued", ...overrides }) as OutboxEntry;

test("every transport state on the way in is one pending row", () => {
  const pending: Partial<OutboxEntry>[] = [
    { state: "queued" },
    { state: "delivering" },
    { state: "delivering", awaitingTurn: true },
    { state: "delivering", acceptedHeld: true },
    { state: "delivering", heldForSwitch: true },
    { state: "delivering", deliveryUncertain: true },
    /* The composer's own local row for an admission it never saw confirmed is
       written `failed`; it is still not a message that was not sent. */
    { state: "failed", deliveryUncertain: true },
  ];
  for (const overrides of pending) {
    const row = messageRowModel(t("en"), entry(overrides), { nowMs: AT + 30_000 });
    expect(row.phase).toBe("pending");
    expect(row.status).toBe(translate("en", "outbox.awaitingConfirmation"));
    expect(row.failure).toBeNull();
  }
});

test("arrival is the only confirmation, and a failure is the only decision", () => {
  expect(messageRowModel(t("en"), entry({ state: "delivered" }), { nowMs: AT }).phase).toBe("confirmed");
  const failed = messageRowModel(t("en"), entry({ state: "failed", error: "pane is gone" }), { nowMs: AT });
  expect(failed.phase).toBe("failed");
  expect(failed.failure).toEqual({
    reason: translate("en", "outbox.failure.generic"),
    detail: "pane is gone",
    selfExplaining: false,
    action: "retry",
  });
});

test("a Telegram refusal reads as one sentence with its action, whatever wrapper the runtime put in front of it", () => {
  /* The two delivery paths wrap one cause differently. Both read the same
     sentence in the interface language, and no raw sentence stands beside it. */
  const wrappers = [
    "structured host recovery failed: telegram MCP connector is not connected at launch",
    "conversation host was reclaimed; automatic resume did not establish a deliverable host: telegram MCP connector is not connected at launch",
    "structured host recovery failed: Telegram is not connected, so an agent that needs the Telegram tool cannot start. Reconnect Telegram, or start the agent without it.",
  ];
  for (const lang of ["en", "uk"] as const) {
    for (const error of wrappers) {
      const failed = messageRowModel(t(lang), entry({ state: "failed", error }), { nowMs: AT });
      expect(failed.failure).toMatchObject({
        reason: translate(lang, "outbox.failure.telegramOff"),
        detail: null,
        selfExplaining: true,
      });
    }
    for (const error of [
      "structured host recovery failed: telegram MCP grant was revoked before launch",
      "structured host recovery failed: telegram MCP orchestrator seat is no longer active",
    ]) {
      expect(messageRowModel(t(lang), entry({ state: "failed", error }), { nowMs: AT }).failure).toMatchObject({
        reason: translate(lang, "outbox.failure.telegramWithdrawn"),
        detail: null,
        selfExplaining: true,
      });
    }
  }
  for (const lang of ["en", "uk"] as const) {
    expect(messageRowModel(t(lang), entry({ state: "failed",
      error: "structured host recovery failed: telegram MCP account definition conflicts with operator connector" }), { nowMs: AT }).failure).toMatchObject({
      reason: translate(lang, "outbox.failure.telegramNameTaken"),
      detail: null,
      selfExplaining: true,
    });
  }
  for (const key of ["outbox.failure.telegramOff", "outbox.failure.telegramWithdrawn", "outbox.failure.telegramNameTaken"] as const) {
    for (const lang of ["en", "uk"] as const) expect(translate(lang, key)).not.toMatch(/MCP|connector|send_message|_/i);
  }
});

test("one evidence line is not printed again behind a different wrapper", () => {
  expect(evidenceRepeats("account is busy", "structured host recovery failed: Account  is busy")).toBe(true);
  expect(evidenceRepeats("structured host recovery failed: account is busy", "account is busy")).toBe(false);
  expect(evidenceRepeats(null, "account is busy")).toBe(false);
});

test("the known failures read in the interface language, with the raw sentence kept", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["structured host recovery failed after 12 contended attempts: account is busy", "outbox.failure.hostBusy"],
    ["structured recovery runtime host restart failed", "outbox.failure.hostRecovery"],
    ["account is busy", "outbox.failure.accountBusy"],
    ["Your access token could not be refreshed; please log out and sign in again", "outbox.failure.signInExpired"],
    ["this conversation is not resumable", "outbox.failure.notResumable"],
    ["structured spawn runtime host is unavailable", "outbox.failure.hostGone"],
  ];
  for (const [raw, key] of cases) {
    for (const locale of ["en", "uk"] as const) {
      const row = messageRowModel(t(locale), entry({ state: "failed", error: raw }), { nowMs: AT });
      expect(row.failure?.reason).toBe(translate(locale, key as Parameters<typeof translate>[1]));
      /* The runtime's own sentence is never thrown away — it names attempt
         counts and provider wording a report needs — it is one tap behind. */
      expect(row.failure?.detail).toBe(raw);
    }
  }
  /* And no raw English survives into the Ukrainian reading. */
  const uk = messageRowModel(t("uk"), entry({ state: "failed", error: "structured host recovery failed after 12 contended attempts: account is busy" }), { nowMs: AT });
  expect(uk.failure?.reason).not.toContain("account is busy");
});

test("the one action follows what can actually be done to the message", () => {
  const action = (overrides: Partial<OutboxEntry>) =>
    messageRowModel(t("en"), entry({ state: "failed", error: "nope", ...overrides }), { nowMs: AT }).failure?.action;
  expect(action({})).toBe("retry");
  /* Bytes that no longer exist cannot be replayed from here. */
  expect(action({ needsReattach: true })).toBe("return");
  /* The bytes are the server's now, so the replay is the server's too: the
     journal starts the admitted operation's next attempt from its own recorded
     request. Same message, same key, nothing composed here. */
  /* A local error with an admitted operation is still awaiting its durable
     verdict; Retry would race the original send across a host restart. */
  const awaiting = messageRowModel(t("en"), entry({ state: "failed", originalOperationOnly: true,
    operationId: "operation-1" }), { nowMs: AT });
  expect(awaiting.phase).toBe("pending");
  expect(awaiting.recovery).toBe("check");
  expect(awaiting.failure).toBeNull();
  const arrived = messageRowModel(t("en"), entry({ state: "failed", operationId: "operation-1",
    deliveryReceipt: { operationId: "operation-1", idempotencyKey: "key", conversationId: "conversation_x",
      kind: "send", status: "delivered" } as OutboxEntry["deliveryReceipt"] }), { nowMs: AT });
  expect(arrived.phase).toBe("confirmed");
  expect(arrived.failure).toBeNull();
  expect(action({ originalOperationOnly: true, operationId: "operation-1", deliveryReceipt: {
    operationId: "operation-1", idempotencyKey: "key", conversationId: "conversation_x",
    kind: "send", status: "failed", resend: "safe",
  } as OutboxEntry["deliveryReceipt"] })).toBe("retry-operation");
  /* Unless the operator already ended it — that decision is not replayed. */
  expect(action({ originalOperationOnly: true, operationId: "operation-1",
    deliveryReceipt: { reason: "delivery-discarded", status: "failed", operationId: "operation-1" } as OutboxEntry["deliveryReceipt"] })).toBe("check");
  /* A discard was the operator's own decision; replaying it would undo it. */
  expect(action({ deliveryReceipt: { reason: "delivery-discarded", status: "failed", operationId: "operation-2" } as OutboxEntry["deliveryReceipt"] })).toBe("check");
});

test("an unconfirmed delivery is asked about under its own key, never re-sent", () => {
  /* An operation exists: ask the server again under it. */
  const addressable = messageRowModel(t("en"), entry({ state: "delivering", deliveryUncertain: true, operationId: "operation-1" }), { nowMs: AT });
  expect(addressable.recovery).toBe("check");
  /* And with no operation id it is the SAME offer, which is the whole point
     (round-3 P1). The row's own id is the idempotency key the admission was
     made under, so there is always something to ask about. Offering the words
     back to the composer here is what let one message be admitted twice: the
     row went, the composer minted a second key, and the server held both. */
  const stranded = messageRowModel(t("en"), entry({ state: "delivering", deliveryUncertain: true }), { nowMs: AT });
  expect(stranded.recovery).toBe("check");
  expect(stranded.phase).toBe("pending");
  expect(stranded.cancellable).toBe(false);
  /* A delivery still in flight is not offered a recovery at all. */
  expect(messageRowModel(t("en"), entry({ state: "delivering" }), { nowMs: AT }).recovery).toBeNull();
});

test("the transport's own words survive as the row's evidence", () => {
  /* Demoted, never deleted: this is what the disclosure shows. */
  const parked = messageRowModel(t("en"), entry({ state: "delivering", awaitingTurn: true }), {
    nowMs: AT + 4 * 60_000,
    session: { host: "hosted", turn: "running" },
  });
  expect(parked.transport).toBe(translate("en", "runtime.receipt.awaitingTurnFor", {
    waited: translate("en", "runtime.receipt.waitedMin", { n: 4 }),
  }));
  expect(parked.wait).toBe("awaiting-turn");
  const switched = messageRowModel(t("en"), entry({ state: "delivering" }), {
    nowMs: AT + 1_000,
    switchHold: { label: "Account B" },
  });
  expect(switched.transport).toBe(translate("en", "outbox.heldForSwitch", { label: "Account B" }));
});

test("an unknown outcome authorizes nothing, whatever identity it carries", () => {
  /* The defect this pins (round-4 P2): an uncertain receipt that happened to
     carry an operation id opened the journal's own retry under the row's
     disclosure, and clicking it re-armed another attempt of a message that may
     already be in the engine. The lookup is the whole offer. */
  const receipt = (extra: Record<string, unknown> = {}) => ({
    operationId: "operation-unknown",
    idempotencyKey: "key",
    conversationId: "conversation_x",
    kind: "send",
    status: "uncertain",
    resend: "verify-first",
    reason: "recipient evidence unavailable",
    ...extra,
  }) as OutboxEntry["deliveryReceipt"];
  const unknowns: Partial<OutboxEntry>[] = [
    /* With an operation id on the entry itself. */
    { state: "delivering", deliveryUncertain: true, operationId: "operation-unknown" },
    /* With one only on the receipt the stream projected onto it. */
    { state: "delivering", deliveryUncertain: true, deliveryReceipt: receipt() },
    /* With both, and the local row written `failed` by a request that died. */
    { state: "failed", deliveryUncertain: true, operationId: "operation-unknown", deliveryReceipt: receipt() },
    /* And with neither — the admission whose response never named one. */
    { state: "delivering", deliveryUncertain: true },
  ];
  for (const overrides of unknowns) {
    for (const locale of ["en", "uk"] as const) {
      const row = messageRowModel(t(locale), entry(overrides), { nowMs: AT + 90_000 });
      expect(row.phase).toBe("pending");
      expect(row.recovery).toBe("check");
      expect(row.discardable).toBe(false);
      expect(row.cancellable).toBe(false);
      expect(row.failure).toBeNull();
    }
  }
});

test("only a proven failure may replay the admitted operation", () => {
  /* The other side of the same rule: once the outcome IS established, the row
     offers the journal's own next attempt as its ONE primary action — and the
     server's `safe` resend is what proved the original never executed. */
  const safe = messageRowModel(t("en"), entry({
    state: "failed",
    originalOperationOnly: true,
    operationId: "operation-proven",
    error: "structured host recovery failed after 12 contended attempts: account is busy",
    deliveryReceipt: {
      operationId: "operation-proven", idempotencyKey: "key", conversationId: "conversation_x",
      kind: "send", status: "failed", resend: "safe",
    } as OutboxEntry["deliveryReceipt"],
  }), { nowMs: AT + 90_000 });
  expect(safe.phase).toBe("failed");
  expect(safe.failure?.action).toBe("retry-operation");
  /* Never twice: the disclosure does not repeat the row's own action, and a
     terminal safe failure has nothing left to end. */
  expect(safe.discardable).toBe(false);
  /* An unresolved admitted operation behind a proven failure keeps the end-it
     control, which is a decision about a delivery whose failure IS known. */
  const unresolved = messageRowModel(t("en"), entry({
    state: "failed",
    operationId: "operation-open",
    error: "account is busy",
    deliveryReceipt: {
      operationId: "operation-open", idempotencyKey: "key", conversationId: "conversation_x",
      kind: "send", status: "failed",
    } as OutboxEntry["deliveryReceipt"],
  }), { nowMs: AT + 90_000 });
  expect(unresolved.discardable).toBe(true);
});

/* Context rows (composer context mode, spec §5.4). */
const contextEntry = (overrides: Partial<OutboxEntry>): OutboxEntry =>
  entry({ intent: "context", state: "delivering", contextTurn: "running", ...overrides });

test("a context row names its own progress instead of a send's", () => {
  const deliveryReceipt = { operationId: "op-1", conversationId: "conversation", idempotencyKey: "key",
    kind: "inject", status: "delivering", at: new Date(AT).toISOString(), revision: 1 } as const;
  const cases: Array<[Partial<OutboxEntry>, "en" | "uk", MessageKey]> = [
    [{}, "en", "inject.submitting"],
    [{ operationId: "op-1", deliveryReceipt }, "en", "outbox.context.waitingStep"],
    [{ operationId: "op-1", deliveryReceipt, contextTurn: "idle" }, "en", "outbox.context.stored"],
    [{ operationId: "op-1", deliveryReceipt }, "uk", "outbox.context.waitingStep"],
    [{ operationId: "op-1", deliveryReceipt, contextTurn: "idle" }, "uk", "outbox.context.stored"],
  ];
  for (const [overrides, locale, key] of cases) {
    const row = messageRowModel(t(locale), contextEntry(overrides), { nowMs: AT + 1_000 });
    expect(row.phase).toBe("pending");
    expect(row.transport).toBe(translate(locale, key));
    expect(row.failure).toBeNull();
    expect(row.cancellable).toBe(false);
    expect(row.discardable).toBe(false);
  }
});

test("a delivered context row reads in the agent's context", () => {
  for (const locale of ["en", "uk"] as const) {
    const row = messageRowModel(t(locale), contextEntry({ state: "delivered", operationId: "op-1" }));
    expect(row.phase).toBe("confirmed");
    expect(row.transport).toBe(translate(locale, "outbox.context.inContext"));
  }
});

test("an unconfirmed context row offers Check status only and never a failure", () => {
  for (const overrides of [{ operationId: "op-1" }, { operationId: "op-1", deliveryUncertain: true as const },
    { deliveryUncertain: true as const }, { state: "failed" as const, deliveryUncertain: true as const }]) {
    for (const locale of ["en", "uk"] as const) {
      const row = messageRowModel(t(locale), contextEntry(overrides));
      expect(row.phase).toBe("pending");
      expect(row.uncertain).toBe(true);
      expect(row.recovery).toBe("check");
      expect(row.failure).toBeNull();
      expect(row.transport).toBe(translate(locale, "outbox.context.unconfirmed"));
    }
  }
});

test("a proven failure of a context row offers Edit, with the reason in both languages", () => {
  const reasons: Array<[string, MessageKey]> = [
    ["unsupported injection: the host does not support history injection", "receipt.human.injectUnsupported"],
    ["blocking attention is pending on this thread", "receipt.human.injectAttention"],
  ];
  for (const [raw, key] of reasons) {
    for (const locale of ["en", "uk"] as const) {
      const row = messageRowModel(t(locale), contextEntry({ state: "failed", error: raw }));
      expect(row.phase).toBe("failed");
      expect(row.failure?.action).toBe("edit");
      expect(row.failure?.reason).toBe(translate(locale, key));
      expect(row.recovery).toBeNull();
    }
  }
  const generic = messageRowModel(t("en"), contextEntry({ state: "failed", error: "something odd" }));
  expect(generic.failure?.action).toBe("edit");
  expect(generic.failure?.reason).toBe(translate("en", "outbox.failure.generic"));
  expect(generic.failure?.detail).toBe("something odd");
});

test("incident 2026-10-06: the row's transport says what the queue recorded, which attempt, and when it looks again, in both languages", () => {
  const record = {
    operationId: "operation-recorded",
    conversationId: "conversation_recorded",
    originalKey: "key",
    kind: "send",
    waitReason: "awaiting-turn" as const,
    detail: null,
    attempt: 2,
    admittedAt: new Date(AT).toISOString(),
    phaseSince: new Date(AT + 10_000).toISOString(),
    lastProgressAt: new Date(AT + 10_000).toISOString(),
    deadlineAt: new Date(AT + 600_000).toISOString(),
    deadlinePolicy: "settlement-window" as const,
    nextWakeAt: new Date(AT + 34_000).toISOString(),
    stalledSince: null,
    wakeLostAt: null,
    executorId: "executor",
    terminal: null,
    updatedAt: new Date(AT + 10_000).toISOString(),
  };
  const delivering = entry({ state: "delivering", operationId: "operation-recorded" });
  const row = messageRowModel(t("en"), delivering, { nowMs: AT + 30_000, progress: record });
  expect(row.phase).toBe("pending");
  expect(row.status).toBe(translate("en", "outbox.awaitingConfirmation"));
  expect(row.transport).toBe("waiting for the agent to finish its turn · 30s · attempt 2 · next check in 4s");
  const uk = messageRowModel(t("uk"), delivering, { nowMs: AT + 30_000, progress: record });
  expect(uk.transport).toBe("чекає, поки агент завершить хід · 30 с · спроба 2 · наступна перевірка через 4 с");

  /* A phase past the stall bound says it is stalled, and since when. */
  const stalled = messageRowModel(t("en"), delivering, {
    nowMs: AT + 30_000,
    progress: { ...record, waitReason: "dispatching", attempt: 1, stalledSince: new Date(AT + 16_000).toISOString(), nextWakeAt: null },
  });
  expect(stalled.transport).toBe("stalled for 20s: handing this over to the agent · 30s");
  /* And the row carries the short sentence it shows at rest, in both languages;
     a delivery that is simply moving carries none. */
  const stalledRecord = { ...record, waitReason: "checking" as const, stalledSince: new Date(AT + 16_000).toISOString(), nextWakeAt: null };
  expect(stalled.stalled).toBe("No progress for 20s: handing this over to the agent");
  expect(messageRowModel(t("uk"), delivering, { nowMs: AT + 30_000, progress: stalledRecord }).stalled)
    .toBe("Без руху вже 20 с: перевіряє запис доставки й хост перед передаванням");
  expect(row.stalled).toBeNull();
  expect(messageRowModel(t("en"), delivering, { nowMs: AT + 30_000, progress: stalledRecord, switchHold: { label: null } }).stalled).toBeNull();
  expect(messageRowModel(t("en"), delivering, {
    nowMs: AT + 30_000,
    progress: { ...stalledRecord, terminal: { state: "delivered", at: new Date(AT + 20_000).toISOString(), reason: null } },
  }).stalled).toBeNull();

  /* A switch hold keeps its own sentence, and a settled record says nothing. */
  expect(messageRowModel(t("en"), delivering, { nowMs: AT + 30_000, progress: record, switchHold: { label: null } }).transport)
    .toBe(translate("en", "outbox.heldForSwitchUnnamed"));
  expect(messageRowModel(t("en"), delivering, {
    nowMs: AT + 30_000,
    progress: { ...record, terminal: { state: "delivered", at: new Date(AT + 20_000).toISOString(), reason: null } },
  }).transport).not.toContain("attempt");
});

test("review of incident 2026-10-06: an accepted send no pass could reach shows its stall at rest, in both languages", () => {
  const record = {
    operationId: "operation-unlisted",
    conversationId: "conversation_unlisted",
    originalKey: "key",
    kind: "send",
    waitReason: "evidence-unreadable" as const,
    detail: "the delivery journal could not be listed: effect listing refused",
    attempt: 0,
    admittedAt: new Date(AT).toISOString(),
    phaseSince: new Date(AT + 1_000).toISOString(),
    lastProgressAt: new Date(AT + 1_000).toISOString(),
    deadlineAt: new Date(AT + 600_000).toISOString(),
    deadlinePolicy: "settlement-window" as const,
    nextWakeAt: new Date(AT + 12_000).toISOString(),
    stalledSince: new Date(AT + 5_000).toISOString(),
    wakeLostAt: null,
    executorId: "executor",
    terminal: null,
    updatedAt: new Date(AT + 5_000).toISOString(),
  };
  const queued = entry({ state: "queued", operationId: "operation-unlisted" });
  expect(messageRowModel(t("en"), queued, { nowMs: AT + 9_000, progress: record }).stalled)
    .toBe("No progress for 8s: the delivery state could not be read; trying again");
  expect(messageRowModel(t("uk"), queued, { nowMs: AT + 9_000, progress: record }).stalled)
    .toBe("Без руху вже 8 с: стан доставки не вдалося прочитати; пробуємо ще раз");
  const admitted = { ...record, waitReason: "queued" as const, detail: null, stalledSince: null, nextWakeAt: new Date(AT + 1_000).toISOString() };
  expect(messageRowModel(t("en"), queued, { nowMs: AT + 500, progress: admitted }).transport)
    .toContain("accepted; waiting for the delivery queue’s next pass");
  expect(messageRowModel(t("uk"), queued, { nowMs: AT + 500, progress: admitted }).transport)
    .toContain("прийнято; чекає наступного проходу черги доставки");
});

test("a send held while its conversation switches accounts says so in plain words, in both languages", () => {
  const receipt = (reason: string) => ({ operationId: "op", idempotencyKey: "key", conversationId: "c", kind: "send",
    status: "queued", reason, at: new Date(AT).toISOString(), revision: 1 }) as OutboxEntry["deliveryReceipt"];
  for (const locale of ["en", "uk"] as const) {
    const switching = messageRowModel(t(locale), entry({ state: "delivering", deliveryReceipt: receipt("switching-accounts") }), { nowMs: AT + 30_000 });
    expect(switching.phase).toBe("pending");
    expect(switching.transport).toBe(translate(locale, "receipt.human.switchingAccounts"));
    const afterTurn = messageRowModel(t(locale), entry({ state: "delivering", deliveryReceipt: receipt("switch-after-turn") }), { nowMs: AT + 30_000 });
    expect(afterTurn.transport).toBe(translate(locale, "receipt.human.switchAfterTurn"));
    const named = messageRowModel(t(locale), entry({ state: "delivering", deliveryReceipt: receipt("switching-accounts") }),
      { nowMs: AT, switchHold: { label: "Account B" } });
    expect(named.transport).toBe(translate(locale, "outbox.heldForSwitch", { label: "Account B" }));
  }
});
