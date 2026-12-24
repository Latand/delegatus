/**
 * Work that stays on its Claude account and asks the operator (operator
 * decision, 2026-12-19; audit docs/audits/claude-account-autoswitch-2026-12-18.md).
 *
 * Delegatus still picks a Claude account when work launches. Once work runs on
 * an account, nothing moves it to another Claude account by itself: a stage
 * cut by a limit or a failed login, a seat refused for quota or a failed
 * login, and a launch naming an account that cannot start all wait on that
 * account. Each of them records one row here; the Viewer's poller
 * (`claudeAccountDecisionForms.ts`) turns the row into one decision form, and
 * the operator's answer is carried out through the manual controls that
 * already exist (override-stage with an account, a seat rotation naming an
 * account, a launch naming an account).
 *
 * This module is deliberately light: the pipeline engine and the seat quota
 * recovery import it, and the latter is part of the runtime delivery
 * controller's build graph. It reads and writes one bounded JSON file and
 * imports nothing from the form or seat command graphs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";

export type ClaudeAccountProblem = "limit" | "login";

/** The piece of work that waits. Each kind keys one form per stuck episode. */
export type ClaudeAccountWork =
  /* A pipeline stage attempt. A new attempt that is cut again is a new episode. */
  | { kind: "stage"; project: string; pipelineId: string; stageId: string; attempt: number; title: string }
  /* The project's orchestrator seat; `episode` is the quota obligation or the
     authentication incident that stopped it, and `refusedAt` (Unix ms) the
     quota refusal that opened it. */
  | { kind: "seat"; project: string; seatEpoch: number; conversationId: string; episode: string; refusedAt?: number }
  /* A launch that named a Claude account which could not start. It never ran,
     so the answer goes back to whoever asked for it. */
  | { kind: "launch"; project: string; requesterConversationId: string | null; title: string };

export type ClaudeAccountChoice =
  | { kind: "wait" }
  | { kind: "sign-in" }
  | { kind: "move"; accountId: string };

export interface ClaudeAccountDecisionRow {
  version: 1;
  /** One stuck episode: the same key never raises a second form. */
  key: string;
  work: ClaudeAccountWork;
  accountId: string;
  problem: ClaudeAccountProblem;
  /** Unix seconds of the account's known reset, when one is known. */
  resetsAt: number | null;
  requestedAt: string;
  /** requested → open (form published) → answered (choice carried out or refused) | closed (no longer needed). */
  state: "requested" | "open" | "answered" | "closed";
  reviewId?: string;
  /** The options the published form offered, in order, so an answer maps to
      the action it named even after the account list changed. */
  options?: ClaudeAccountChoice[];
  choice?: ClaudeAccountChoice & { at: string };
  outcome?: { ok: boolean; detail: string; at: string };
  closedReason?: string;
  /** A closed episode's published form was closed too. */
  formClosed?: boolean;
  updatedAt: string;
}

interface DecisionFile { version: 1; rows: ClaudeAccountDecisionRow[] }

/** Bounded: settled rows leave oldest first; open rows are never dropped. */
export const CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT = 200;

export function claudeAccountDecisionsPath(): string {
  return statePath("claude-account-decisions.json");
}

const isChoice = (value: unknown): value is ClaudeAccountChoice => {
  const choice = value as ClaudeAccountChoice | null;
  return !!choice && typeof choice === "object" && (choice.kind === "wait" || choice.kind === "sign-in"
    || choice.kind === "move" && typeof choice.accountId === "string" && choice.accountId.length > 0);
};

const isWork = (value: unknown): value is ClaudeAccountWork => {
  const work = value as ClaudeAccountWork | null;
  if (!work || typeof work !== "object" || typeof work.project !== "string" || !work.project) return false;
  if (work.kind === "stage") return typeof work.pipelineId === "string" && typeof work.stageId === "string"
    && Number.isSafeInteger(work.attempt) && typeof work.title === "string";
  if (work.kind === "seat") return Number.isSafeInteger(work.seatEpoch) && typeof work.conversationId === "string"
    && typeof work.episode === "string" && (work.refusedAt === undefined || Number.isFinite(work.refusedAt));
  if (work.kind === "launch") return (work.requesterConversationId === null || typeof work.requesterConversationId === "string")
    && typeof work.title === "string";
  return false;
};

/** Accepts every row a writer of this module stores; anything else is dropped. */
export function normalizeClaudeAccountDecisionRow(value: unknown): ClaudeAccountDecisionRow | null {
  const row = value as ClaudeAccountDecisionRow | null;
  if (!row || typeof row !== "object" || row.version !== 1 || typeof row.key !== "string" || !row.key
    || !isWork(row.work) || typeof row.accountId !== "string" || !row.accountId
    || (row.problem !== "limit" && row.problem !== "login")
    || (row.resetsAt !== null && !Number.isFinite(row.resetsAt))
    || !["requested", "open", "answered", "closed"].includes(row.state)
    || typeof row.requestedAt !== "string" || typeof row.updatedAt !== "string"
    || (row.reviewId !== undefined && typeof row.reviewId !== "string")
    || (row.options !== undefined && (!Array.isArray(row.options) || !row.options.every(isChoice)))
    || (row.choice !== undefined && !isChoice(row.choice))) return null;
  return row;
}

function readFile(): DecisionFile {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(claudeAccountDecisionsPath(), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, rows: [] };
    throw error;
  }
  const rows = Array.isArray((parsed as DecisionFile | null)?.rows) ? (parsed as DecisionFile).rows : [];
  return { version: 1, rows: rows.map(normalizeClaudeAccountDecisionRow).filter((row): row is ClaudeAccountDecisionRow => row !== null) };
}

function bounded(rows: ClaudeAccountDecisionRow[]): ClaudeAccountDecisionRow[] {
  const kept = [...rows];
  while (kept.length > CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT) {
    const at = kept.findIndex(row => row.state === "answered" || row.state === "closed");
    if (at < 0) break;
    kept.splice(at, 1);
  }
  return kept;
}

/** One read-modify-write of the decision file under its lock. */
export function mutateClaudeAccountDecisions<T>(change: (rows: ClaudeAccountDecisionRow[]) => T): T {
  const target = claudeAccountDecisionsPath();
  return withFileTransactionSync(target, "Claude account decisions are busy", () => {
    const file = readFile();
    const before = JSON.stringify(file.rows);
    const result = change(file.rows);
    if (JSON.stringify(file.rows) !== before) writeJsonDurably(target, { version: 1, rows: bounded(file.rows) });
    return result;
  }, { label: "claude-account-decisions" });
}

export function readClaudeAccountDecisions(): ClaudeAccountDecisionRow[] {
  return readFile().rows;
}

/** The episode key for a piece of work. */
export function claudeAccountDecisionKey(work: ClaudeAccountWork, accountId: string, problem: ClaudeAccountProblem): string {
  const parts = work.kind === "stage" ? [work.kind, work.pipelineId, work.stageId, String(work.attempt), accountId, problem]
    : work.kind === "seat" ? [work.kind, work.project, String(work.seatEpoch), work.episode, accountId, problem]
      : [work.kind, work.project, work.requesterConversationId, work.title, accountId, problem];
  return `claude-account:${crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)}`;
}

const open = (row: ClaudeAccountDecisionRow) => row.state === "requested" || row.state === "open";

/** Hooks a test can observe; production wakes the Viewer's poller. */
const listeners = new Set<() => void>();
export function onClaudeAccountDecisionRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Records that `work` waits on its Claude account and needs the operator.
 * Idempotent per episode: the same episode never raises a second form, and a
 * launch refused again while its form is still open raises none either.
 * Never throws: a store that cannot be written leaves the work waiting, which
 * is the safe side, and the caller's own wait reason still names the account.
 */
export function requestClaudeAccountDecision(input: {
  work: ClaudeAccountWork; accountId: string; problem: ClaudeAccountProblem; resetsAt?: number | null; now?: number;
}): ClaudeAccountDecisionRow | null {
  try {
    const at = new Date(input.now ?? Date.now()).toISOString();
    const key = claudeAccountDecisionKey(input.work, input.accountId, input.problem);
    const row = mutateClaudeAccountDecisions(rows => {
      const existing = rows.find(row => row.key === key);
      if (existing) {
        const reset = input.resetsAt ?? null;
        if (open(existing) && reset !== null && existing.resetsAt !== reset) {
          existing.resetsAt = reset;
          existing.updatedAt = at;
        }
        return structuredClone(existing);
      }
      /* A launch has no lasting identity of its own: while one form about this
         project's account is open, another refused launch adds nothing. */
      if (input.work.kind === "launch" && rows.some(row => open(row) && row.work.kind === "launch"
        && row.work.project === input.work.project && row.accountId === input.accountId && row.problem === input.problem)) return null;
      const created: ClaudeAccountDecisionRow = { version: 1, key, work: structuredClone(input.work), accountId: input.accountId,
        problem: input.problem, resetsAt: input.resetsAt ?? null, requestedAt: at, state: "requested", updatedAt: at };
      rows.push(created);
      return structuredClone(created);
    });
    if (row?.state === "requested") for (const listener of listeners) {
      try { listener(); } catch { /* A wake hint only. */ }
    }
    return row;
  } catch (error) {
    console.warn("[claude account decisions] could not record a decision request", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

/** The work recovered on its own account (or moved by a person): its form is
    no longer needed. The poller closes a published form. */
export function closeClaudeAccountDecisions(match: (work: ClaudeAccountWork) => boolean, reason: string, now = Date.now()): number {
  try {
    return mutateClaudeAccountDecisions(rows => {
      let closed = 0;
      for (const row of rows) {
        if (!open(row) || !match(row.work)) continue;
        row.state = "closed";
        row.closedReason = reason;
        row.updatedAt = new Date(now).toISOString();
        closed += 1;
      }
      return closed;
    });
  } catch { return 0; }
}

type SeatWork = Extract<ClaudeAccountWork, { kind: "seat" }>;
/** A seat's quota episode lasts until its account answers, also after the
    operator answered the form. */
const seatLimit = (row: ClaudeAccountDecisionRow): SeatWork | null =>
  row.work.kind === "seat" && row.problem === "limit" && row.state !== "closed" ? row.work : null;

/** The quota episode this seat already asked about on this account. */
export function claudeSeatLimitEpisode(conversationId: string, accountId: string): SeatWork | null {
  try {
    return readFile().rows.filter(row => row.accountId === accountId).map(seatLimit)
      .findLast(work => work?.conversationId === conversationId) ?? null;
  } catch { return null; }
}

/** Closes the project's seat quota episodes that `ended` names. Runs on every
    seat check, so it takes the file's lock only when one ends. */
export function endClaudeSeatLimitEpisodes(projects: readonly string[], ended: (work: SeatWork, accountId: string, refusedAt: number) => boolean,
  reason: string, now = Date.now()): void {
  const over = (row: ClaudeAccountDecisionRow) => {
    const work = seatLimit(row);
    return !!work && projects.includes(work.project) && ended(work, row.accountId, work.refusedAt ?? Date.parse(row.requestedAt));
  };
  try {
    if (!readFile().rows.some(over)) return;
    mutateClaudeAccountDecisions(rows => {
      for (const row of rows) if (over(row)) Object.assign(row, { state: "closed", closedReason: reason, updatedAt: new Date(now).toISOString() });
    });
  } catch { /* The next check closes them. */ }
}

/** The account's known reset, formatted for the operator, or null. */
export function claudeResetLabel(resetsAt: number | null | undefined, locale: "uk" | "en", timeZone?: string | null): string | null {
  if (resetsAt === null || resetsAt === undefined || !Number.isFinite(resetsAt)) return null;
  const zone = timeZone || "UTC";
  try {
    const time = new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", {
      timeZone: zone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(resetsAt * 1_000)).replace(",", "");
    return `${time} (${zone.split("/").at(-1)!.replaceAll("_", " ")})`;
  } catch { return new Date(resetsAt * 1_000).toISOString(); }
}

/** The reason a piece of Claude work waits, in the operator's language,
    naming the account and its reset when known. */
export function claudeAccountWaitReason(problem: ClaudeAccountProblem, accountLabel: string, resetsAt: number | null | undefined,
  locale: "uk" | "en", timeZone?: string | null): string {
  const reset = claudeResetLabel(resetsAt, locale, timeZone);
  if (locale === "uk") {
    return problem === "limit"
      ? `Claude-акаунт «${accountLabel}» вичерпав ліміт; робота чекає на ньому${reset ? ` до скидання ${reset}` : " до скидання"}. Delegatus не переносить її на інший акаунт сам: рішення у формі.`
      : `Claude-акаунт «${accountLabel}»: вхід недійсний; робота чекає на цьому акаунті. Увійдіть знову або оберіть інший акаунт у формі.`;
  }
  return problem === "limit"
    ? `Claude account «${accountLabel}» reached its limit; the work waits on it${reset ? ` until it resets ${reset}` : " until it resets"}. Delegatus does not move it to another account by itself: the decision is in a form.`
    : `Claude account «${accountLabel}»: the sign-in is no longer valid; the work waits on this account. Sign in again or choose another account in the form.`;
}
