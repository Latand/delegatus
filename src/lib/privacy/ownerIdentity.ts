import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalSensitiveText } from "./canonicalText";
import { mailboxPattern } from "./mailbox";

/** The repository owner's commit identity, as the forge issued it. The privacy
 * gate runs from scratch checkouts and packaged installs, so this file reaches
 * nothing outside this directory. */
export const HOST = "github.com";
const NOREPLY_HOST = "users.noreply." + HOST;
const LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/i;

export interface Account {
  schemaVersion: 1;
  host: typeof HOST;
  id: number;
  login: string;
  resolvedAt: number;
  checkedAt: number;
}

export function accountFields(value: unknown): { id: number; login: string } | null {
  if (value === null || typeof value !== "object") return null;
  const { id, login } = value as Partial<Account>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof login !== "string" || !LOGIN.test(login)) return null;
  return { id, login };
}

export function decodeAccount(raw: string | null): Account | null {
  try {
    const record = JSON.parse(raw ?? "null") as Partial<Account> | null;
    const account = accountFields(record);
    if (!account || record?.schemaVersion !== 1 || record.host !== HOST
      || typeof record.resolvedAt !== "number" || !Number.isSafeInteger(record.resolvedAt) || record.resolvedAt < 0
      || typeof record.checkedAt !== "number" || !Number.isSafeInteger(record.checkedAt) || record.checkedAt < record.resolvedAt) return null;
    return { schemaVersion: 1, host: HOST, ...account, resolvedAt: record.resolvedAt, checkedAt: record.checkedAt };
  } catch { return null; }
}

export const accountFileIn = (stateDirectory: string) => join(stateDirectory, "forge-commit-account.json");

export function readCachedForgeCommitAccount(stateDirectory: string): Account | null {
  try { return decodeAccount(readFileSync(accountFileIn(stateDirectory), "utf8")); }
  catch { return null; }
}

export function ownerNoreplyAddress(account: Pick<Account, "login" | "id">): string {
  return `${account.id}+${account.login}@${NOREPLY_HOST}`;
}

export function isOwnerNoreplyAddress(email: string): boolean {
  const [local, host, extra] = email.split("@");
  const [id, login, suffix] = local.split("+");
  return extra === undefined && suffix === undefined && host === NOREPLY_HOST
    && /^[1-9][0-9]*$/.test(id) && accountFields({ id: Number(id), login }) !== null;
}

export function validRepositoryAuthorName(name: string): boolean {
  if (!name.trim() || name.length > 1024 || /[\x00-\x1f\x7f<>]/.test(name)) return false;
  const decoded = canonicalSensitiveText(name, true);
  return !decoded.error && !mailboxPattern(true).test(decoded.text.normalize("NFKC"));
}
