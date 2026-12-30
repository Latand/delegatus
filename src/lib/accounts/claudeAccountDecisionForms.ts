/**
 * The operator's side of a Claude account that stopped a piece of work
 * (operator decision, 2026-12-19). `claudeAccountDecisions.ts` records the
 * stuck work; this Viewer-side poller publishes one decision form per stuck
 * episode through the existing seat decision forms, reads the operator's
 * answer there, and carries it out through the manual controls that already
 * exist:
 *
 * - wait for the reset / sign in again: the work keeps waiting on its own
 *   account and resumes when that account can run again;
 * - move to account X: a stage gets `override-stage` with that account (applied
 *   now when the stage allows it, else pinned and retried), the seat gets a
 *   rotation naming that account, and a refused launch is handed back to the
 *   agent that asked for it, which relaunches with that account.
 *
 * Only an answer a person gave (the operator or a team member) moves work. A
 * Legatus or seat answer, a skipped form and an answer in free text move
 * nothing; the free text still reaches the seat through the form's ordinary
 * delivery.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { PrototypeReviewRound, PublishPrototypeInput } from "@/lib/prototypeReview/types";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { listClaudeAccounts } from "@/lib/accounts/claude";
import { allowedAccountIdsForProject } from "@/lib/accounts/projectBindings";
import { findSeatRound, mutateSeatRound } from "@/lib/prototypeReview/seatRounds";
import {
  claudeAccountDecisionsPath, claudeAccountWaitReason, claudeResetLabel, mutateClaudeAccountDecisions,
  onClaudeAccountDecisionRequested, readClaudeAccountDecisions,
  type ClaudeAccountChoice, type ClaudeAccountDecisionRow,
} from "./claudeAccountDecisions";

export const CLAUDE_ACCOUNT_QUESTION = "claude-account";

export interface ClaudeAccountOption { id: string; label: string }

/** The decision form for one stuck episode, in the operator's language. Pure. */
export function claudeAccountDecisionForm(row: ClaudeAccountDecisionRow, labels: { account: string; others: ClaudeAccountOption[] },
  locale: "uk" | "en", timeZone?: string | null): { input: PublishPrototypeInput; options: ClaudeAccountChoice[] } {
  const uk = locale === "uk";
  const work = row.work;
  const what = work.kind === "stage"
    ? uk ? `Етап «${work.stageId}» лейну «${clip(work.title, 80)}»` : `Stage «${work.stageId}» of the lane «${clip(work.title, 80)}»`
    : work.kind === "seat" ? uk ? "Оркестратор проєкту" : "The project's orchestrator"
      : uk ? `Запуск «${clip(work.title, 80)}»` : `The launch «${clip(work.title, 80)}»`;
  const reason = claudeAccountWaitReason(row.problem, labels.account, row.resetsAt, locale, timeZone);
  const reset = claudeResetLabel(row.resetsAt, locale, timeZone);
  const options: ClaudeAccountChoice[] = [row.problem === "limit" ? { kind: "wait" } : { kind: "sign-in" },
    ...labels.others.map(account => ({ kind: "move" as const, accountId: account.id }))];
  const label = (choice: ClaudeAccountChoice): string => {
    if (choice.kind === "wait") return uk ? `Чекати на «${labels.account}»${reset ? ` до ${reset}` : " до скидання"}` : `Wait on «${labels.account}»${reset ? ` until ${reset}` : " for the reset"}`;
    if (choice.kind === "sign-in") return uk ? `Я увійду в «${labels.account}» знову; робота чекає` : `I will sign in to «${labels.account}» again; the work waits`;
    const target = labels.others.find(account => account.id === choice.accountId)?.label ?? choice.accountId;
    if (work.kind === "launch") return uk ? `Запустити на акаунті «${target}»` : `Launch on account «${target}»`;
    return uk ? `Перенести на акаунт «${target}»` : `Move to account «${target}»`;
  };
  const lead = work.kind === "launch"
    ? uk ? `${what} назвав Claude-акаунт «${labels.account}», який не може запуститися, тож його відхилено.` : `${what} named Claude account «${labels.account}», which cannot start, so it was refused.`
    : uk ? `${what} зупинився на Claude-акаунті «${labels.account}».` : `${what} stopped on Claude account «${labels.account}».`;
  const tail = uk ? " Delegatus виконає вибір сам." : " Delegatus carries out the choice.";
  return {
    options,
    input: {
      clientRequestId: row.key,
      title: uk ? "Claude-акаунт: потрібне рішення" : "Claude account: decision needed",
      questions: [{
        id: CLAUDE_ACCOUNT_QUESTION,
        skippable: false,
        text: `${lead} ${reason}${tail}`,
        options: options.map((choice, index) => ({ label: label(choice), ...(index === 0 ? { recommended: true } : {}) })),
      }],
    },
  };
}

function clip(value: string, length: number): string {
  const line = value.split(/\r?\n/, 1)[0] ?? "";
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

/** The choice a person made on the form, or null when nothing a person chose
    names an action (no answer yet, an agent's answer, a skip, free text). */
export function claudeAccountChoiceFrom(round: Pick<PrototypeReviewRound, "decision">, options: readonly ClaudeAccountChoice[]):
  { choice: ClaudeAccountChoice | null; decided: boolean } {
  const decision = round.decision;
  if (!decision) return { choice: null, decided: false };
  const person = decision.decidedBy?.kind === "operator" || decision.decidedBy?.kind === "member" || decision.decidedBy === undefined;
  if (!person || decision.skipped || decision.rejected) return { choice: null, decided: true };
  const answer = decision.answers?.find(entry => entry.questionId === CLAUDE_ACCOUNT_QUESTION);
  if (!answer || answer.skipped || answer.other || answer.customText || answer.options.length !== 1) return { choice: null, decided: true };
  return { choice: options[answer.options[0]!] ?? null, decided: true };
}

export interface ClaudeAccountDecisionPorts {
  now(): number;
  locale(): "uk" | "en";
  timeZone(): string | null;
  /** Signed-in Claude accounts this project allows, the stuck one included. */
  accounts(project: string): ClaudeAccountOption[];
  label(accountId: string): string;
  publish(input: PublishPrototypeInput, row: ClaudeAccountDecisionRow): Promise<PrototypeReviewRound>;
  round(reviewId: string): PrototypeReviewRound | undefined;
  closeRound(reviewId: string, comment: string): void;
  telegram(round: PrototypeReviewRound): Promise<void>;
  /** Whether the work still waits for this episode; false closes the form. */
  stillWaiting(row: ClaudeAccountDecisionRow): boolean | Promise<boolean>;
  moveStage(row: ClaudeAccountDecisionRow & { work: { kind: "stage" } }, accountId: string): Promise<{ ok: boolean; detail: string }>;
  moveSeat(row: ClaudeAccountDecisionRow & { work: { kind: "seat" } }, accountId: string): Promise<{ ok: boolean; detail: string }>;
  /** Hands a launch decision back to the conversation that asked for the launch. */
  tellRequester(row: ClaudeAccountDecisionRow & { work: { kind: "launch" } }, text: string): Promise<{ ok: boolean; detail: string }>;
}

function update(key: string, change: (row: ClaudeAccountDecisionRow) => void) {
  mutateClaudeAccountDecisions(rows => {
    const row = rows.find(item => item.key === key);
    if (row) change(row);
  });
}

async function carryOut(row: ClaudeAccountDecisionRow, choice: ClaudeAccountChoice, ports: ClaudeAccountDecisionPorts): Promise<{ ok: boolean; detail: string }> {
  if (choice.kind !== "move") {
    return { ok: true, detail: choice.kind === "wait" ? "the work keeps waiting on its account" : "the work waits for the account's sign-in" };
  }
  const work = row.work;
  if (work.kind === "stage") return ports.moveStage(row as ClaudeAccountDecisionRow & { work: { kind: "stage" } }, choice.accountId);
  if (work.kind === "seat") return ports.moveSeat(row as ClaudeAccountDecisionRow & { work: { kind: "seat" } }, choice.accountId);
  const target = ports.label(choice.accountId);
  return ports.tellRequester(row as ClaudeAccountDecisionRow & { work: { kind: "launch" } },
    `The operator answered the Claude account form for the refused launch «${work.title}»: launch it again with accountId ${choice.accountId} (account «${target}»). Delegatus does not relaunch it by itself.`);
}

/** One pass over the recorded episodes. Answers whether any still needs a pass. */
export async function tickClaudeAccountDecisions(ports: ClaudeAccountDecisionPorts): Promise<boolean> {
  let active = false;
  for (const row of readClaudeAccountDecisions()) {
    const at = () => new Date(ports.now()).toISOString();
    try {
      if (row.state === "closed") {
        if (row.reviewId && !row.formClosed) {
          ports.closeRound(row.reviewId, `Claude account: ${row.closedReason ?? "no longer needed"}`);
          update(row.key, held => { held.formClosed = true; });
        }
        continue;
      }
      if (row.state === "answered") continue;
      if (!await ports.stillWaiting(row)) {
        if (row.reviewId) ports.closeRound(row.reviewId, "Claude account: the work no longer waits");
        update(row.key, held => {
          if (held.state !== "requested" && held.state !== "open") return;
          held.state = "closed"; held.closedReason = "the work no longer waits"; held.updatedAt = at();
          if (held.reviewId) held.formClosed = true;
        });
        continue;
      }
      active = true;
      if (row.state === "requested") {
        const others = ports.accounts(row.work.project).filter(account => account.id !== row.accountId);
        const form = claudeAccountDecisionForm(row, { account: ports.label(row.accountId), others }, ports.locale(), ports.timeZone());
        const round = await ports.publish(form.input, row);
        update(row.key, held => {
          if (held.state !== "requested") return;
          held.state = "open"; held.reviewId = round.id; held.options = form.options; held.updatedAt = at();
        });
        await ports.telegram(round).catch(() => undefined);
        continue;
      }
      const round = row.reviewId ? ports.round(row.reviewId) : undefined;
      if (!round) continue;
      const { choice, decided } = claudeAccountChoiceFrom(round, row.options ?? []);
      if (!decided) continue;
      const outcome = choice ? await carryOut(row, choice, ports)
        : { ok: true, detail: "no account action was chosen by a person; the work keeps waiting" };
      update(row.key, held => {
        if (held.state !== "open") return;
        held.state = "answered";
        if (choice) held.choice = { ...choice, at: at() };
        held.outcome = { ...outcome, detail: outcome.detail.slice(0, 500), at: at() };
        held.updatedAt = at();
      });
    } catch (error) {
      active = true;
      console.warn("[claude account decisions] pass failed for one episode", error instanceof Error ? error.name : "unknown");
    }
  }
  return active;
}

/** The accounts a form may offer: a sign-in without its token or its plan could
    not take the work, so moving there is no choice to offer. */
export function signedInClaudeAccounts(project: string): ClaudeAccountOption[] {
  const allowed = allowedAccountIdsForProject(project, "claude");
  return listClaudeAccounts().filter(account => account.authPresent && !account.credentialGap && (allowed === null || allowed.includes(account.id)))
    .map(account => ({ id: account.id, label: account.label }));
}

/* Production ports. Each heavy graph loads on first use, in the Viewer only. */
const productionPorts: ClaudeAccountDecisionPorts = {
  now: Date.now,
  locale: () => operatorLocale() === "en" ? "en" : "uk",
  timeZone: () => operatorTimeZone(),
  accounts(project) {
    return signedInClaudeAccounts(project);
  },
  label(accountId) {
    return listClaudeAccounts().find(account => account.id === accountId)?.label ?? accountId;
  },
  async publish(input, row) {
    const { publishPrototype } = await import("@/lib/prototypeReview/store");
    const work = row.work;
    return publishPrototype(input, null, { conversationId: null,
      ...(work.kind === "stage" ? { pipelineId: work.pipelineId, stageId: work.stageId, attempt: work.attempt } : {}) }, work.project);
  },
  round(reviewId) {
    return findSeatRound(reviewId);
  },
  closeRound(reviewId, comment) {
    if (!findSeatRound(reviewId)) return;
    mutateSeatRound(reviewId, round => {
      if (round.decision) return;
      round.decision = { chosen: [], comment, at: new Date().toISOString(), decidedBy: { kind: "agent", conversationId: "claude-account-decisions" },
        delivery: { state: "sent", clientMessageId: `${reviewId}:close`, conversationId: null, text: "" } };
    });
  },
  async telegram(round) {
    const { postPrototypeReviewToTelegram } = await import("@/lib/prototypeReview/telegramPost");
    await postPrototypeReviewToTelegram(round);
  },
  async stillWaiting(row) {
    const work = row.work;
    if (work.kind === "launch") return true;
    if (work.kind === "seat") {
      const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
      return orchestratorSeatFor(work.project).active?.seatEpoch === work.seatEpoch;
    }
    const { getPipeline } = await import("@/lib/pipelines/engine");
    const pipeline = getPipeline(work.pipelineId);
    if (!pipeline || pipeline.closedAt || ["completed", "failed", "closed"].includes(pipeline.state)) return false;
    const attempt = pipeline.runs.find(run => run.stageId === work.stageId)?.attempts.filter(item => !item.historical).at(-1);
    if (!attempt) return false;
    /* A later attempt of the same stage is a new episode with its own form. */
    if (attempt.n !== work.attempt) return attempt.n < work.attempt;
    return ["running", "needs_decision", "pending", "spawning"].includes(attempt.state);
  },
  async moveStage(row, accountId) {
    const { patchPipeline, getPipeline } = await import("@/lib/pipelines/engine");
    const { requestPipelineTick } = await import("@/lib/pipelines/controllerSignal");
    const now = await patchPipeline(row.work.pipelineId, { action: "override-stage", stageId: row.work.stageId, account: accountId, applyNow: true });
    if (now.pipeline) { requestPipelineTick(); return { ok: true, detail: `stage moved to the chosen account now (override-stage applyNow)` }; }
    /* A stage that cannot switch in place takes the account from its next
       attempt, and a parked one is retried there. */
    const pinned = await patchPipeline(row.work.pipelineId, { action: "override-stage", stageId: row.work.stageId, account: accountId });
    if (!pinned.pipeline) return { ok: false, detail: `override-stage refused: ${now.error ?? "unknown"}; ${pinned.error ?? "unknown"}` };
    const parked = getPipeline(row.work.pipelineId);
    if (parked?.state === "needs_decision" && parked.cursor?.stageId === row.work.stageId) {
      const retried = await patchPipeline(row.work.pipelineId, { action: "retry-stage", expectedStageId: row.work.stageId });
      requestPipelineTick();
      return retried.pipeline ? { ok: true, detail: "stage pinned to the chosen account and retried there" }
        : { ok: false, detail: `stage pinned to the chosen account; retry-stage refused: ${retried.error ?? "unknown"}` };
    }
    requestPipelineTick();
    return { ok: true, detail: "stage pinned to the chosen account from its next attempt" };
  },
  async moveSeat(row, accountId) {
    const { executeOrchestratorRotation } = await import("@/lib/orchestrator/seatCommand");
    const clientRequestId = `claude-account-${crypto.createHash("sha256").update(`${row.key}:${accountId}`).digest("hex").slice(0, 32)}`;
    const result = await executeOrchestratorRotation({ project: row.work.project, accountId, clientRequestId,
      expectedIncumbentSeatEpoch: row.work.seatEpoch,
      handoffNotes: "The operator chose this Claude account in a decision form after the previous account stopped the seat." },
    undefined, { kind: "operator", conversationId: null });
    return result.status < 300 ? { ok: true, detail: "seat rotation to the chosen account admitted" }
      : { ok: false, detail: `seat rotation refused: ${String(result.body.error ?? result.body.code ?? result.status)}` };
  },
  async tellRequester(row, text) {
    const requester = row.work.requesterConversationId;
    if (!requester) return { ok: true, detail: "no requesting conversation; the answer reaches the seat with the form" };
    const { prototypeDelivery } = await import("@/lib/prototypeReview/decision");
    const result = await prototypeDelivery.send({ chosen: [], comment: "", at: new Date().toISOString(),
      decidedBy: { kind: "agent", conversationId: "claude-account-decisions" },
      delivery: { state: "pending", clientMessageId: `${row.key}:requester`, conversationId: requester, text } });
    return result.state === "sent" ? { ok: true, detail: "the requesting conversation was told the chosen account" }
      : { ok: false, detail: `telling the requesting conversation failed: ${result.state}` };
  },
};

/* Next compiles instrumentation and routes separately; they share this owner. */
const CONTROLLER = Symbol.for("delegatus.claude-account-decisions");
type Controller = { started: boolean; timer?: ReturnType<typeof setTimeout>; active: boolean; seenMtime: number; ports: ClaudeAccountDecisionPorts; unlisten?: () => void };
const globals = globalThis as typeof globalThis & { [CONTROLLER]?: Controller };
const controller = globals[CONTROLLER] ??= { started: false, active: true, seenMtime: -1, ports: productionPorts };

/** The file changes only when an episode is recorded or moves; an idle pass
    reads its modification time and nothing else. */
function changedSinceLastPass(): boolean {
  let mtime = 0;
  try { mtime = fs.statSync(claudeAccountDecisionsPath()).mtimeMs; } catch { mtime = 0; }
  const changed = mtime !== controller.seenMtime;
  controller.seenMtime = mtime;
  return changed;
}

function schedule(delayMs: number) {
  if (!controller.started || controller.timer) return;
  controller.timer = setTimeout(() => {
    controller.timer = undefined;
    if (!controller.active && !changedSinceLastPass()) { schedule(60_000); return; }
    void withViewerOperation("accounts.claude-decisions", () => tickClaudeAccountDecisions(controller.ports)).then(active => {
      controller.active = active;
      changedSinceLastPass();
      schedule(active ? 30_000 : 60_000);
    }).catch(error => {
      console.error("[claude account decisions] pass failed", error instanceof Error ? error.name : "unknown");
      controller.active = true;
      schedule(60_000);
    });
  }, delayMs);
  controller.timer.unref?.();
}

export function startClaudeAccountDecisionPoller(): void {
  controller.started = true;
  controller.active = true;
  controller.unlisten ??= onClaudeAccountDecisionRequested(() => {
    controller.active = true;
    if (controller.timer) { clearTimeout(controller.timer); controller.timer = undefined; }
    schedule(1_000);
  });
  schedule(5_000);
}

export function setClaudeAccountDecisionPortsForTests(ports: ClaudeAccountDecisionPorts | undefined) {
  controller.ports = ports ?? productionPorts;
  if (!ports) {
    controller.started = false;
    if (controller.timer) clearTimeout(controller.timer);
    controller.timer = undefined;
    controller.unlisten?.();
    controller.unlisten = undefined;
  }
}
