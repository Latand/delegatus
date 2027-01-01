import { PERSISTENT_EFFORT, persistentModelRefusal } from "@/lib/agent/efforts";
import { codexCliVersion, readCodexCliVersion, versionHasPersistent } from "./codexCliPersistent";
import { codexModelEfforts, codexServiceTierCatalog } from "./codexServiceTiers";

type CatalogAccount = { id: string; home: string };
/** `binary` is the CLI that would run. `known` refuses while that CLI's version is not
    established, as a launch does; a choice made before it was ever asked is decided by the
    catalogs and checked again at the launch. `cli: false` looks at the catalogs alone. */
type CheckOptions = { binary?: string; known?: boolean; cli?: false };

function cliLacksMode(options: CheckOptions): boolean {
  if (options.cli === false) return false;
  const version = codexCliVersion(options);
  return version === undefined ? options.known === true : !versionHasPersistent(version);
}

/** The accounts persistent mode cannot run on: all of them under a CLI that
    predates it, otherwise those whose own Codex model catalog does not list it for
    the model. A missing or older catalog lists nothing. */
export function accountsWithoutPersistent(accounts: readonly CatalogAccount[], model: string, options: CheckOptions = {}): string[] {
  const lacking = accounts.filter((account) => !codexModelEfforts(account.home, model)?.includes(PERSISTENT_EFFORT));
  return (lacking.length < accounts.length && cliLacksMode(options) ? accounts : lacking).map((account) => account.id);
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

/** The same question for a launch: the executable that will run is asked now, off the event loop. */
export async function launchPersistentRefusal(accounts: readonly CatalogAccount[], engine: string, model: string | null | undefined, effort: unknown, binary?: string): Promise<string | null> {
  if (effort !== PERSISTENT_EFFORT) return null;
  await readCodexCliVersion({ binary, fresh: true });
  return persistentRefusal(accounts, engine, model, effort, { binary, known: true });
}

/** Asks the CLI before an offer of the mode is drawn or judged. Only where a catalog lists
    the mode at all: elsewhere the answer changes nothing and nobody waits for it. */
export async function askCliForModeOffer(accounts: readonly Pick<CatalogAccount, "home">[]): Promise<void> {
  if (accounts.some((account) => codexServiceTierCatalog(account.home).some((row) => row.efforts?.includes(PERSISTENT_EFFORT)))) await readCodexCliVersion();
}

/** An account's catalog as this installation can use it: without the mode where the CLI predates it. */
export function usableCodexCatalog(home: string): ReturnType<typeof codexServiceTierCatalog> {
  return codexServiceTierCatalog(home).map((row) => row.efforts?.includes(PERSISTENT_EFFORT) && cliLacksMode({ known: true })
    ? { ...row, efforts: row.efforts.filter((effort) => effort !== PERSISTENT_EFFORT) } : row);
}

export class PersistentModeUnavailableError extends Error {
  readonly code = "persistent_unavailable";
}
