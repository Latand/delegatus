import crypto from "node:crypto";

import { NextRequest, NextResponse } from "next/server";

import { accountProjection } from "@/lib/accounts/accountProjection";
import { listCodexAccounts, type CodexAccount } from "@/lib/accounts/codex";
import { redactAppServerDetail } from "@/lib/accounts/codexAppServerProtocol";
import { managedCodexRuntime, type CodexQuotaProbe, type CodexResetCreditRedemption } from "@/lib/accounts/codexRuntime";
import { recordLiveObservationOffLoop, refreshAccountLimits } from "@/lib/accounts/liveLimits";
import { codexObservationFromProbe } from "@/lib/accounts/migration/quotaController";
import { appendResetCreditJournal, governingWindowSummary, openResetCreditAttempt, readResetCreditAttempt, readResetCreditJournal, resetCreditAttemptSpent, withdrawResetCreditAttempt,
  type ResetCreditActor, type ResetCreditAttempt, type ResetCreditJournalEntry } from "@/lib/accounts/resetCreditJournal";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { agentRegistry } from "@/lib/agent/registry";
import { logEvent } from "@/lib/events";
import { currentLegatusExecution, LegatusRefusal } from "@/lib/orchestrator/legatusExecution";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Usage-limit reset credits (issue #1373) — a Viewer API route on purpose, and
 * deliberately NOT an MCP tool: redeeming a credit is a spend, and the
 * operator judged MCP exposure of a spend too risky. Agents that need it come
 * through this same route and are attributed by their capability header. The
 * one exception is Legatus, which the operator later let spend on its own
 * judgement: its `manage_accounts` reaches this route on its live grant, with
 * the change's id as the key (docs/design/legatus/authority.md).
 *
 *   GET  /api/accounts/codex/reset-credits[?id=<account>[&live=1]]
 *        Availability per Codex account from the durable observation the
 *        controller keeps (or a live read for one account with `live=1`), plus
 *        the newest redemption records.
 *   POST /api/accounts/codex/reset-credits  { id, idempotencyKey? }
 *        Redeems ONE credit for the named account through that account's own
 *        app-server (the same backend call the Codex TUI makes), re-reads the
 *        limits, records the reading, and journals the attempt. No confirm
 *        step: the click is the decision (operator standing rule, #1418).
 *        An attempt is written before the backend is asked. A repeat of its
 *        `idempotencyKey` never asks again: it answers the recorded outcome,
 *        or reads the account's credits to learn whether one was spent.
 *
 * Endpoint shapes pinned against codex-cli 0.151.0 are documented in the PR.
 */

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

function actorFor(req: NextRequest): ResetCreditActor {
  const caller = currentLegatusExecution()?.designation.conversationId ?? callerConversationId(req);
  return caller ? { kind: "agent", conversationId: caller } : { kind: "operator" };
}

function availabilityRow(account: CodexAccount, now: number) {
  const observation = agentRegistry().readOnlySnapshot().quotaObservations.codex[account.id];
  return {
    id: account.id,
    label: account.label,
    resetCredits: observation?.resetCredits ?? null,
    checkedAt: observation?.observedAt ?? null,
    ...(observation ? { limits: accountProjection(observation, account.authPresent, now).limits } : {}),
  };
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  const live = req.nextUrl.searchParams.get("live") === "1";
  const accounts = listCodexAccounts();
  if (id !== null) {
    const account = accounts.find((candidate) => candidate.id === id);
    if (!account) return NextResponse.json({ error: "Codex account is unavailable", code: "unknown_account" }, { status: 404 });
    if (live) {
      const result = await refreshAccountLimits("codex", account.id);
      if (result.kind === "probe_failed") return NextResponse.json({ error: "live limits read failed", code: "probe_failed", detail: result.detail }, { status: 502 });
    }
    return NextResponse.json({ accounts: [availabilityRow(account, Date.now())], redemptions: readResetCreditJournal().filter((entry) => entry.accountId === account.id) });
  }
  const now = Date.now();
  return NextResponse.json({ accounts: accounts.map((account) => availabilityRow(account, now)), redemptions: readResetCreditJournal() });
}

function journalEntry(
  account: CodexAccount,
  actor: ResetCreditActor,
  idempotencyKey: string,
  redemption: CodexResetCreditRedemption | null,
  detail: string | null,
  now: number,
): ResetCreditJournalEntry {
  return {
    at: new Date(now).toISOString(),
    engine: "codex",
    accountId: account.id,
    accountKind: account.kind,
    actor,
    idempotencyKey,
    outcome: redemption?.outcome ?? "consume_failed",
    refusedLocally: redemption?.refusedLocally ?? false,
    before: {
      availableCount: redemption?.before.resetCredits?.availableCount ?? null,
      window: governingWindowSummary(redemption?.before.rateLimits),
    },
    after: redemption?.after
      ? { availableCount: redemption.after.resetCredits?.availableCount ?? null, window: governingWindowSummary(redemption.after.rateLimits) }
      : null,
    detail,
  };
}

/** Redemptions under way, by account and key. */
const redeeming = new Map<string, Promise<unknown>>();

export async function POST(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  let body: { id?: unknown; idempotencyKey?: unknown };
  try { body = await req.json() as { id?: unknown; idempotencyKey?: unknown }; } catch { return NextResponse.json({ error: "invalid JSON", code: "invalid_json" }, { status: 400 }); }
  if (typeof body.id !== "string" || !body.id.trim()) return NextResponse.json({ error: "id must be a string", code: "invalid_request" }, { status: 400 });
  if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(body.idempotencyKey))) {
    return NextResponse.json({ error: "idempotencyKey must be 1-128 characters of [A-Za-z0-9._:-]", code: "invalid_request" }, { status: 400 });
  }
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey : crypto.randomUUID();
  const account = listCodexAccounts().find((candidate) => candidate.id === body.id);
  if (!account) return NextResponse.json({ error: "Codex account is unavailable", code: "unknown_account" }, { status: 404 });
  const keyed = typeof body.idempotencyKey === "string";
  /* A repeat that overtakes the first request waits for it, and a key whose
     request was already sent never sends another, whatever became of the answer. */
  const key = `${account.id}\n${idempotencyKey}`;
  while (redeeming.has(key)) await redeeming.get(key)!.catch(() => {});
  let sent: ResetCreditAttempt | null = null;
  try { if (keyed) sent = readResetCreditAttempt(account.id, idempotencyKey); }
  catch (error) { return attemptUnrecorded(error); }
  if (sent && (sent.outcome === "reset" || sent.outcome === "alreadyRedeemed")) {
    return NextResponse.json({ outcome: sent.outcome, redeemed: true, recorded: true, replayed: true, account: availabilityRow(account, Date.now()) });
  }
  const running = sent?.outcome === null ? settle(req, account, sent) : redeem(req, account, idempotencyKey, keyed);
  redeeming.set(key, running);
  try { return await running; } finally { redeeming.delete(key); }
}

/** The attempt cannot be read or written, so a request could not be told from its repeat. */
class AttemptUnrecordedError extends Error {}
function attemptUnrecorded(error: unknown): NextResponse {
  console.error("[reset-credits] the attempt could not be recorded", error);
  return NextResponse.json({ error: "The reset could not be recorded first, so nothing was sent. Try again.", code: "attempt_not_recorded" }, { status: 503 });
}

/** Records a live reading exactly like the controller's own, so the dialog, the
    capacity gate and the footer all see it. A reading that cannot be kept
    changes nothing about what was spent. */
async function recorded(account: CodexAccount, reading: CodexQuotaProbe, now: number) {
  try {
    const observation = await recordLiveObservationOffLoop(await codexObservationFromProbe(account, reading, now), account.kind, { phase: "reset-credit-redeem", now });
    return { id: account.id, ...accountProjection(observation, account.authPresent, now) };
  } catch (error) {
    console.error("[reset-credits] the reading after the reset was not recorded", error);
    return availabilityRow(account, now);
  }
}

/** A repeat of a request whose answer never came: the account's own credits say whether it was spent. Nothing is sent. */
async function settle(req: NextRequest, account: CodexAccount, attempt: ResetCreditAttempt): Promise<NextResponse> {
  const now = Date.now();
  const unconfirmed = (projection: Record<string, unknown>) => NextResponse.json({ error: "It is not known whether this reset was redeemed. The provider was not asked again.", code: "reset_unconfirmed", account: projection }, { status: 502 });
  let reading: CodexQuotaProbe;
  try { reading = await managedCodexRuntime().probeQuota(account); }
  catch { return unconfirmed(availabilityRow(account, now)); }
  const projection = await recorded(account, reading, now);
  if (!resetCreditAttemptSpent(attempt, reading.resetCredits, now)) return unconfirmed(projection);
  const written = await appendResetCreditJournal({
    at: new Date(now).toISOString(), engine: "codex", accountId: account.id, accountKind: account.kind, actor: actorFor(req), idempotencyKey: attempt.idempotencyKey,
    outcome: "reset", refusedLocally: false, before: attempt.before,
    after: { availableCount: reading.resetCredits?.availableCount ?? null, window: governingWindowSummary(reading.rateLimits) },
    detail: "the provider's answer was lost; the account's credits show the reset was redeemed",
  });
  logEvent("reset-credit", { result: "ok", reason: "settled_from_credits", meta: { accountId: account.id, idempotencyKey: attempt.idempotencyKey, recorded: written } });
  return NextResponse.json({ outcome: "reset", redeemed: true, recorded: written, settledFromCredits: true, account: projection });
}

async function redeem(req: NextRequest, account: CodexAccount, idempotencyKey: string, keyed: boolean): Promise<NextResponse> {
  const actor = actorFor(req);
  const now = Date.now();

  let redemption: CodexResetCreditRedemption;
  try {
    redemption = await managedCodexRuntime().redeemResetCredit(account, idempotencyKey, {
      sending: async (before) => {
        try {
          await openResetCreditAttempt({
            at: new Date().toISOString(), accountId: account.id, idempotencyKey,
            before: { availableCount: before.resetCredits?.availableCount ?? null, window: governingWindowSummary(before.rateLimits) },
            expiries: before.resetCredits?.credits?.map((credit) => credit.expiresAt) ?? null,
          });
        } catch (error) {
          // Nobody can repeat a key they never named, so only a named one must be on record first.
          if (keyed) throw new AttemptUnrecordedError("the attempt could not be recorded", { cause: error });
        }
      },
      withdrawn: () => withdrawResetCreditAttempt(account.id, idempotencyKey),
    });
  } catch (error) {
    // The grant ended, or the attempt could not be kept, before the provider was asked: nothing to journal.
    if (error instanceof LegatusRefusal) throw error;
    if (error instanceof AttemptUnrecordedError) return attemptUnrecorded(error);
    const detail = redactAppServerDetail(error instanceof Error ? error.message : String(error));
    const written = await appendResetCreditJournal(journalEntry(account, actor, idempotencyKey, null, detail, now));
    logEvent("reset-credit", { result: "error", reason: "consume_failed", meta: { accountId: account.id, actor: actor.kind, idempotencyKey, recorded: written } });
    return NextResponse.json({ error: "the reset credit could not be redeemed", code: "consume_failed", detail, recorded: written }, { status: 502 });
  }

  /* The entry settles the attempt, so it is written before anything else can fail. */
  const written = await appendResetCreditJournal(journalEntry(account, actor, idempotencyKey, redemption, null, now));
  const projection = redemption.after ? await recorded(account, redemption.after, now) : availabilityRow(account, now);
  const redeemed = redemption.outcome === "reset" || redemption.outcome === "alreadyRedeemed";
  logEvent("reset-credit", {
    result: redeemed ? "ok" : "error",
    reason: redemption.outcome,
    meta: {
      accountId: account.id,
      actor: actor.kind,
      idempotencyKey,
      refusedLocally: redemption.refusedLocally,
      availableBefore: redemption.before.resetCredits?.availableCount ?? null,
      availableAfter: redemption.after?.resetCredits?.availableCount ?? null,
      recorded: written,
    },
  });
  if (redemption.outcome === "noCredit") {
    return NextResponse.json({ error: "No usage limit resets available.", code: "no_resets_available", outcome: redemption.outcome, refusedLocally: redemption.refusedLocally, recorded: written, account: projection }, { status: 409 });
  }
  if (redemption.outcome === "nothingToReset") {
    return NextResponse.json({ error: "No rate-limit window is eligible for a reset.", code: "nothing_to_reset", outcome: redemption.outcome, recorded: written, account: projection }, { status: 409 });
  }
  return NextResponse.json({ outcome: redemption.outcome, redeemed: true, recorded: written, account: projection });
}
