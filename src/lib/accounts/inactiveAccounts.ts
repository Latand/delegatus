import { withAccountMutationLockAsync } from "./accountMutation";
import { claudeInactiveAccountIds, setClaudeAccountInactive } from "./claude";
import { codexInactiveAccountIds, setCodexAccountInactive } from "./codex";

/**
 * Accounts the operator hid from work (the accounts panel's «Сховати»).
 *
 * Hiding is the operator's choice and nothing else sets it: an account whose
 * sign-in expired is skipped by its own automatic rule and stays listed. A
 * hidden account keeps its home, its sign-in and its project bindings. The
 * selection rule (`selectProjectAccount`) never picks it, a launch that names
 * it is refused with the structured `inactive` kind, and the accounts panel
 * lists it only in its collapsed «Неактивні» group, where it raises no sign-in
 * prompt until the operator presses one.
 *
 * A sign-in that completes for a hidden account shows it again at once, in the
 * same projects: its bindings were never removed.
 */

export type InactiveEngine = "claude" | "codex";

export function inactiveAccountIds(engine: InactiveEngine): Set<string> {
  return engine === "claude" ? claudeInactiveAccountIds() : codexInactiveAccountIds();
}

/** The engine default cannot be hidden: unpinned work that reaches the engine's
    own default would otherwise run on an account nobody may use. */
export class DefaultAccountHideRefusedError extends Error {
  constructor(readonly engine: InactiveEngine, readonly accountId: string) {
    super(`${engine} account ${accountId} is the default: make another account the default before hiding it`);
    this.name = "DefaultAccountHideRefusedError";
  }
}

/** A launch or a default switch named an account the operator hid. */
export class InactiveAccountChoiceError extends Error {
  constructor(readonly engine: InactiveEngine, readonly accountId: string) {
    super(`account hidden: ${engine} account ${accountId} is hidden by the operator; show it again before using it`);
    this.name = "InactiveAccountChoiceError";
  }
}

/**
 * Hides an account from work or shows it again. `defaultIds` names the
 * account(s) the engine currently treats as its default (the routed account
 * and the catalog's active one), read inside the same admission so a switch
 * that lands meanwhile cannot slip a hidden default through.
 */
export async function setAccountInactive(
  engine: InactiveEngine,
  accountId: string,
  inactive: boolean,
  defaultIds: () => readonly (string | null)[],
): Promise<void> {
  await withAccountMutationLockAsync(() => {
    if (inactive && defaultIds().includes(accountId)) throw new DefaultAccountHideRefusedError(engine, accountId);
    if (engine === "claude") setClaudeAccountInactive(accountId, inactive);
    else setCodexAccountInactive(accountId, inactive);
  }, { caller: "account visibility", holder: "account visibility change" });
}

/** True when a just-verified sign-in belongs to a hidden account. Synchronous,
 * so a sign-in of a visible account settles without an extra await. */
export function signedInAccountIsHidden(engine: InactiveEngine, accountId: string): boolean {
  try { return inactiveAccountIds(engine).has(accountId); } catch { return false; }
}

/**
 * Called by both sign-in supervisors once a sign-in is verified. A hidden
 * account the operator signed in from the «Неактивні» group returns to work at
 * once. Never fails the sign-in: the answer says whether it was shown.
 */
export async function showAccountAfterSignIn(engine: InactiveEngine, accountId: string): Promise<boolean> {
  try {
    if (!inactiveAccountIds(engine).has(accountId)) return false;
    await withAccountMutationLockAsync(() => {
      if (engine === "claude") setClaudeAccountInactive(accountId, false);
      else setCodexAccountInactive(accountId, false);
    }, { caller: "account sign-in", holder: "account visibility after sign-in" });
    return true;
  } catch (error) {
    console.warn(`[accounts] ${engine} account ${accountId} signed in but could not be shown again: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
