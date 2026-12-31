import { PERSISTENT_EFFORT, persistentModelRefusal } from "@/lib/agent/efforts";
import { codexModelEfforts } from "./codexServiceTiers";

type CatalogAccount = { id: string; home: string };

/** The accounts whose own Codex model catalog does not list persistent mode for
    the model. A missing or older catalog lists nothing. */
export function accountsWithoutPersistent(accounts: readonly CatalogAccount[], model: string): string[] {
  return accounts.filter((account) => !codexModelEfforts(account.home, model)?.includes(PERSISTENT_EFFORT)).map((account) => account.id);
}

/** Why an explicit effort cannot run on any of `accounts`; null when one of them
    can take it. The sentence names the model and no account, so a member who is
    not shown the accounts may read it. */
export function persistentRefusal(accounts: readonly CatalogAccount[], engine: string, model: string | null | undefined, effort: unknown): string | null {
  if (effort !== PERSISTENT_EFFORT) return null;
  return persistentModelRefusal(engine, model, effort)
    ?? (accountsWithoutPersistent(accounts, model!).length < accounts.length ? null
      : `persistent mode is not available for ${model}: the Codex model catalog of the account it would run on does not list it; update the Codex CLI or choose another account`);
}

export class PersistentModeUnavailableError extends Error {
  readonly code = "persistent_unavailable";
}
