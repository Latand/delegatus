import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { claudeResetLabel, readClaudeAccountDecisions } from "@/lib/accounts/claudeAccountDecisions";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { reportHeaderName } from "@/lib/projects/settings";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { TelegramBotService } from "@/lib/telegram/bot/service";
import { queueSeatWakeNotice } from "./seatAgenda";
import type { SeatAuthIncident } from "./seatAuthIncident";
import type { SeatProviderRefusal, SeatQuotaWaitReason, SeatWakeEvidence, SeatWakeStop } from "./types";

/** A replacement about to seat, or evidence still being read, is no stop yet. */
const SETTLE_MS = 15 * 60_000;
/** A resume notice nobody could take for a day is no longer news. */
const RESUME_NOTICE_MS = 24 * 60 * 60_000;

/** Whether a refusal is a stop to announce already. */
export function seatWakeStopDue(refusal: SeatProviderRefusal, reason: SeatQuotaWaitReason, now: number): boolean {
  return reason === "no-candidate" || reason === "custody" || now - refusal.refusedAt >= SETTLE_MS;
}

/** Wakes that are sent again prove nothing: the account answered a turn after
 * the refusal, or the seat or its account is another one. */
export function seatWakesAnswered(stop: SeatWakeStop, turn: Extract<SeatWakeEvidence, { kind: "turn" }>): boolean {
  return turn.conversationId !== stop.conversationId || turn.accountId !== stop.accountId || (turn.answeredAt ?? 0) > stop.refusedAt;
}

/** The sign-in failure that holds the seat's wakes. An incident whose seat
 * moved, or is about to, never stopped them. */
export function seatAuthRefusal(incident: SeatAuthIncident | undefined): SeatProviderRefusal | null {
  if (!incident || incident.recoveredThrough !== undefined || !["none-allowed", "refused"].includes(incident.rotation.state)) return null;
  return { cause: "sign-in", conversationId: incident.conversationId, episode: incident.id, engine: incident.engine,
    accountId: incident.accountId ?? "", refusedAt: Date.parse(incident.firstFailedAt), resetsAt: null };
}

export function seatWakeStopText(stop: SeatWakeStop, account: string, locale: "uk" | "en", timeZone: string | null): string {
  const engine = stop.engine === "claude" ? "Claude" : "Codex";
  const at = (seconds: number) => claudeResetLabel(seconds, locale, timeZone)!;
  const refused = at(stop.refusedAt / 1000);
  const signIn = stop.cause === "sign-in";
  if (locale === "uk") return stop.phase === "resumed"
    ? `Пробудження оркестратора поновлено. Вони стояли через ${signIn ? "невдалий вхід" : "ліміт"}: ${engine}, акаунт «${account}», з ${refused}.`
    : `Пробудження оркестратора зупинено. ${engine}, акаунт «${account}»: ${signIn ? `вхід недійсний, ${refused}.`
      : `провайдер відмовив через ліміт, ${refused}. ${stop.resetsAt === null ? "Час скидання невідомий." : `Скидання ліміту: ${at(stop.resetsAt)}.`}`}`;
  return stop.phase === "resumed"
    ? `Orchestrator wakes resumed. They were stopped by a ${signIn ? "failed sign-in" : "limit"}: ${engine}, account «${account}», since ${refused}.`
    : `Orchestrator wakes stopped. ${engine}, account «${account}»: ${signIn ? `the sign-in failed at ${refused}.`
      : `the provider refused it for its limit at ${refused}. ${stop.resetsAt === null ? "The reset time is unknown." : `The limit resets ${at(stop.resetsAt)}.`}`}`;
}

/**
 * Runs once per check, after the caller decided whether a refusal holds the
 * wakes. The episode is written before anything is sent and every message
 * carries an id built from it, so a restart between a send and its record
 * repeats the id, which the owner chat and the Legatus agenda both take once.
 */
export async function reconcileSeatWakeStop(input: {
  project: string; now: number;
  /** The refusal to announce; null when none holds the wakes or it is too early. */
  refusal: SeatProviderRefusal | null;
  resumed: boolean;
  stop: SeatWakeStop | undefined;
  save(stop: SeatWakeStop | undefined): Promise<void>;
  telegram?: TelegramBotService["sendOwnerNotice"];
}): Promise<void> {
  const { project, now, refusal } = input;
  let { stop } = input;
  // The operator already has the sign-in notice of `seatAuthRecovery.ts`.
  const enter = (phase: SeatWakeStop["phase"], from: SeatProviderRefusal): SeatWakeStop =>
    ({ ...from, phase, phaseAt: new Date(now).toISOString(), operatorTold: from.cause === "sign-in", legatusTold: isLegatusProject(project) });
  /* A second refusal of the same account continues the stop already announced;
     each sign-in incident is its own. */
  if (refusal && (stop?.phase !== "stopped" || stop.accountId !== refusal.accountId
    || refusal.cause === "sign-in" && stop.episode !== refusal.episode)) stop = enter("stopped", refusal);
  else if (!refusal && input.resumed && stop?.phase === "stopped") stop = enter("resumed", stop);
  if (!stop) return;
  if (stop !== input.stop) await input.save(stop);
  if (stop.legatusTold && stop.operatorTold && stop.phase === "stopped") return;
  const { phase, episode, engine, accountId } = stop;
  const id = `seat-wakes:${episode}:${phase}`;
  const label = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).find(account => account.id === accountId)?.label ?? "?";
  if (!stop.legatusTold && (await queueSeatWakeNotice(project, id, seatWakeStopText(stop, label, "en", operatorTimeZone())) || phase === "resumed")) {
    await input.save(stop = { ...stop, legatusTold: true });
  }
  /* The decision form of a refused Claude seat is the operator's notice. */
  let told = stop.operatorTold || phase === "stopped" && engine === "claude"
    && readClaudeAccountDecisions().some(row => row.work.kind === "seat" && row.work.episode === episode);
  if (!told) try {
    const send = input.telegram ?? (request => import("@/lib/telegram/bot/service").then(bot => bot.telegramBotService().sendOwnerNotice(request)));
    const locale = operatorLocale() === "en" ? "en" : "uk";
    const text = `Delegatus: «${reportHeaderName(project, locale).slice(0, 36)}»\n${seatWakeStopText(stop, label, locale, operatorTimeZone())}`;
    // Null: no owner chat is paired. The board card still names the stop.
    told = await send({ project, clientRequestId: id, text }) !== null || phase === "resumed";
  } catch (error) {
    console.error("[seat wakes] owner notice failed", error instanceof Error ? error.name : "unknown");
    told = phase === "resumed" && now - Date.parse(stop.phaseAt) >= RESUME_NOTICE_MS;
  }
  if (told && phase === "resumed") await input.save(undefined);
  else if (told && !stop.operatorTold) await input.save({ ...stop, operatorTold: true });
}
