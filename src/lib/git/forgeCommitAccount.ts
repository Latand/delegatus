import { statePath } from "@/lib/configDir";
import { githubReadDiagnostic } from "@/lib/forge/githubReadFailure";
import { runGithubCliRead } from "@/lib/forge/githubCli";
import { cachedJsonFile } from "@/lib/state/cachedJsonFile";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { guardedContext, stateOwner } from "@/lib/stateOwnership";

const HOST = "github.com";
const NOREPLY_HOST = "users.noreply." + HOST;
const REFRESH_MS = 24 * 60 * 60 * 1_000;
const RETRY_MS = 60_000;
const LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/i;

export const COMMIT_ACCOUNT_REFUSAL = "GitHub commit identity is unavailable. Sign in with gh auth login --hostname github.com and retry.";
const NO_ACCOUNT = "No GitHub account is signed in. Commits that stay off GitHub use the Git settings user.name and user.email. Work published to GitHub needs gh auth login --hostname github.com.";

interface Account {
  schemaVersion: 1;
  host: typeof HOST;
  id: number;
  login: string;
  resolvedAt: number;
  checkedAt: number;
}

function accountFields(value: unknown): { id: number; login: string } | null {
  if (value === null || typeof value !== "object") return null;
  const { id, login } = value as Partial<Account>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof login !== "string" || !LOGIN.test(login)) return null;
  return { id, login };
}

/** The stored `null` records GitHub's answer that nobody is signed in. A
 * missing or damaged file records no answer at all. */
const SIGNED_OUT = "signed-out";

function decodeAccount(raw: string | null): Account | typeof SIGNED_OUT | null {
  if (raw?.trim() === "null") return SIGNED_OUT;
  try {
    const record = JSON.parse(raw ?? "null") as Partial<Account> | null;
    const account = accountFields(record);
    if (!account || record?.schemaVersion !== 1 || record.host !== HOST
      || typeof record.resolvedAt !== "number" || !Number.isSafeInteger(record.resolvedAt) || record.resolvedAt < 0
      || typeof record.checkedAt !== "number" || !Number.isSafeInteger(record.checkedAt) || record.checkedAt < record.resolvedAt) return null;
    return { schemaVersion: 1, host: HOST, ...account, resolvedAt: record.resolvedAt, checkedAt: record.checkedAt };
  } catch { return null; }
}

const cache = cachedJsonFile(decodeAccount, "git/forgeCommitAccount");
const readAccount = (file: string): Account | null => {
  const stored = cache.read(file);
  return stored === SIGNED_OUT ? null : stored;
};
const accountFile = () => statePath("forge-commit-account.json");
let pending: { file: string; result: Promise<Account | null> } | null = null;
let retry: { file: string; after: number } | null = null;

export function ownerNoreplyAddress(account: Pick<Account, "login" | "id">): string {
  return `${account.id}+${account.login}@${NOREPLY_HOST}`;
}

export function isOwnerNoreplyAddress(email: string): boolean {
  const [local, host, extra] = email.split("@");
  const [id, login, suffix] = local.split("+");
  return extra === undefined && suffix === undefined && host === NOREPLY_HOST
    && /^[1-9][0-9]*$/.test(id) && accountFields({ id: Number(id), login }) !== null;
}

async function refresh(file: string, held: Account | null, checkedAt: number,
  run: typeof runGithubCliRead, now: () => number): Promise<Account | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_DEBUG: undefined } satisfies NodeJS.ProcessEnv;
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[key];
  try {
    const body = JSON.parse(await run(["api", "user", "--hostname", HOST, "--jq", "{id,login,type}"],
      { timeout: 5_000, env, maxBuffer: 4096 }));
    const answer = body?.type === "User" && accountFields(body);
    if (!answer) throw new SyntaxError("Invalid GitHub user response");
    return withFileTransactionAttempt(file, "GitHub commit account cache is busy", () => {
      const previous = readAccount(file);
      // Another state owner can finish a later request while this one waits for gh.
      if (previous && previous.checkedAt > checkedAt && previous.checkedAt !== held?.checkedAt) return previous;
      const resolvedAt = previous?.id === answer.id && previous.login === answer.login
        ? Math.min(previous.resolvedAt, checkedAt) : checkedAt;
      const record: Account = { schemaVersion: 1, host: HOST, ...answer, resolvedAt, checkedAt };
      writeJsonDurably(file, record);
      return record;
    });
  } catch (error) {
    retry = { file, after: now() + RETRY_MS };
    const diagnostic = githubReadDiagnostic(error);
    console.warn(`[git commit account] GitHub account refresh failed (${diagnostic.cause})`);
    // Without gh there is no login to read. A held account outlives a PATH fault.
    if (diagnostic.cause === "unauthenticated" || (diagnostic.cause === "gh-not-found" && !held)) {
      try {
        withFileTransactionAttempt(file, "GitHub commit account cache is busy", () => {
          writeJsonDurably(file, null);
        });
      } catch { /* Authentication failure still refuses current owner evidence. */ }
      return null;
    }
    return held;
  }
}

/** First use waits for one bounded lookup. A persisted answer is available
 * immediately while the owner refreshes it in the background. */
export async function resolveForgeCommitAccount({
  run = runGithubCliRead, now = Date.now, forceRefresh = false,
}: { run?: typeof runGithubCliRead; now?: () => number; forceRefresh?: boolean } = {}): Promise<Account | null> {
  const file = accountFile();
  const account = readAccount(file);
  const owner = stateOwner();
  // An injected runner lets tests exercise the resolver without using gh.
  if (!owner || owner === "deploy-adapter" || (guardedContext() && run === runGithubCliRead)) return account;
  const time = now();
  if (!forceRefresh && account && time >= account.checkedAt && time - account.checkedAt < REFRESH_MS) return account;
  if (!forceRefresh && retry?.file === file && time < retry.after) return account;
  if (pending && pending.file !== file) return account;
  if (!pending) {
    const result = refresh(file, account, time, run, now).finally(() => { pending = null; });
    pending = { file, result };
  }
  return forceRefresh ? pending.result : account ?? pending.result;
}

/** Whether the missing account is a known answer. False means the login was
 * never read, so an account may exist that this installation publishes with. */
export function forgeCommitAccountSignedOut(): boolean {
  return cache.read(accountFile()) === SIGNED_OUT;
}

export type CommitAccountStatus = { state: "resolved"; login: string } | { state: "unresolved"; signedOut: boolean; reason: string };

export function forgeCommitAccountStatus(): CommitAccountStatus {
  const account = cache.read(accountFile());
  if (account && account !== SIGNED_OUT) return { state: "resolved", login: account.login };
  const signedOut = account === SIGNED_OUT;
  return { state: "unresolved", signedOut, reason: signedOut ? NO_ACCOUNT : COMMIT_ACCOUNT_REFUSAL };
}
