import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { claudeResetLabel, readClaudeAccountDecisions } from "@/lib/accounts/claudeAccountDecisions";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { reportHeaderName } from "@/lib/projects/settings";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { TelegramBotService } from "@/lib/telegram/bot/service";
import { queueSeatWakeNotice } from "./seatAgenda";
import type { SeatProviderRefusal, SeatQuotaWaitReason, SeatWakeStop } from "./types";

/** A replacement about to seat, or evidence still being read, is no stop yet. */
const SETTLE_MS = 15 * 60_000;
/** A resume notice nobody could take for a day is no longer news. */
const RESUME_NOTICE_MS = 24 * 60 * 60_000;

export function seatWakeStopText(stop: SeatWakeStop, account: string, locale: "uk" | "en", timeZone: string | null): string {
  const engine = stop.engine === "claude" ? "Claude" : "Codex";
  const at = (seconds: number) => claudeResetLabel(seconds, locale, timeZone)!;
  const refused = at(stop.refusedAt / 1000);
  if (locale === "uk") return stop.phase === "resumed"
    ? `Пробудження оркестратора поновлено. Вони стояли через ліміт: ${engine}, акаунт «${account}», з ${refused}.`
    : `Пробудження оркестратора зупинено. ${engine}, акаунт «${account}»: провайдер відмовив через ліміт, ${refused}. ${stop.resetsAt === null
      ? "Час скидання невідомий." : `Скидання ліміту: ${at(stop.resetsAt)}.`}`;
  return stop.phase === "resumed"
    ? `Orchestrator wakes resumed. They were stopped by a limit: ${engine}, account «${account}», since ${refused}.`
    : `Orchestrator wakes stopped. ${engine}, account «${account}»: the provider refused it for its limit at ${refused}. ${stop.resetsAt === null
      ? "The reset time is unknown." : `The limit resets ${at(stop.resetsAt)}.`}`;
}

/**
 * Runs once per check, after quota recovery decided whether wakes are held.
 * The episode is written before anything is sent and every message carries an
 * id built from it, so a restart between a send and its record repeats the id,
 * which the owner chat and the Legatus agenda both take once.
 */
export async function reconcileSeatWakeStop(input: {
  project: string; now: number; held: boolean; refusal: SeatProviderRefusal | null; reason: SeatQuotaWaitReason;
  stop: SeatWakeStop | undefined;
  save(stop: SeatWakeStop | undefined): Promise<void>;
  telegram?: TelegramBotService["sendOwnerNotice"];
}): Promise<void> {
  const { project, now, held, refusal } = input;
  let { stop } = input;
  const enter = (phase: SeatWakeStop["phase"], from: SeatProviderRefusal): SeatWakeStop =>
    ({ ...from, phase, phaseAt: new Date(now).toISOString(), operatorTold: false, legatusTold: isLegatusProject(project) });
  if (held && refusal && stop?.phase !== "stopped") {
    if (input.reason === "no-candidate" || input.reason === "custody" || now - refusal.refusedAt >= SETTLE_MS) stop = enter("stopped", refusal);
  } else if (!held && stop?.phase === "stopped") stop = enter("resumed", stop);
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
