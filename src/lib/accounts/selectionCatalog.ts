import { listClaudeAccounts, listClaudeAccountsAsync, type ClaudeAccount } from "./claude";
import { listCodexAccounts } from "./codex";
import type { AccountProjectBinding } from "./projectBindings";
import type { SelectionAccount } from "./projectSelection";

/**
 * The catalog's rows for a seam that judges accounts it already holds by id: a
 * last check on an account picked a moment ago, a target picked for the whole
 * engine. Such a seam builds no row of its own, or a sign-in that lost its
 * token or its plan since the pick passes for a working one.
 *
 * A Claude store that could not be read proves nothing about the sign-in, so
 * its row counts as present: these seams end a choice somebody already made,
 * and only what is known may end it. An id the catalog no longer has answers
 * with no row.
 */
type SelectionEngine = "claude" | "codex";

const claudeRow = ({ id, authPresent, credentialState, credentialGap }: ClaudeAccount): SelectionAccount =>
  ({ id, authPresent: authPresent || credentialState === "unknown", credentialGap, credentialState });
const codexRows = (ids: ReadonlySet<string>): SelectionAccount[] =>
  listCodexAccounts(ids).map(({ id, authPresent }) => ({ id, authPresent }));

export function catalogAccountRows(engine: SelectionEngine, accountIds: readonly string[]): SelectionAccount[] {
  const ids = new Set(accountIds);
  return engine === "claude" ? listClaudeAccounts(ids).map(claudeRow) : codexRows(ids);
}

/** The same rows for the Viewer's request paths, where a Keychain read must not block. */
export async function catalogAccountRowsAsync(engine: SelectionEngine, accountIds: readonly string[]): Promise<SelectionAccount[]> {
  const ids = new Set(accountIds);
  return engine === "claude" ? (await listClaudeAccountsAsync(ids)).map(claudeRow) : codexRows(ids);
}

/**
 * The rows {@link admitAutomaticAccountTarget} needs for one engine-wide target.
 * A Claude target is judged by its own row, since its sign-in can lack the token
 * or the plan that work needs. A target some project keeps as a fallback also
 * waits for that project's other accounts. Any other move reads no credentials
 * and answers `undefined`. A send and an engine-wide move read the rows before
 * the registry's writer, since a Claude row can cost a Keychain read; a spawn
 * that settles into an automatic drain is already inside it.
 */
export function rowsForTarget(engine: SelectionEngine, targetId: string | null | undefined,
  bindings: readonly AccountProjectBinding[]): SelectionAccount[] | undefined {
  const own = bindings.filter(binding => binding.engine === engine);
  const waiting = new Set(own.filter(binding => binding.fallback === true && binding.accountId === targetId).map(binding => binding.project));
  const ids = own.filter(binding => waiting.has(binding.project)).map(binding => binding.accountId);
  if (engine === "claude" && targetId) ids.push(targetId);
  return ids.length ? catalogAccountRows(engine, ids) : undefined;
}
