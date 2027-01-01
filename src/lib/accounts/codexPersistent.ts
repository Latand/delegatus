import { PERSISTENT_EFFORT, persistentModelRefusal } from "@/lib/agent/efforts";
import { codexCliVersion, versionHasPersistent } from "./codexCliPersistent";
import { codexModelEfforts, codexServiceTierCatalog } from "./codexServiceTiers";

type CatalogAccount = { id: string; home: string };
/** `fresh` asks the CLI again, as a launch itself does; `binary` is the one it runs. A
    command for the operator's own terminal runs a CLI this process may not reach: `cli: false`. */
type CheckOptions = { fresh?: boolean; binary?: string; cli?: false };

/** The accounts persistent mode cannot run on: all of them under a CLI that
    predates it, otherwise those whose own Codex model catalog does not list it for
    the model. A missing or older catalog lists nothing. */
export function accountsWithoutPersistent(accounts: readonly CatalogAccount[], model: string, options: CheckOptions = {}): string[] {
  const lacking = accounts.filter((account) => !codexModelEfforts(account.home, model)?.includes(PERSISTENT_EFFORT));
  return (lacking.length < accounts.length && options.cli !== false && !versionHasPersistent(codexCliVersion(options)) ? accounts : lacking).map((account) => account.id);
}

/** Why an explicit effort cannot run on any of `accounts`; null when one of them
    can take it. The sentence names the model and no account, so a member who is
    not shown the accounts may read it. */
export function persistentRefusal(accounts: readonly CatalogAccount[], engine: string, model: string | null | undefined, effort: unknown, options: CheckOptions = {}): string | null {
  if (effort !== PERSISTENT_EFFORT) return null;
  const refused = persistentModelRefusal(engine, model, effort);
  if (refused) return refused;
  if (accountsWithoutPersistent(accounts, model!, options).length < accounts.length) return null;
  return accounts.some((account) => codexModelEfforts(account.home, model!)?.includes(PERSISTENT_EFFORT))
    ? `persistent mode is not available for ${model}: the installed Codex CLI ${codexCliVersion({ binary: options.binary }) ?? "of an unknown version"} predates it; update the Codex CLI`
    : `persistent mode is not available for ${model}: the Codex model catalog of the account it would run on does not list it; update the Codex CLI or choose another account`;
}

/** An account's catalog as this installation can use it: without the mode where the CLI predates it. */
export function usableCodexCatalog(home: string): ReturnType<typeof codexServiceTierCatalog> {
  return codexServiceTierCatalog(home).map((row) => row.efforts?.includes(PERSISTENT_EFFORT) && !versionHasPersistent(codexCliVersion())
    ? { ...row, efforts: row.efforts.filter((effort) => effort !== PERSISTENT_EFFORT) } : row);
}

export class PersistentModeUnavailableError extends Error {
  readonly code = "persistent_unavailable";
}
