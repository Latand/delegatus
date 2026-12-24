"use client";

import { useMemo, useSyncExternalStore } from "react";

import {
  type AutoBalance,
  type EngineMigration,
  parseAutoBalance,
  parseEngineMigration,
} from "@/lib/accounts/migration";
import type { TFunction } from "@/lib/i18n";
import type { LimitWindowSource } from "@/lib/types";

export type Engine = "claude" | "codex";

export type DeviceAuth = { url: string; code: string };
export type ManagedAttemptState = "pending" | "completed" | "failed" | "stale" | "cancelled";

/** Typed, secret-free projection of a Claude login operation (issue #61). The
    supervisor never emits browser URLs or CLI output beyond `loginUrl`, which the
    route vets to claude.ai / console.anthropic.com before it reaches the client. */
export type ClaudeLoginPhase =
  | "starting" | "awaiting_browser" | "awaiting_code" | "verifying" | "canceling"   // nonterminal
  | "authenticated" | "canceled" | "timed_out" | "failed" | "interrupted";          // terminal
export type ClaudeLoginResult = { status: "success" | "failure" | "canceled"; code: string; message: string };
export type ClaudeLoginView = {
  operationId: string;
  phase: ClaudeLoginPhase;
  loginUrl: string | null;
  acceptsCode: boolean;
  deadlineAt: string;
  result: ClaudeLoginResult | null;
};

const CLAUDE_LOGIN_PHASES = new Set<ClaudeLoginPhase>([
  "starting", "awaiting_browser", "awaiting_code", "verifying", "canceling",
  "authenticated", "canceled", "timed_out", "failed", "interrupted",
]);
/** Phases in which the operation is still live: the client keeps fast-polling and
    the row keeps its login affordances until one of these clears. */
export const NONTERMINAL_CLAUDE_LOGIN_PHASES = new Set<ClaudeLoginPhase>([
  "starting", "awaiting_browser", "awaiting_code", "verifying", "canceling",
]);

/** Crash-safe validation of the supervisor's login summary. An unknown phase, a
    malformed field, or a non-object yields `null`, keeping stray payloads from
    breaking the accounts read. */
export function parseClaudeLogin(raw: unknown): ClaudeLoginView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.operationId !== "string") return null;
  if (typeof row.phase !== "string" || !CLAUDE_LOGIN_PHASES.has(row.phase as ClaudeLoginPhase)) return null;
  if (row.loginUrl !== null && typeof row.loginUrl !== "string") return null;
  if (typeof row.acceptsCode !== "boolean") return null;
  if (typeof row.deadlineAt !== "string") return null;
  let result: ClaudeLoginResult | null = null;
  if (row.result !== null && row.result !== undefined) {
    const r = row.result as Record<string, unknown>;
    if (r.status !== "success" && r.status !== "failure" && r.status !== "canceled") return null;
    if (typeof r.code !== "string" || typeof r.message !== "string") return null;
    result = { status: r.status, code: r.code, message: r.message };
  }
  return {
    operationId: row.operationId,
    phase: row.phase as ClaudeLoginPhase,
    loginUrl: (row.loginUrl as string | null) ?? null,
    acceptsCode: row.acceptsCode,
    deadlineAt: row.deadlineAt,
    result,
  };
}

/** Sanitized error copy (C7): the client renders i18n keyed on `result.code` /
    route `code`. Raw server messages stay private, and unknown codes fall back
    to a generic actionable line. */
export type ClaudeLoginErrKey =
  | "accounts.claudeLogin.err.timed_out"
  | "accounts.claudeLogin.err.interrupted"
  | "accounts.claudeLogin.err.verification_failed"
  | "accounts.claudeLogin.err.input_failed"
  | "accounts.claudeLogin.err.login_busy"
  | "accounts.claudeLogin.err.generic";
export function claudeLoginErrKey(code: string | null | undefined): ClaudeLoginErrKey {
  switch (code) {
    case "timed_out": return "accounts.claudeLogin.err.timed_out";
    case "interrupted": return "accounts.claudeLogin.err.interrupted";
    case "verification_failed": return "accounts.claudeLogin.err.verification_failed";
    case "input_failed": return "accounts.claudeLogin.err.input_failed";
    case "login_busy": return "accounts.claudeLogin.err.login_busy";
    default: return "accounts.claudeLogin.err.generic";
  }
}

/** The failure line a sign-in row shows. A code without copy of its own is
    named in it (#2167): "could not start" alone gave the operator nothing to
    act on or report. */
export function claudeLoginErrorText(t: TFunction, code: string | null | undefined): string {
  const key = claudeLoginErrKey(code);
  return key === "accounts.claudeLogin.err.generic" && code
    ? t("accounts.claudeLogin.err.genericWithCode", { code })
    : t(key);
}

/** One quota window (5h session or weekly) of an account, projected for the
    Accounts panel: how much is spent and when it resets. `resetsAt` is Unix
    seconds, or null when the engine did not report it. `windowMinutes` is the
    horizon the engine declared for this window, which the row is labelled by
    (issue #606); null when the engine did not declare one. `observedAt` keeps
    the selected window's Unix timestamp through the client parsing seam. The
    field remains optional for callers constructing legacy account fixtures;
    parsed server payloads always normalize it to a timestamp or null. */
export type AccountLimitWindow = { usedPercent: number; resetsAt: number | null; windowMinutes: number | null; observedAt?: number | null; source?: LimitWindowSource };

/** Per-account quota detail surfaced in the Accounts panel (issue #40): the
    session and weekly windows with reset times, plus how fresh the read is.
    Every capacity chip is reconciled from these windows. */
/** A model tier's weekly window (issues #1358, #1796, #1839): a weekly window
    that also names the bucket the provider meters it under (`opus` for
    `seven_day_opus`), plus the provider's own human label for it when one was
    sent — the label is what the row shows, never a codenamed bucket key. */
export type AccountTierLimitWindow = AccountLimitWindow & { tier: string; label?: string | null };

export type AccountLimits = {
  freshness: "fresh" | "stale";
  session: AccountLimitWindow | null;
  weekly: AccountLimitWindow | null;
  /** One entry per model tier the account reports; empty when it reports none. */
  tiers?: AccountTierLimitWindow[];
  /** ISO timestamp of the read these numbers come from, when the route sent one. */
  checkedAt?: string | null;
};

/** Usage-limit reset credits an account holds (issue #1373). `expiresAt` is
    the soonest expiry among them in Unix seconds, or null. */
export type AccountResetCredits = { availableCount: number; expiresAt: number | null };

export type AccountAuthHealth = "authenticated" | "signed_out" | "unknown" | "error";

/** One weekly window at or over its ceiling, as the account route reports it. */
export interface AccountOverCeiling {
  window: string;
  usedPercent: number;
  ceiling: number;
  /** Unix seconds, or null when the reading names no reset. */
  resetsAt: number | null;
}

/** The operator's reserve on an account, as the account route reports it
    (`src/lib/accounts/accountReserve.ts`). Times are Unix seconds. */
export interface AccountReserveView {
  shape: "ceiling" | "pace";
  percent: number;
  daytime: { start: number; end: number } | null;
  /** False inside the daytime window: the reserve does not apply now. */
  active: boolean;
  usedPercent: number | null;
  resetsAt: number | null;
  pacePerDay: number | null;
  todaySpend: number | null;
  /** New automatic work is refused on this account now. */
  blocks: boolean;
  until: number | null;
}

export type AccountOption = {
  spendCredits?: boolean;
  spendCreditsError?: boolean;
  paidCredits?: { balance: string | null; checkedAt: string | null } | null;
  id: string;
  label: string;
  /** Managed accounts own the sign-in/retry affordances; legacy ones never do. */
  kind?: "legacy" | "managed";
  /** Public endpoint configuration; the provider token never reaches this type. */
  provider?: { baseUrl: string; model: string; smallFastModel: string | null; customHeaderNames?: string[] };
  authPresent: boolean;
  /** The current reset-aware selector's unpinned choice for this panel context. */
  nextChosen?: boolean;
  /** The latest reading puts this account over its weekly ceiling (the
      default install-wide, the project's own inside a project panel). */
  overCeiling?: AccountOverCeiling;
  /** Every allowed account is over its ceiling, so this one, the least used,
      is the next pick anyway. */
  ceilingsIgnored?: boolean;
  /** The operator's reserve on this account, when one is set. */
  reserve?: AccountReserveView;
  authHealth?: AccountAuthHealth;
  /** Public subscription tier reported by the account read. */
  plan?: string | null;
  loginPending: boolean;
  loginState: ManagedAttemptState | "idle" | "authenticated";
  attemptState?: ManagedAttemptState | null;
  deviceAuth: DeviceAuth | null;
  /** Typed Claude login operation for this account, when one exists (issue #61). */
  login?: ClaudeLoginView | null;
  /** Session/weekly quota windows with reset times, when a read exists (issue #40). */
  limits?: AccountLimits | null;
  /** Reset credits at the last read (issue #1373, Codex only); null until a
      read that carried the summary has happened. */
  resetCredits?: AccountResetCredits | null;
  /** Projects this account is bound to (#1279). Empty means it is fenced to no
      project — which does not fence the account, it fences the projects: any
      project with no binding of its own may still use it. */
  projects?: { project: string; displayName: string }[];
};

/** Crash-safe: a malformed projects block renders as no bindings, never a throw. */
function parseBoundProjects(raw: unknown): { project: string; displayName: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.project !== "string" || !record.project.trim()) return [];
    return [{
      project: record.project,
      displayName: typeof record.displayName === "string" && record.displayName.trim() ? record.displayName : record.project,
    }];
  });
}

/** Crash-safe validation of one quota window. A malformed shape yields `null` so
    a stray payload never breaks the account row. */
function parseLimitWindow(raw: unknown): AccountLimitWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.usedPercent !== "number" || !Number.isFinite(record.usedPercent)) return null;
  const resetsAt = typeof record.resetsAt === "number" && Number.isFinite(record.resetsAt) ? record.resetsAt : null;
  const windowMinutes = typeof record.windowMinutes === "number" && Number.isFinite(record.windowMinutes) ? record.windowMinutes : null;
  const observedAt = typeof record.observedAt === "number" && Number.isFinite(record.observedAt) ? record.observedAt : null;
  const source = record.source === "live" || record.source === "transcript" || record.source === "cache" || record.source === "unavailable" || record.source === "account"
    ? record.source
    : undefined;
  return { usedPercent: record.usedPercent, resetsAt, windowMinutes, observedAt, ...(source ? { source } : {}) };
}

/** Crash-safe projection of the route's per-account `limits` block. An `unavailable`
    (or absent) read yields `null` so the row shows no limits detail at all; a
    fresh/stale read keeps whichever windows validated. */
export function parseAccountLimits(raw: unknown): AccountLimits | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const freshness = record.state === "fresh" ? "fresh" : record.state === "stale" ? "stale" : null;
  if (!freshness) return null;
  const session = parseLimitWindow(record.session);
  const weekly = parseLimitWindow(record.weekly);
  const tiers = (Array.isArray(record.tiers) ? record.tiers : record.flagship ? [record.flagship] : [])
    .flatMap((raw) => {
      const window = parseTierLimitWindow(raw);
      return window ? [window] : [];
    });
  if (!session && !weekly && !tiers.length) return null;
  const checkedAt = typeof record.checkedAt === "string" && Number.isFinite(Date.parse(record.checkedAt)) ? record.checkedAt : null;
  return { freshness, session, weekly, ...(tiers.length ? { tiers } : {}), checkedAt };
}

/** A tier window needs a tier name on top of a valid window; anything else is
    no tier bucket, and the row simply does not render. */
function parseTierLimitWindow(raw: unknown): AccountTierLimitWindow | null {
  const window = parseLimitWindow(raw);
  if (!window) return null;
  const tier = (raw as { tier?: unknown }).tier;
  if (typeof tier !== "string" || !tier.trim()) return null;
  const label = (raw as { label?: unknown }).label;
  return { ...window, tier, ...(typeof label === "string" && label.trim() ? { label } : {}) };
}

/** Crash-safe read of the route's `resetCredits` block; null means the count
    is not known yet, never zero. */
export function parseResetCredits(raw: unknown): AccountResetCredits | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.availableCount !== "number" || !Number.isInteger(record.availableCount) || record.availableCount < 0) return null;
  const expiresAt = typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt) ? record.expiresAt : null;
  return { availableCount: record.availableCount, expiresAt };
}

/** The observation-derived half of one account row — auth health, plan, quota
    windows and reset credits — exactly as `GET /api/accounts`, the per-account
    re-read (#1418) and the reset-credit redemption (#1373) all send it, so one
    parse serves the list read and the in-place card updates alike. */
export function observedAccountFields(raw: unknown, authPresent: boolean): Pick<AccountOption, "authHealth" | "plan" | "limits" | "resetCredits" | "spendCredits" | "paidCredits"> {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as { auth?: unknown; limits?: unknown; resetCredits?: unknown; paidCredits?: unknown; spendCredits?: unknown };
  const auth = typeof record.auth === "object" && record.auth !== null
    ? record.auth as { state?: unknown; plan?: unknown }
    : null;
  const authState = auth?.state;
  const authHealth: AccountAuthHealth = authState === "authenticated" || authState === "signed_out" || authState === "unknown" || authState === "error"
    ? authState
    : authPresent ? "unknown" : "signed_out";
  const plan = typeof auth?.plan === "string" && auth.plan.trim() ? auth.plan : null;
  const paid = record.paidCredits && typeof record.paidCredits === "object" ? record.paidCredits as Record<string, unknown> : null;
  return { ...(Object.hasOwn(record, "spendCredits") ? { spendCredits: record.spendCredits === true } : {}),
    ...(Object.hasOwn(record, "paidCredits") ? { paidCredits: paid ? { balance: typeof paid.balance === "string" ? paid.balance : null, checkedAt: typeof paid.checkedAt === "string" ? paid.checkedAt : null } : null } : {}),
    authHealth, plan, limits: parseAccountLimits(record.limits), resetCredits: parseResetCredits(record.resetCredits) };
}
export type AccountLoadState = "loading" | "ready" | "error";
export type AccountOperation = "refresh" | "add" | "switch" | "login" | "remove" | "restore" | "cleanup" | "terminal" | "refreshLimits" | "resetCredit" | "hide" | "show";

/** The per-card limits actions (issues #1418, #1373) run one at a time and
    keep the rest of the panel usable; this names the card and the action. */
export type LimitsAction = { accountId: string; operation: "refreshLimits" | "resetCredit" };

/** A retry action carries exactly the identifier its endpoint needs. */
export type AccountRetryAction =
  | { type: "retry"; kind: "refresh" }
  | { type: "retry"; kind: "add"; label: string }
  | { type: "retry"; kind: "switch"; accountId: string }
  | { type: "retry"; kind: "loginRetry"; accountId: string };

export type AccountNoticeKey =
  | "accounts.refreshFailed" | "accounts.switchFailed" | "accounts.addFailed" | "accounts.loginOpened"
  | "accounts.claudeLoginStarted"
  | "accounts.terminalCopied" | "accounts.terminalFailed"
  | "accounts.limitsRefreshFailed"
  | "accounts.resetUsed" | "accounts.resetNone" | "accounts.resetNothing" | "accounts.resetFailed"
  | "accounts.removed.restoreFailed"
  | "accounts.inactive.hideFailed" | "accounts.inactive.showFailed" | "accounts.inactive.defaultRefused"
  | ClaudeLoginErrKey;

export interface AccountNotice {
  kind: "error" | "success";
  operation: AccountOperation;
  messageKey: AccountNoticeKey;
  target?: string;
  /** Server-reported failure text (the route's `detail`), shown verbatim so a
      switch failure names its actual cause instead of only the generic copy. */
  detail?: string;
  action: AccountRetryAction | null;
}

/** Why a removal did not happen (issue #1857): one per server answer, so the
    dialog says what to do about each instead of one sentence for all of them. */
export type AccountRefusalReason =
  | "live_sessions" | "login_pending" | "queued_pin" | "current_conversations"
  | "unsafe_home" | "archive_unavailable" | "accounts_locked" | "unknown_account"
  | "removal_failed" | "no_answer";

const BLOCKER_REASONS = new Set<AccountRefusalReason>(["live_sessions", "login_pending", "queued_pin", "current_conversations"]);
const CODE_REASONS = new Set<AccountRefusalReason>(["unsafe_home", "archive_unavailable", "accounts_locked", "unknown_account", "removal_failed"]);
/** A refusal block draws at most this many blocker lines. */
export const MAX_REFUSAL_REASONS = 3;

/** One piece of live work a refusal names, with the conversation where it is
    stopped or moved to another account. */
export interface AccountRemovalLiveWork {
  conversationId: string | null;
  path: string | null;
  title: string | null;
}

export interface AccountRemovalRefusal {
  accountId: string;
  label: string;
  reasons: AccountRefusalReason[];
  /** The live work behind `live_sessions`/`current_conversations`: the first
      few named, `sessionCount` all of them. */
  sessions?: AccountRemovalLiveWork[];
  sessionCount?: number;
  /** The archive destination `archive_unavailable` names. */
  archive?: string;
  /** The failed filesystem step's errno, for `removal_failed`. */
  errno?: string;
}

/** What a successful removal moved, as the DELETE answers it. */
export interface AccountRemovalSummary {
  accountId: string;
  label: string;
  archive: string | null;
  files: number;
  bytes: number;
  conversations: number;
  pins: number;
  deliveries: number;
  migrations: number;
  /** `pending`: the sign-in file is still inside the archive (`cleanupPending`);
      `deleted`: a later clean-up took it out. */
  credential: "clean" | "pending" | "deleted";
  /** Project bindings that named the account and went with it. */
  bindings: number;
  /** Set for the engine's own default home: Delegatus only stopped listing
      it, the files at this path stay, and it can be shown again. */
  hiddenHome: string | null;
  /** The answer to Show again, while the summary is up. */
  restored?: "done" | "failed";
}

/** The clean-up answer: `removed[]`, `unresolved[]` and, once the server moves
    retired-in-place homes, `archived[]`. */
export interface AccountCleanupReport {
  removed: string[];
  unresolved: string[];
  archived: Array<{ id: string; files: number; bytes: number }>;
}

/** The one removal answer the dialog shows: a refusal inside the refused row,
    a summary or a clean-up result in the footer slot. */
export type AccountRemovalOutcome =
  | { kind: "refused"; refusal: AccountRemovalRefusal }
  | { kind: "removed"; summary: AccountRemovalSummary }
  | { kind: "cleanup"; report: AccountCleanupReport }
  | { kind: "cleanupFailed" };

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Maps a refused DELETE answer to its reasons; `body` null means no answer. */
export function removalRefusalOf(accountId: string, label: string, status: number | null, body: unknown): AccountRemovalRefusal {
  const base = { accountId, label };
  if (status === null) return { ...base, reasons: ["no_answer"] };
  const record = (body ?? {}) as { code?: unknown; blockers?: unknown; archive?: unknown; errno?: unknown; sessions?: unknown; sessionCount?: unknown };
  if (record.code === "account_removal_blocked") {
    const reasons = [...new Set(strings(record.blockers))].filter((item): item is AccountRefusalReason => BLOCKER_REASONS.has(item as AccountRefusalReason));
    if (reasons.length === 0) return { ...base, reasons: ["removal_failed"] };
    const sessions = liveWorkOf(record.sessions);
    return {
      ...base,
      reasons: reasons.slice(0, MAX_REFUSAL_REASONS),
      ...(sessions.length > 0 ? { sessions, sessionCount: Math.max(sessions.length, count(record.sessionCount)) } : {}),
    };
  }
  const code = typeof record.code === "string" && CODE_REASONS.has(record.code as AccountRefusalReason) ? record.code as AccountRefusalReason : "removal_failed";
  return {
    ...base,
    reasons: [code],
    ...(code === "archive_unavailable" && typeof record.archive === "string" && record.archive ? { archive: record.archive } : {}),
    ...(code === "removal_failed" && typeof record.errno === "string" && record.errno ? { errno: record.errno } : {}),
  };
}

/** A refusal names at most this many pieces of live work. */
const MAX_LIVE_WORK = 5;

function liveWorkOf(value: unknown): AccountRemovalLiveWork[] {
  if (!Array.isArray(value)) return [];
  const text = (field: unknown) => typeof field === "string" && field.trim() ? field : null;
  return value.flatMap((raw) => {
    const item = (raw ?? {}) as { conversationId?: unknown; path?: unknown; title?: unknown };
    const work = { conversationId: text(item.conversationId), path: text(item.path), title: text(item.title) };
    return work.conversationId || work.path ? [work] : [];
  }).slice(0, MAX_LIVE_WORK);
}

/** Reads a 200 DELETE answer into the summary; a missing number reads as zero. */
export function removalSummaryOf(accountId: string, label: string, body: unknown): AccountRemovalSummary {
  const record = (body ?? {}) as { moved?: { archive?: unknown; files?: unknown; bytes?: unknown }; hidden?: { home?: unknown }; conversationsRewritten?: unknown; pinsCleared?: unknown; deliveriesDropped?: unknown; migrationsSettled?: unknown; cleanupPending?: unknown; bindingsCleared?: unknown };
  return {
    accountId,
    label,
    archive: typeof record.moved?.archive === "string" && record.moved.archive ? record.moved.archive : null,
    files: count(record.moved?.files),
    bytes: count(record.moved?.bytes),
    conversations: count(record.conversationsRewritten),
    pins: count(record.pinsCleared),
    deliveries: count(record.deliveriesDropped),
    migrations: count(record.migrationsSettled),
    credential: record.cleanupPending === true ? "pending" : "clean",
    bindings: count(record.bindingsCleared),
    hiddenHome: typeof record.hidden?.home === "string" && record.hidden.home ? record.hidden.home : null,
  };
}

export function cleanupReportOf(body: unknown): AccountCleanupReport {
  const record = (body ?? {}) as { removed?: unknown; unresolved?: unknown; archived?: unknown };
  const archived = Array.isArray(record.archived)
    ? record.archived.flatMap((raw) => {
      const item = raw as { id?: unknown; files?: unknown; bytes?: unknown } | null;
      return typeof item?.id === "string" ? [{ id: item.id, files: count(item.files), bytes: count(item.bytes) }] : [];
    })
    : [];
  return { removed: strings(record.removed), unresolved: strings(record.unresolved), archived };
}

export function accountNoticeText(t: TFunction, notice: AccountNotice): string {
  // A single carrier field feeds both the codex `{target}` copy and the claude
  // `{label}` copy; interpolate() only substitutes placeholders the message uses.
  const message = notice.target ? t(notice.messageKey, { target: notice.target, label: notice.target }) : t(notice.messageKey);
  return notice.detail ? `${message} — ${notice.detail}` : message;
}

export function pendingDeviceAuth(accounts: AccountOption[]): DeviceAuth | null {
  return accounts.find((account) => account.loginPending)?.deviceAuth ?? null;
}

/** The account controls are always useful: they create a recoverable path while
    loading, with no quota payload, and after a failed account request. */
export type AccountSwitchView = "switch" | "loading" | "error";
export function accountSwitchView(accounts: AccountOption[], status: AccountLoadState): AccountSwitchView {
  if (accounts.length) return "switch";
  return status === "error" ? "error" : "loading";
}

/** The account entry point never disappears: loading, empty limits, and failed
    reads all keep a recoverable trigger visible. */
export function accountEntryPointVisible(_hasLimits: boolean, _status: AccountLoadState): boolean {
  void _hasLimits;
  void _status;
  return true;
}

/** An engine's own default home the operator removed: Delegatus no longer
    lists it, and account setup offers it back. */
export interface HiddenAccount {
  id: string;
  label: string;
}

export interface EngineAccountsSnapshot {
  /** Accounts that take work. Every picker, badge and sign-in prompt reads this. */
  accounts: AccountOption[];
  /** Accounts the operator hid («Сховати»), for the accounts panel's collapsed
      «Неактивні» group only. No other surface lists or prompts for them.
      Every store read sets it; a hand-built state may leave it out. */
  inactive?: AccountOption[];
  /** Removed default homes, offered back beside the add-account form. */
  hidden: HiddenAccount[];
  active: string;
  /** Changes for each optimistic, confirmed, or reverted account identity. */
  identityVersion: number;
  status: AccountLoadState;
  /** Whether the engine's command resolves, as the last answered read said; absent before it. */
  cli?: "found" | "missing" | null;
  notice: AccountNotice | null;
  challenge: DeviceAuth | null;
  mutation: AccountOperation | null;
  /** Draining account-migration intent for this engine, or null. */
  migration: EngineMigration | null;
  /** Per-engine auto-balance status, or null when the coordinator is absent.
      Presence also signals the migration coordinator is available. */
  autoBalance: AutoBalance | null;
  /** The one per-card limits action in flight, or null (#1418, #1373). */
  limitsBusy: LimitsAction | null;
  /** Bumps when a card's limits changed through one of those actions, so the
      limits footer re-reads its own payload for the same account. */
  limitsVersion: number;
  /** The account a removal is in flight for, or null. */
  removing: string | null;
  /** The last removal or clean-up answer, until dismissed (#1857). */
  removal: AccountRemovalOutcome | null;
}

export interface EngineAccountsState extends EngineAccountsSnapshot {
  engine: Engine;
  setSpendCredits?: (accountId: string, enabled: boolean) => Promise<boolean>;
  refresh: () => Promise<boolean>;
  add: (label: string) => Promise<boolean>;
  retryNotice: () => Promise<boolean>;
  /** Selects the account used by future engine launches. Existing transcript
      ownership and running panes remain unchanged. */
  select: (id: string) => Promise<boolean>;
  /** Submits the pasted authorization code for a Claude login operation
      (claude only; codex resolves `false`). Optimistically enters `verifying`. */
  submitLoginCode: (operationId: string, code: string) => Promise<boolean>;
  /** Cancels an in-flight Claude login operation (claude only). Optimistic
      `canceling`; the account row is never removed. */
  cancelLogin: (operationId: string) => Promise<boolean>;
  /** Restarts sign-in for an existing managed Claude account (claude only) —
      recovers a canceled/failed/broken account without deleting it. */
  retryLogin: (accountId: string) => Promise<boolean>;
  /** Removes one account (Main is only hidden); its answer lands on `removal`. */
  remove: (accountId: string) => Promise<boolean>;
  /** Hides an account from work («Сховати») or shows it again; its row moves
      between `accounts` and `inactive` at once and back on a refusal. */
  setInactive?: (accountId: string, inactive: boolean) => Promise<boolean>;
  /** Lists a hidden Main again, from the removal summary or from account
      setup; the summary, when open, says how it went, else the notice line. */
  restore: (accountId: string) => Promise<boolean>;
  /** Cleans up leftovers (failed sign-in folders, retired homes); the report
      lands on `removal`, or, while a summary waits on its sign-in file, marks
      that file deleted. */
  cleanupOrphans: () => Promise<boolean>;
  /** Closes the refusal, summary or clean-up card. */
  dismissRemoval: () => void;
  /** Copies the account-bound agent CLI command (for a terminal/tmux on the
      operator's machine) to the clipboard; the notice echoes the command. */
  copyTerminalCommand: (accountId: string) => Promise<boolean>;
  /** Re-reads one account's live limits now (#1418) and merges the reading
      into its card: `Checked`, the windows and the rate-limit line move. */
  refreshLimits: (accountId: string) => Promise<boolean>;
  /** Redeems one usage-limit reset credit on a Codex account (#1373) — no
      confirmation step — and shows the new window the provider answers with. */
  useResetCredit: (accountId: string) => Promise<boolean>;
  /** Draws an edit of an existing account's label and endpoint on every row
      at once (audit B32); the answer takes the drawn values back. A read that
      lands meanwhile replaces them with the server's. */
  drawAccount?: (accountId: string, patch: Pick<AccountOption, "label" | "provider">) => () => void;
}

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const currentGlobalFetch: Fetcher = (input, init) => globalThis.fetch(input, init);

export interface EngineAccountsStoreOptions {
  fetcher?: Fetcher;
  timeoutMs?: number;
}

export interface EngineAccountsStore extends EngineAccountsState {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => EngineAccountsSnapshot;
}

const INITIAL_SNAPSHOT: EngineAccountsSnapshot = {
  accounts: [],
  inactive: [],
  hidden: [],
  active: "",
  identityVersion: 0,
  status: "loading",
  notice: null,
  challenge: null,
  mutation: null,
  migration: null,
  autoBalance: null,
  limitsBusy: null,
  limitsVersion: 0,
  removing: null,
  removal: null,
};

interface EngineResponse {
  active: string;
  cli: "found" | "missing" | null;
  accounts: AccountOption[];
  inactive: AccountOption[];
  hidden: HiddenAccount[];
  migration: EngineMigration | null;
  autoBalance: AutoBalance | null;
}

function accountResponse(body: unknown, engine: Engine): EngineResponse {
  const section = (body as Record<string, unknown> | null)?.[engine] as { active?: unknown; cli?: unknown; accounts?: unknown; inactive?: unknown; hidden?: unknown; migration?: unknown; autoBalance?: unknown } | undefined;
  if (typeof section?.active !== "string" || !Array.isArray(section.accounts)) throw new Error("accounts response invalid");
  const row = (raw: unknown): AccountOption => {
    const account = raw as AccountOption & { login?: unknown };
    const login = engine === "claude" ? parseClaudeLogin(account.login) : null;
    // The phase is authoritative for pending state (C3): a nonterminal login
    // keeps the row pending even when the server's raw `loginPending` lags.
    const loginPending = login ? NONTERMINAL_CLAUDE_LOGIN_PHASES.has(login.phase) : account.loginPending === true;
    return { ...account, nextChosen: (raw as { nextChosen?: unknown }).nextChosen === true, ...observedAccountFields(raw, account.authPresent), login, loginPending, projects: parseBoundProjects((raw as { projects?: unknown }).projects) };
  };
  const accounts = section.accounts.map(row);
  /* An older server sends no `inactive`: nothing is hidden then. A hidden row
     the server also listed as active is shown, never dropped. */
  const inactive = (Array.isArray(section.inactive) ? section.inactive.map(row) : [])
    .filter((account) => !accounts.some((listed) => listed.id === account.id));
  return {
    active: section.active,
    cli: section.cli === "found" || section.cli === "missing" ? section.cli : null,
    accounts,
    inactive,
    hidden: hiddenAccountsOf(section.hidden),
    migration: parseEngineMigration(section.migration),
    autoBalance: parseAutoBalance(section.autoBalance),
  };
}

/** The removed default homes an accounts answer offers back. */
export function hiddenAccountsOf(value: unknown): HiddenAccount[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const item = (raw ?? {}) as { id?: unknown; label?: unknown };
    return typeof item.id === "string" && item.id && typeof item.label === "string" ? [{ id: item.id, label: item.label }] : [];
  });
}

function refreshFailure(): AccountNotice {
  return { kind: "error", operation: "refresh", messageKey: "accounts.refreshFailed", action: { type: "retry", kind: "refresh" } };
}

function addFailure(label: string): AccountNotice {
  return { kind: "error", operation: "add", messageKey: "accounts.addFailed", action: { type: "retry", kind: "add", label } };
}

function codeOf(body: unknown): string | null {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

/** A failed Claude add maps the route `code` to sanitized copy (C7) while keeping
    the `add` retry action so the draft label survives (C10). */
function claudeAddFailure(code: string | null | undefined, label: string): AccountNotice {
  return { kind: "error", operation: "add", messageKey: claudeLoginErrKey(code), action: { type: "retry", kind: "add", label } };
}

function switchFailure(accountId: string, detail?: string): AccountNotice {
  return { kind: "error", operation: "switch", messageKey: "accounts.switchFailed", ...(detail ? { detail } : {}), action: { type: "retry", kind: "switch", accountId } };
}

/** Carries the route's failure text through the select catch without losing
    it to the generic network-error path. */
class SwitchRequestError extends Error {
  constructor(readonly detail?: string) {
    super(detail ?? "account selection failed");
    this.name = "SwitchRequestError";
  }
}

/** The route's `detail` (real failure text) when present, else its `error`
    when that is more specific than the generic copy. */
function failureDetailOf(body: unknown): string | undefined {
  const record = body as { detail?: unknown; error?: unknown } | null;
  if (typeof record?.detail === "string" && record.detail) return record.detail;
  if (typeof record?.error === "string" && record.error && !/selection failed$/i.test(record.error)) return record.error;
  return undefined;
}

/** One narrow state store backs every account control of one engine. It owns
    read ordering, mutation serialization, timeout cleanup, and recovery state
    so a mounted Switchboard, footer, and Accounts panel can never diverge. */
export function createEngineAccountsStore(
  engine: Engine,
  { fetcher = currentGlobalFetch, timeoutMs = 10_000 }: EngineAccountsStoreOptions = {},
): EngineAccountsStore {
  const activeUrl = `/api/accounts/${engine}/active`;
  const addUrl = `/api/accounts/${engine}`;
  let snapshot = INITIAL_SNAPSHOT;
  let requestGeneration = 0;
  let activeRequest: AbortController | null = null;
  let mutationQueued = false;
  let mutationQueue = Promise.resolve();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollIntervalMs: number | null = null;
  const listeners = new Set<() => void>();
  /* A finished Claude sign-in is shown only by a tab that saw it (#2167): one
     this tab watched while it ran, or one on an account this tab started a
     sign-in for. A result left over from before a reload is history, and
     showing it as the row's state made a fresh "sign in" look like it did
     nothing whenever the new attempt ended the same way. */
  const watchedLogins = new Set<string>();
  const attemptedLogins = new Set<string>();
  const currentLogins = (accounts: AccountOption[]): AccountOption[] => accounts.map((account) => {
    const login = account.login;
    if (!login) return account;
    if (NONTERMINAL_CLAUDE_LOGIN_PHASES.has(login.phase)) {
      watchedLogins.add(login.operationId);
      return account;
    }
    return watchedLogins.has(login.operationId) || attemptedLogins.has(account.id) ? account : { ...account, login: null };
  });

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const setSnapshot = (next: EngineAccountsSnapshot) => {
    snapshot = next;
    updatePolling();
    emit();
  };
  const patchSnapshot = (patch: Partial<EngineAccountsSnapshot>) => setSnapshot({ ...snapshot, ...patch });
  const stopPolling = () => {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    pollIntervalMs = null;
  };
  /** The desired poll cadence, or `null` for none. A live Claude login polls
      fast (2 500 ms) so the browser link and code state land within a beat; a
      codex device login or a draining migration keeps the slower 10 000 ms. */
  const desiredIntervalMs = (): number | null => {
    if (listeners.size === 0) return null;
    /* A sign-in started from the «Неактивні» group polls like any other. */
    const rows = [...snapshot.accounts, ...snapshot.inactive ?? []];
    const fastLogin = rows.some(
      (account) => account.login != null && NONTERMINAL_CLAUDE_LOGIN_PHASES.has(account.login.phase),
    );
    if (fastLogin) return 2_500;
    if (rows.some((account) => account.loginPending) || snapshot.migration?.state === "draining") return 10_000;
    return null;
  };
  const updatePolling = () => {
    // Recompute only when the cadence class changes, so a steady phase never
    // resets the interval mid-cycle.
    const desired = desiredIntervalMs();
    if (desired === pollIntervalMs) return;
    stopPolling();
    if (desired !== null) {
      pollTimer = setInterval(() => void refresh(), desired);
      pollIntervalMs = desired;
    }
  };
  const abortRead = () => {
    requestGeneration += 1;
    activeRequest?.abort();
    activeRequest = null;
  };

  type SpendingWrite = { value: boolean; resolve: (ok: boolean) => void };
  const spendingWrites = new Map<string, { confirmed: boolean; queue: SpendingWrite[] }>();
  const spendingOverlay = (accounts: AccountOption[]) => accounts.map(account => {
    const pending = spendingWrites.get(account.id);
    const error = snapshot.accounts.find(row => row.id === account.id)?.spendCreditsError;
    return { ...account, ...(error ? { spendCreditsError: true } : {}),
      ...(pending ? { spendCredits: pending.queue.at(-1)?.value ?? pending.confirmed } : {}) };
  });
  const setSpendCredits = (accountId: string, enabled: boolean): Promise<boolean> => {
    const account = snapshot.accounts.find(row => row.id === accountId);
    if (engine !== "codex" || !account) return Promise.resolve(false);
    let writes = spendingWrites.get(accountId);
    const start = !writes;
    if (!writes) {
      writes = { confirmed: account.spendCredits === true, queue: [] };
      spendingWrites.set(accountId, writes);
    }
    const current = writes;
    const result = new Promise<boolean>(resolve => current.queue.push({ value: enabled, resolve }));
    abortRead();
    patchSnapshot({ accounts: spendingOverlay(snapshot.accounts).map(row => row.id === accountId ? { ...row, spendCreditsError: false } : row) });
    if (start) void (async () => {
      while (current.queue.length) {
        const write = current.queue[0]!;
        let ok = false;
        try {
          const response = await fetcher("/api/accounts/codex/spend-credits", { method: "PATCH", headers: { "content-type": "application/json" },
            body: JSON.stringify({ accountId, spendCredits: write.value }), signal: AbortSignal.timeout(timeoutMs) });
          if (!response.ok) throw new Error("paid spending update failed");
          const body = await response.json();
          if (body.accountId !== accountId || body.spendCredits !== write.value) throw new Error("paid spending reply mismatch");
          current.confirmed = write.value;
          ok = true;
        } catch { /* Keep the confirmed value and show the error on its row. */ }
        current.queue.shift();
        abortRead();
        patchSnapshot({ accounts: spendingOverlay(snapshot.accounts).map(row => row.id === accountId ? { ...row, spendCreditsError: !ok } : row) });
        write.resolve(ok);
      }
      spendingWrites.delete(accountId);
    })();
    return result;
  };

  const refresh = async (): Promise<boolean> => {
    abortRead();
    const generation = requestGeneration;
    const controller = new AbortController();
    activeRequest = controller;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher("/api/accounts", { signal: controller.signal });
      if (!response.ok) throw new Error("accounts request failed");
      const { active, cli, accounts, inactive, hidden, migration, autoBalance } = accountResponse(await response.json(), engine);
      if (generation !== requestGeneration) return false;
      activeRequest = null;
      const loginSucceeded = accounts.some((account) => {
        const previous = snapshot.accounts.find((candidate) => candidate.id === account.id)
          ?? snapshot.inactive?.find((candidate) => candidate.id === account.id);
        if (engine === "claude") return previous?.login && NONTERMINAL_CLAUDE_LOGIN_PHASES.has(previous.login.phase)
          && previous.login.operationId === account.login?.operationId && account.login.phase === "authenticated";
        return engine === "codex" && previous?.loginPending && !account.loginPending
          && (account.loginState === "completed" || account.loginState === "authenticated");
      });
      setSnapshot({
        ...snapshot,
        active,
        cli,
        accounts: spendingOverlay(currentLogins(accounts)),
        inactive: currentLogins(inactive),
        limitsVersion: snapshot.limitsVersion + (loginSucceeded ? 1 : 0),
        hidden,
        migration,
        autoBalance,
        challenge: pendingDeviceAuth(accounts),
        status: "ready",
        notice: snapshot.notice?.operation === "refresh" ? null : snapshot.notice,
      });
      return true;
    } catch {
      if (generation !== requestGeneration) return false;
      activeRequest = null;
      // A more specific notice already in flight survives a transient refresh
      // failure — only a refresh-owned or absent notice gets replaced by the
      // generic failure.
      const notice = snapshot.notice && snapshot.notice.operation !== "refresh" ? snapshot.notice : refreshFailure();
      setSnapshot({ ...snapshot, status: "error", notice });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  };

  /** Bound both headers and body. A lost mutation reply is reconciled by a
      fresh catalog read; the mutation itself is never replayed here. */
  const mutationRequest = async (url: string, init: RequestInit, budgetMs = timeoutMs): Promise<Response> => {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new DOMException("Account request timed out", "TimeoutError"));
      }, budgetMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await fetcher(url, { ...init, signal: controller.signal });
          const body = await response.arrayBuffer();
          return new Response(response.status === 204 || response.status === 205 || response.status === 304 ? null : body,
            { status: response.status, statusText: response.statusText, headers: response.headers });
        })(),
        expired,
      ]);
    } finally { clearTimeout(timeout!); }
  };

  const runMutation = (operation: AccountOperation, run: () => Promise<boolean>): Promise<boolean> => {
    if (mutationQueued || snapshot.mutation) return Promise.resolve(false);
    mutationQueued = true;
    patchSnapshot({ mutation: operation });
    const result = mutationQueue.then(run, run);
    mutationQueue = result.then(() => undefined, () => undefined);
    return result.finally(() => {
      mutationQueued = false;
      patchSnapshot({ mutation: null });
    });
  };

  const add = (label: string): Promise<boolean> => {
    const trimmed = label.trim();
    if (!trimmed) return Promise.resolve(false);
    return runMutation("add", async () => {
      try {
        const response = await fetcher(addUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: trimmed }),
        });
        const body = await response.json().catch(() => null) as {
          account?: { id?: unknown; label?: unknown; authPresent?: unknown; loginPending?: unknown };
          login?: unknown; target?: unknown; code?: unknown;
        } | null;
        if (engine === "claude") {
          // Claude's create returns 202 { account, login } — `target` is a
          // transitional field the new client ignores (Sol/Fable answer 1).
          if (!response.ok) {
            patchSnapshot({ notice: claudeAddFailure(codeOf(body), trimmed) });
            await refresh();
            return false;
          }
          const login = parseClaudeLogin(body?.login);
          if (typeof body?.account?.id !== "string" || typeof body.account.label !== "string" || !login) throw new Error("account creation failed");
          attemptedLogins.add(body.account.id);
          const created: AccountOption = {
            id: body.account.id,
            label: body.account.label,
            kind: "managed",
            authPresent: body.account.authPresent === true,
            login,
            loginPending: NONTERMINAL_CLAUDE_LOGIN_PHASES.has(login.phase),
            loginState: "pending",
            deviceAuth: null,
          };
          // Upsert by id so a raced refresh never duplicates the optimistic row.
          const accounts = snapshot.accounts.some((account) => account.id === created.id)
            ? snapshot.accounts.map((account) => (account.id === created.id ? { ...account, ...created } : account))
            : [...snapshot.accounts, created];
          patchSnapshot({
            accounts,
            challenge: pendingDeviceAuth(accounts),
            notice: { kind: "success", operation: "add", messageKey: "accounts.claudeLoginStarted", target: created.label, action: null },
          });
        } else {
          // Codex keeps the existing device-login contract: a string `target`.
          if (!response.ok || typeof body?.account?.id !== "string" || typeof body.account.label !== "string" || typeof body.target !== "string") throw new Error("account creation failed");
          const created: AccountOption = {
            id: body.account.id,
            label: body.account.label,
            authPresent: body.account.authPresent === true,
            loginPending: body.account.loginPending === true,
            loginState: body.account.loginPending === true ? "pending" : "idle",
            deviceAuth: null,
            login: null,
          };
          const accounts = snapshot.accounts.some((account) => account.id === created.id) ? snapshot.accounts : [...snapshot.accounts, created];
          patchSnapshot({
            accounts,
            challenge: pendingDeviceAuth(accounts),
            notice: { kind: "success", operation: "add", messageKey: "accounts.loginOpened", target: body.target, action: null },
          });
        }
      } catch {
        patchSnapshot({ notice: engine === "claude" ? claudeAddFailure(null, trimmed) : addFailure(trimmed) });
        await refresh();
        return false;
      }
      await refresh();
      return true;
    });
  };

  const select = (id: string): Promise<boolean> => {
    if (!id) return Promise.resolve(false);
    const target = snapshot.accounts.find((account) => account.id === id);
    if (!target?.authPresent || target.loginPending) return Promise.resolve(false);
    if (id === snapshot.active) {
      if (snapshot.notice?.operation === "switch") patchSnapshot({ notice: null });
      return refresh();
    }
    return runMutation("switch", async () => {
      const previous = snapshot.active;
      patchSnapshot({ active: id, identityVersion: snapshot.identityVersion + 1 });
      try {
        const response = await mutationRequest(activeUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, mode: "select" }),
        });
        if (!response.ok) {
          const detail = failureDetailOf(await response.json().catch(() => null));
          throw new SwitchRequestError(detail);
        }
      } catch (error) {
        const detail = error instanceof SwitchRequestError ? error.detail : undefined;
        patchSnapshot({ active: previous, identityVersion: snapshot.identityVersion + 1, notice: switchFailure(id, detail) });
        const refreshed = await refresh();
        if (refreshed && snapshot.active === id) {
          patchSnapshot({ identityVersion: snapshot.identityVersion + 1, notice: snapshot.notice?.operation === "switch" ? null : snapshot.notice });
          return true;
        }
        return false;
      }
      patchSnapshot({ identityVersion: snapshot.identityVersion + 1, notice: snapshot.notice?.operation === "switch" ? null : snapshot.notice });
      await refresh();
      return true;
    });
  };

  /** Optimistic in-place patch of one account's live login op, keyed by operation
      id, re-deriving `loginPending` from the new phase. */
  const patchAccountLogin = (operationId: string, updater: (login: ClaudeLoginView) => ClaudeLoginView) => {
    const accounts = snapshot.accounts.map((account) => {
      if (!account.login || account.login.operationId !== operationId) return account;
      const login = updater(account.login);
      return { ...account, login, loginPending: NONTERMINAL_CLAUDE_LOGIN_PHASES.has(login.phase) };
    });
    patchSnapshot({ accounts });
  };

  const submitLoginCode = (operationId: string, code: string): Promise<boolean> => {
    if (engine !== "claude") return Promise.resolve(false);
    const trimmed = code.trim();
    if (!trimmed) return Promise.resolve(false);
    return runMutation("login", async () => {
      // Optimistically enter verifying so the code field yields to a spinner and
      // no second submit is possible; the next refresh reconciles the truth.
      patchAccountLogin(operationId, (login) => ({ ...login, phase: "verifying", acceptsCode: false }));
      try {
        const response = await fetcher(`/api/accounts/claude/login/${encodeURIComponent(operationId)}/input`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: trimmed }),
        });
        if (!response.ok) {
          patchSnapshot({ notice: { kind: "error", operation: "login", messageKey: "accounts.claudeLogin.err.input_failed", action: null } });
          await refresh();
          return false;
        }
      } catch {
        patchSnapshot({ notice: { kind: "error", operation: "login", messageKey: "accounts.claudeLogin.err.input_failed", action: null } });
        await refresh();
        return false;
      }
      await refresh();
      return true;
    });
  };

  const cancelLogin = (operationId: string): Promise<boolean> => {
    if (engine !== "claude") return Promise.resolve(false);
    return runMutation("login", async () => {
      patchAccountLogin(operationId, (login) => ({ ...login, phase: "canceling", acceptsCode: false }));
      try {
        const response = await fetcher(`/api/accounts/claude/login/${encodeURIComponent(operationId)}`, { method: "DELETE" });
        if (!response.ok) throw new Error("cancel failed");
      } catch {
        // A failed cancel keeps the account and restores real state from the read.
        await refresh();
        return false;
      }
      await refresh();
      return true;
    });
  };

  const retryLogin = (accountId: string): Promise<boolean> => {
    if (engine !== "claude") return Promise.resolve(false);
    return runMutation("login", async () => {
      attemptedLogins.add(accountId);
      let failureCode: string | null = null;
      try {
        const response = await fetcher(addUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "retry", id: accountId }),
        });
        const body = await response.json().catch(() => null) as { account?: { id?: unknown }; login?: unknown } | null;
        if (response.status === 409) {
          // A stale client can miss a login started on another device. Hydrate
          // that operation immediately so fast polling and cancellation return.
          await refresh();
          patchSnapshot({ notice: { kind: "error", operation: "login", messageKey: "accounts.claudeLogin.err.login_busy", action: null } });
          return false;
        }
        const login = parseClaudeLogin(body?.login);
        if (response.status !== 202 || !login) {
          failureCode = codeOf(body);
          throw new Error("login retry failed");
        }
        // Replace the account's login op in place — the row is never removed (C8).
        const label = [...snapshot.accounts, ...snapshot.inactive ?? []].find((account) => account.id === accountId)?.label ?? accountId;
        const pending = (rows: AccountOption[]) => rows.map((account) =>
          account.id === accountId
            ? { ...account, login, authPresent: false, loginState: "pending" as const, loginPending: NONTERMINAL_CLAUDE_LOGIN_PHASES.has(login.phase) }
            : account,
        );
        patchSnapshot({
          accounts: pending(snapshot.accounts),
          inactive: pending(snapshot.inactive ?? []),
          notice: { kind: "success", operation: "login", messageKey: "accounts.claudeLoginStarted", target: label, action: null },
        });
      } catch {
        await refresh();
        /* The attempt the route refused is usually on the row already, with
           its reason and its own Retry; the notice is for the case where it
           is not (the route or the network failed before an attempt existed),
           and then it carries the route's code. */
        const row = [...snapshot.accounts, ...snapshot.inactive ?? []].find((account) => account.id === accountId);
        const shownOnRow = row?.login?.result?.status === "failure";
        patchSnapshot({
          notice: shownOnRow
            ? (snapshot.notice?.operation === "login" ? null : snapshot.notice)
            : {
                kind: "error",
                operation: "login",
                messageKey: "accounts.claudeLogin.err.generic",
                ...(failureCode ? { detail: failureCode } : {}),
                action: { type: "retry", kind: "loginRetry", accountId },
              },
        });
        return false;
      }
      await refresh();
      return true;
    });
  };

  const remove = (accountId: string): Promise<boolean> => {
    const label = snapshot.accounts.find((account) => account.id === accountId)?.label ?? accountId;
    return runMutation("remove", async () => {
      // A new attempt takes the previous answer's place.
      patchSnapshot({ removing: accountId, removal: null });
      let response: Response;
      try {
        response = await mutationRequest(addUrl, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: accountId }),
        }, timeoutMs * 6);
      } catch {
        patchSnapshot({ removing: null, removal: { kind: "refused", refusal: removalRefusalOf(accountId, label, null, null) } });
        await refresh();
        return false;
      }
      const body = await response.json().catch(() => null) as unknown;
      if (!response.ok) {
        patchSnapshot({ removing: null, removal: { kind: "refused", refusal: removalRefusalOf(accountId, label, response.status, body) } });
        await refresh();
        return false;
      }
      const accounts = snapshot.accounts.filter((account) => account.id !== accountId);
      patchSnapshot({
        accounts,
        challenge: pendingDeviceAuth(accounts),
        identityVersion: snapshot.identityVersion + 1,
        removing: null,
        removal: { kind: "removed", summary: removalSummaryOf(accountId, label, body) },
      });
      await refresh();
      return true;
    });
  };

  const setInactive = (accountId: string, inactive: boolean): Promise<boolean> => {
    if (engine !== "claude" && engine !== "codex") return Promise.resolve(false);
    return runMutation(inactive ? "hide" : "show", async () => {
      const hidden = snapshot.inactive ?? [];
      const from = inactive ? snapshot.accounts : hidden;
      const row = from.find((account) => account.id === accountId);
      if (!row) return false;
      const before = { accounts: snapshot.accounts, inactive: hidden };
      /* The row moves at once; a refusal puts it back and says why. */
      patchSnapshot(inactive
        ? { accounts: snapshot.accounts.filter((account) => account.id !== accountId), inactive: [...hidden, { ...row, nextChosen: false }] }
        : { inactive: hidden.filter((account) => account.id !== accountId), accounts: [...snapshot.accounts, row] });
      let code: string | null = null;
      try {
        const response = await mutationRequest("/api/accounts/inactive", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ engine, accountId, inactive }),
        });
        if (!response.ok) {
          code = codeOf(await response.json().catch(() => null));
          throw new Error("visibility change refused");
        }
      } catch {
        patchSnapshot({
          ...before,
          notice: {
            kind: "error",
            operation: inactive ? "hide" : "show",
            messageKey: code === "default_account" ? "accounts.inactive.defaultRefused" : inactive ? "accounts.inactive.hideFailed" : "accounts.inactive.showFailed",
            target: row.label,
            action: null,
          },
        });
        await refresh();
        return false;
      }
      if (snapshot.notice?.operation === "hide" || snapshot.notice?.operation === "show") patchSnapshot({ notice: null });
      patchSnapshot({ identityVersion: snapshot.identityVersion + 1 });
      await refresh();
      return true;
    });
  };

  const restore = (accountId: string): Promise<boolean> => {
    return runMutation("restore", async () => {
      const summary = snapshot.removal?.kind === "removed" && snapshot.removal.summary.accountId === accountId ? snapshot.removal.summary : null;
      const settle = (restored: "done" | "failed") => {
        if (summary) patchSnapshot({ removal: { kind: "removed", summary: { ...summary, restored } } });
      };
      /* The row is back at once, its sign-in unchecked until the refresh, and
         the offer is gone (audit B37); a refusal takes the row off and offers
         it again. "Already listed" (404) means it is back. */
      const offer = snapshot.hidden.find((account) => account.id === accountId) ?? { id: accountId, label: summary?.label ?? accountId };
      const drawn = !snapshot.accounts.some((account) => account.id === accountId);
      if (drawn) patchSnapshot({ accounts: [{ id: accountId, label: offer.label, kind: "legacy", authPresent: true, authHealth: "unknown", loginPending: false, loginState: "idle", deviceAuth: null }, ...snapshot.accounts] });
      patchSnapshot({ hidden: snapshot.hidden.filter((account) => account.id !== accountId) });
      settle("done");
      try {
        const response = await fetcher(addUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "restore", id: accountId }),
        });
        if (!response.ok && response.status !== 404) throw new Error("restore failed");
      } catch {
        patchSnapshot({
          accounts: drawn ? snapshot.accounts.filter((account) => account.id !== accountId) : snapshot.accounts,
          hidden: snapshot.hidden.some((account) => account.id === accountId) ? snapshot.hidden : [...snapshot.hidden, offer],
        });
        settle("failed");
        /* Offered from account setup, with no summary open, the failure is
           said in the panel's notice line. */
        if (!summary) patchSnapshot({ notice: { kind: "error", operation: "restore", messageKey: "accounts.removed.restoreFailed", action: null } });
        await refresh();
        return false;
      }
      settle("done");
      if (snapshot.notice?.operation === "restore") patchSnapshot({ notice: null });
      patchSnapshot({ identityVersion: snapshot.identityVersion + 1 });
      await refresh();
      return true;
    });
  };

  const drawAccount = (accountId: string, patch: Pick<AccountOption, "label" | "provider">): (() => void) => {
    const held = snapshot.accounts.find((account) => account.id === accountId);
    if (!held) return () => {};
    const drawn = { ...held, ...patch };
    patchSnapshot({ accounts: snapshot.accounts.map((account) => (account.id === accountId ? drawn : account)) });
    return () => {
      /* Only the drawn row goes back: a read that answered since is the server's. */
      if (snapshot.accounts.some((account) => account === drawn)) patchSnapshot({ accounts: snapshot.accounts.map((account) => (account === drawn ? held : account)) });
    };
  };

  const copyTerminalCommand = (accountId: string): Promise<boolean> => {
    const target = snapshot.accounts.find((account) => account.id === accountId);
    if (!target?.authPresent || target.loginPending) return Promise.resolve(false);
    return runMutation("terminal", async () => {
      try {
        const response = await fetcher(`/api/accounts/${engine}/terminal`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: accountId }),
        });
        const body = await response.json().catch(() => null) as { command?: unknown; detail?: unknown; error?: unknown } | null;
        if (!response.ok || typeof body?.command !== "string") {
          patchSnapshot({ notice: { kind: "error", operation: "terminal", messageKey: "accounts.terminalFailed", target: target.label, ...(failureDetailOf(body) ? { detail: failureDetailOf(body) } : {}), action: null } });
          return false;
        }
        // Clipboard write is best-effort (permissions, non-secure contexts):
        // the notice always echoes the command, so the operator can still
        // select it manually when the write is refused.
        try { await navigator.clipboard.writeText(body.command); } catch { /* echoed below */ }
        patchSnapshot({ notice: { kind: "success", operation: "terminal", messageKey: "accounts.terminalCopied", target: target.label, detail: body.command, action: null } });
        return true;
      } catch {
        patchSnapshot({ notice: { kind: "error", operation: "terminal", messageKey: "accounts.terminalFailed", target: target.label, action: null } });
        return false;
      }
    });
  };

  /** Merges a route's per-account block into the row it names; label, login
      and bindings come from the list read and stay. */
  const patchAccountObservation = (accountId: string, raw: unknown) => {
    patchSnapshot({
      accounts: snapshot.accounts.map((account) => account.id === accountId ? { ...account, ...observedAccountFields(raw, account.authPresent) } : account),
    });
  };

  const noticeCleared = (operation: AccountOperation): AccountNotice | null =>
    snapshot.notice?.operation === operation ? null : snapshot.notice;

  const refreshLimits = async (accountId: string): Promise<boolean> => {
    const target = snapshot.accounts.find((account) => account.id === accountId);
    if (!target || snapshot.limitsBusy) return false;
    patchSnapshot({ limitsBusy: { accountId, operation: "refreshLimits" }, notice: noticeCleared("refreshLimits") });
    const failed = (detail?: string) => patchSnapshot({
      limitsBusy: null,
      notice: { kind: "error", operation: "refreshLimits", messageKey: "accounts.limitsRefreshFailed", target: target.label, ...(detail ? { detail } : {}), action: null },
    });
    try {
      const response = await fetcher(`/api/accounts/${engine}/limits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: accountId }),
      });
      const body = await response.json().catch(() => null) as { account?: unknown; detail?: unknown; error?: unknown } | null;
      if (!response.ok || !body?.account) {
        failed(failureDetailOf(body));
        return false;
      }
      patchAccountObservation(accountId, body.account);
      patchSnapshot({ limitsBusy: null, limitsVersion: snapshot.limitsVersion + 1 });
      return true;
    } catch {
      failed();
      return false;
    }
  };

  const useResetCredit = async (accountId: string): Promise<boolean> => {
    const target = snapshot.accounts.find((account) => account.id === accountId);
    if (!target || engine !== "codex" || snapshot.limitsBusy) return false;
    patchSnapshot({ limitsBusy: { accountId, operation: "resetCredit" }, notice: noticeCleared("resetCredit") });
    const settle = (kind: AccountNotice["kind"], messageKey: AccountNoticeKey, detail?: string) => patchSnapshot({
      limitsBusy: null,
      notice: { kind, operation: "resetCredit", messageKey, target: target.label, ...(detail ? { detail } : {}), action: null },
    });
    try {
      const response = await fetcher("/api/accounts/codex/reset-credits", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // One key per click: a retry of the same click would reuse it, a new
        // click is a new attempt.
        body: JSON.stringify({ id: accountId, idempotencyKey: attemptKey() }),
      });
      const body = await response.json().catch(() => null) as { account?: unknown; code?: unknown; detail?: unknown; error?: unknown } | null;
      // Refused or not, the route answers with the reading it took, so the
      // card shows the window as it stands now.
      if (body?.account) {
        patchAccountObservation(accountId, body.account);
        patchSnapshot({ limitsVersion: snapshot.limitsVersion + 1 });
      }
      if (response.ok) {
        settle("success", "accounts.resetUsed");
        return true;
      }
      if (body?.code === "no_resets_available") settle("error", "accounts.resetNone");
      else if (body?.code === "nothing_to_reset") settle("error", "accounts.resetNothing");
      else settle("error", "accounts.resetFailed", failureDetailOf(body));
      return false;
    } catch {
      settle("error", "accounts.resetFailed");
      return false;
    }
  };

  const cleanupOrphans = (): Promise<boolean> => {
    return runMutation("cleanup", async () => {
      // A summary still waiting on its sign-in file keeps its place: the
      // clean-up is its "Finish clean-up" and only turns that line over.
      const waiting = snapshot.removal?.kind === "removed" && snapshot.removal.summary.credential === "pending" ? snapshot.removal.summary : null;
      try {
        const response = await fetcher(addUrl, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cleanupOrphans: true }),
        });
        if (!response.ok) throw new Error("orphan cleanup failed");
        const report = cleanupReportOf(await response.json().catch(() => null));
        if (waiting) {
          const stuck = report.unresolved.some((name) => name === waiting.accountId || name.startsWith(`${waiting.accountId}.`));
          patchSnapshot({ removal: { kind: "removed", summary: { ...waiting, credential: stuck ? "pending" : "deleted" } } });
        } else {
          patchSnapshot({ removal: { kind: "cleanup", report } });
        }
      } catch {
        if (!waiting) patchSnapshot({ removal: { kind: "cleanupFailed" } });
        await refresh();
        return false;
      }
      await refresh();
      return true;
    });
  };

  const dismissRemoval = (): void => {
    if (snapshot.removal) patchSnapshot({ removal: null });
  };

  const retryNotice = async (): Promise<boolean> => {
    const action = snapshot.notice?.action;
    if (!action) return false;
    switch (action.kind) {
      case "refresh":
        return refresh();
      case "add":
        return add(action.label);
      case "loginRetry":
        return retryLogin(action.accountId);
      case "switch":
        return select(action.accountId);
    }
  };

  return {
    engine,
    subscribe(listener) {
      listeners.add(listener);
      updatePolling();
      if (snapshot.status === "loading" && activeRequest === null) void refresh();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopPolling();
          abortRead();
        } else {
          updatePolling();
        }
      };
    },
    getSnapshot: () => snapshot,
    get accounts() { return snapshot.accounts; },
    get inactive() { return snapshot.inactive; },
    get hidden() { return snapshot.hidden; },
    get active() { return snapshot.active; },
    get identityVersion() { return snapshot.identityVersion; },
    get status() { return snapshot.status; },
    get notice() { return snapshot.notice; },
    get challenge() { return snapshot.challenge; },
    get mutation() { return snapshot.mutation; },
    get migration() { return snapshot.migration; },
    get autoBalance() { return snapshot.autoBalance; },
    get limitsBusy() { return snapshot.limitsBusy; },
    get limitsVersion() { return snapshot.limitsVersion; },
    get removing() { return snapshot.removing; },
    get removal() { return snapshot.removal; },
    refresh,
    setSpendCredits,
    add,
    retryNotice,
    select,
    submitLoginCode,
    cancelLogin,
    retryLogin,
    remove,
    setInactive,
    restore,
    cleanupOrphans,
    dismissRemoval,
    copyTerminalCommand,
    refreshLimits,
    useResetCredit,
    drawAccount,
  };
}

/** A fresh idempotency key per redemption attempt. */
function attemptKey(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return random ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

const stores: Record<Engine, EngineAccountsStore> = {
  codex: createEngineAccountsStore("codex"),
  claude: createEngineAccountsStore("claude"),
};

/** Drops both engine stores back to their pre-read state. Test-only: a store
    reads `/api/accounts` once per process (the first subscriber, see
    `subscribe`), so a case that needs its own payload — a selection that is
    signed out, for one (#1795) — cannot get it by answering the fetch
    differently. Product code never calls this. */
export function resetEngineAccountsStoresForTests(): void {
  stores.claude = createEngineAccountsStore("claude");
  stores.codex = createEngineAccountsStore("codex");
}

/** Shared per-engine account state for the Switchboard, limits footer, and the
    unified Accounts panel. Every surface of one engine reads one singleton. */
export function useEngineAccounts(engine: Engine): EngineAccountsState {
  const store = stores[engine];
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return {
    ...snapshot,
    engine,
    refresh: store.refresh,
    setSpendCredits: store.setSpendCredits,
    add: store.add,
    retryNotice: store.retryNotice,
    select: store.select,
    submitLoginCode: store.submitLoginCode,
    cancelLogin: store.cancelLogin,
    retryLogin: store.retryLogin,
    remove: store.remove,
    setInactive: store.setInactive,
    restore: store.restore,
    cleanupOrphans: store.cleanupOrphans,
    dismissRemoval: store.dismissRemoval,
    copyTerminalCommand: store.copyTerminalCommand,
    refreshLimits: store.refreshLimits,
    useResetCredit: store.useResetCredit,
    drawAccount: store.drawAccount,
  };
}

/** Moves whenever an engine's account set or choice changes (a removal, a
    restore, a switch), for surfaces that keep their own account-derived read. */
export function useAccountIdentityVersion(engine: Engine): number {
  const store = stores[engine];
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot().identityVersion, () => store.getSnapshot().identityVersion);
}

/** Moves whenever a fresh quota reading lands, for read-only views whose
    result depends on the currently permitted account's reset window. */
export function useAccountLimitsVersion(engine: Engine): number {
  const store = stores[engine];
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot().limitsVersion, () => store.getSnapshot().limitsVersion);
}

/** The name an account goes by on every surface that names it: its label, or its
    id for an account the list does not enumerate, such as the legacy home. A
    surface that names accounts by id beside one that names them by label made
    the operator map one to the other to confirm where the next message goes
    (#1846 critique). */
export function useAccountName(engine: Engine): (id: string) => string {
  const store = stores[engine];
  const { accounts } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return useMemo(() => {
    const labels = new Map(accounts.map((account) => [account.id, account.label]));
    return (id: string) => labels.get(id) || id;
  }, [accounts]);
}
