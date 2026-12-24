import type { AccountOption } from "@/hooks/useEngineAccounts";

export type ProjectAccountsEngine = "claude" | "codex";
export interface NamedAccount { accountId: string; label: string }
/** Why the server knows an account cannot take work. */
export type UnfitReason = "signed_out" | "no_subscription" | "subscription_ended";

/** One engine's block of the project view served by /api/account-project-bindings. */
export interface ProjectAccountsEngineView {
  engine: ProjectAccountsEngine;
  nextChosenAccountId: string | null;
  /** False only when the server says no allowed account can take a launch. */
  launchable: boolean;
  restricted: boolean;
  allowed: NamedAccount[];
  carrying: NamedAccount[];
  /** True only when the server knows no conversation of this engine is at work in the project. */
  idle: boolean;
  /** Every account of the engine, hidden ones included. */
  accounts: NamedAccount[];
  /** The project's own list, or null when it has none. */
  bound: string[] | null;
  /** The workspace's list, which the project's own choice stays within. */
  workspace: string[] | null;
  /** Accounts whose open turn somebody put there by name. */
  named: { accountId: string; at: string; actor: "operator" | "agent"; how: "launch" | "move" }[];
  unfit: { accountId: string; reason: UnfitReason }[];
}

export interface ProjectAccountsView {
  project: string;
  engines: ProjectAccountsEngineView[];
}

const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value)
  ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && typeof item.accountId === "string" && item.accountId !== "")
  : [];
const accounts = (value: unknown): NamedAccount[] => records(value).map((item) => ({
  accountId: item.accountId as string,
  label: typeof item.label === "string" && item.label ? item.label : item.accountId as string,
}));
const ids = (value: unknown): string[] | null => {
  const list = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id !== "") : [];
  return list.length ? list : null;
};
const REASONS = new Set<unknown>(["signed_out", "no_subscription", "subscription_ended"] satisfies UnfitReason[]);

/** Crash-safe read of the route's project view; anything malformed is no view. */
export function parseProjectAccountsView(body: unknown): ProjectAccountsView | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.project !== "string" || !record.project) return null;
  const engines = record.engines;
  if (!engines || typeof engines !== "object") return null;
  const parsed = (["claude", "codex"] as const).flatMap((engine): ProjectAccountsEngineView[] => {
    const block = (engines as Record<string, unknown>)[engine];
    if (!block || typeof block !== "object") return [];
    const view = block as Record<string, unknown>;
    return [{
      engine,
      nextChosenAccountId: typeof view.nextChosenAccountId === "string" ? view.nextChosenAccountId : null,
      launchable: view.launchable !== false,
      restricted: view.restricted === true,
      allowed: accounts(view.allowed),
      carrying: accounts(view.carrying),
      idle: view.idle === true,
      accounts: accounts(view.accounts),
      bound: ids(view.bound),
      workspace: ids(view.workspace),
      named: records(view.named).flatMap((item) => typeof item.at === "string" && Number.isFinite(Date.parse(item.at)) ? [{
        accountId: item.accountId as string, at: item.at,
        actor: item.actor === "agent" ? "agent" as const : "operator" as const,
        how: item.how === "launch" ? "launch" as const : "move" as const,
      }] : []),
      unfit: records(view.unfit).flatMap((item) => REASONS.has(item.reason) ? [{ accountId: item.accountId as string, reason: item.reason as UnfitReason }] : []),
    }];
  });
  return { project: record.project, engines: parsed };
}

/** Why an account cannot take work, in the order the reasons matter; null for one that can. */
export type AccountObstacle = UnfitReason | "pending" | "provider_error" | "auth_error";

export function accountObstacle(account: AccountOption, unfit: ProjectAccountsEngineView["unfit"]): AccountObstacle | null {
  if (account.loginPending) return "pending";
  if (account.provider) return !account.authPresent || account.authHealth === "signed_out" || account.authHealth === "error" ? "provider_error" : null;
  const known = unfit.find((item) => item.accountId === account.id);
  if (known) return known.reason;
  if (!account.authPresent || account.authHealth === "signed_out") return "signed_out";
  return account.authHealth === "error" ? "auth_error" : null;
}

/** The choice a row's tick stands on. `ids: null` is any account, new ones included. */
export interface ProjectChoice {
  ids: string[] | null;
  /** The workspace decides and the project has no list of its own: nothing here is the project's to change. */
  inherited: boolean;
  workspace: string[] | null;
}

export function projectChoice(view: ProjectAccountsEngineView, draft: string[] | null | undefined): ProjectChoice {
  const chosen = draft === undefined ? view.bound : draft;
  const inherited = chosen === null && view.workspace !== null;
  return { ids: inherited ? view.workspace : chosen, inherited, workspace: view.workspace };
}

export function choiceAllows(choice: ProjectChoice, accountId: string): boolean {
  return (choice.ids === null || choice.ids.includes(accountId)) && (choice.workspace === null || choice.workspace.includes(accountId));
}

/**
 * The list after one tick. Taking an account out of "any" keeps every other
 * account of the catalog, and a list that names every account is still a list.
 * Null when it would leave the project no account of the catalog.
 */
export function toggledChoice(choice: ProjectChoice, accountId: string, catalog: readonly string[]): string[] | null {
  const kept = (choice.ids ?? catalog).filter((id) => id !== accountId);
  const next = choiceAllows(choice, accountId) ? kept : [...kept, accountId];
  return next.some((id) => catalog.includes(id) && choiceAllows({ ...choice, ids: next }, id)) ? next : null;
}
