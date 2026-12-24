import { statePath } from "@/lib/configDir";
import { githubReadDiagnostic } from "@/lib/forge/githubReadFailure";
import { runGithubCliRead } from "@/lib/forge/githubCli";
import { cachedJsonFile } from "@/lib/state/cachedJsonFile";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { guardedContext, stateOwner } from "@/lib/stateOwnership";
import { accountFields, decodeAccount, HOST, type Account } from "@/lib/privacy/ownerIdentity";

export { isOwnerNoreplyAddress, ownerNoreplyAddress } from "@/lib/privacy/ownerIdentity";

const REFRESH_MS = 24 * 60 * 60 * 1_000;
const RETRY_MS = 60_000;

export const COMMIT_ACCOUNT_REFUSAL = "GitHub commit identity is unavailable. Sign in with gh auth login --hostname github.com and retry.";

const cache = cachedJsonFile(decodeAccount, "git/forgeCommitAccount");
const accountFile = () => statePath("forge-commit-account.json");
let pending: { file: string; result: Promise<Account | null> } | null = null;
let retry: { file: string; after: number } | null = null;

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
      const previous = cache.read(file);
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
    if (diagnostic.cause === "unauthenticated") {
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
  const account = cache.read(file);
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

export type CommitAccountStatus = { state: "resolved"; login: string } | { state: "unresolved"; reason: string };

export function forgeCommitAccountStatus(): CommitAccountStatus {
  const account = cache.read(accountFile());
  return account ? { state: "resolved", login: account.login } : { state: "unresolved", reason: COMMIT_ACCOUNT_REFUSAL };
}
