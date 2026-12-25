import fs from "node:fs/promises";
import path from "node:path";
import { realExec, type ExecPort } from "@/lib/workflows/provision";
import { readOperatorSettings } from "@/lib/operator/settings";
import { canonicalSensitiveText } from "@/lib/privacy/canonicalText";
import { mailboxPattern } from "@/lib/privacy/mailbox";
import { isGitHubHost } from "../../../bin/forge-app-token.mjs";
import { COMMIT_ACCOUNT_REFUSAL, forgeCommitAccountSignedOut, ownerNoreplyAddress, resolveForgeCommitAccount } from "./forgeCommitAccount";
import { controllerCommitIdentityEnv } from "./controllerCommitIdentity";
import { stageCommitDestination, type CommitDestination } from "./stageAttemptGuard";

export const DELEGATUS_COAUTHOR = "Co-Authored-By: Delegatus <" + ["noreply", "delegatus.invalid"].join("@") + ">";
export const REPOSITORY_IDENTITY = "LLV_REPOSITORY_PUBLICATION_IDENTITY";
export const COMMIT_CONFIG_REFUSAL = "Git does not know who makes this commit. Set the Git settings user.name and user.email with git config, then retry.";

/** The checked-in publication configuration opts a project into the machine
 * identity policy. Neither the checkout name nor its remote chooses policy. */
export async function repositoryHasPrivacyPolicy(cwd: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(cwd, "package.json"), "utf8"));
    if (!manifest.scripts?.["privacy:check"]?.includes("privacy-publication-gate")) return false;
    await fs.access(path.join(cwd, "scripts/privacy-known-value-fingerprints.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error("Repository publication configuration could not be read (values withheld)");
  }
}

export type RepositoryCommitIdentity = {
  policy: "repository" | "machine";
  env: Partial<NodeJS.ProcessEnv>;
  coauthor?: string;
  /** The author comes from Git's own settings, so its mailbox stays off GitHub. */
  configured?: true;
  refusal?: typeof COMMIT_ACCOUNT_REFUSAL | typeof COMMIT_CONFIG_REFUSAL;
};

const machineIdentity = (): RepositoryCommitIdentity => ({ policy: "machine", env: controllerCommitIdentityEnv() });

/** One half of a Git identity line, whatever a person chose to write there. */
export function validConfiguredIdentity(value: string): boolean {
  return !!value.trim() && value.length <= 1024 && !/[\x00-\x1f\x7f<>]/.test(value);
}

export function validRepositoryAuthorName(name: string): boolean {
  if (!validConfiguredIdentity(name)) return false;
  const decoded = canonicalSensitiveText(name, true);
  return !decoded.error && !mailboxPattern(true).test(decoded.text.normalize("NFKC"));
}

/** Verify the literal author and committer mailboxes of every commit a direct
 * workflow push of this branch would introduce. A local base branch can hold
 * unpushed commits of its own, so only the delivery remote's tracking refs
 * count as published. Git's mailmap and display names are ignored. */
export async function verifyRepositoryPushIdentity(cwd: string, branch: string, email: string, exec: ExecPort = realExec): Promise<string | null> {
  const list = await exec("git", ["rev-list", branch, "--not", "--remotes=origin", "--"], cwd, { GIT_NO_REPLACE_OBJECTS: "1" }, { timeoutMs: 10_000 });
  if (list.code !== 0 || list.stdout && !list.stdout.trim().split(/\r?\n/).every(sha => /^[0-9a-f]{40}$/i.test(sha))) {
    return "publication refused because new commit identities could not be verified (values withheld)";
  }
  for (const sha of list.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const identity = await exec("git", ["show", "-s", "--no-use-mailmap", "--format=%ae%n%ce", sha], cwd,
      { GIT_NO_REPLACE_OBJECTS: "1" }, { timeoutMs: 5_000 });
    if (identity.code !== 0 || identity.stdout.replace(/\r?\n$/, "") !== `${email}\n${email}`) {
      return `publication refused for ${sha.slice(0, 12)} identity; new commits require the installation owner's noreply mailbox (values withheld)`;
    }
  }
  return null;
}

/** Whether Git would reach github.com at this address. An SSH host alias is
 * resolved the way the push itself would resolve it, without the network. */
async function reachesGitHub(address: string, cwd: string, exec: ExecPort, env: Partial<NodeJS.ProcessEnv>): Promise<boolean> {
  const match = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:[^@/]*@)?([a-z0-9][a-z0-9._-]*)([:/]|$)/i.exec(address);
  if (!match) return false;
  const [, scheme, host, next] = match;
  if (isGitHubHost(host!.replace(/\.$/, ""))) return true;
  if (scheme ? !/ssh/i.test(scheme) : next !== ":") return false;
  const resolved = await exec("ssh", ["-G", host!], cwd, env, { timeoutMs: 5_000 });
  const name = /^hostname (\S+)$/m.exec(resolved.stdout)?.[1];
  return resolved.code === 0 && !!name && isGitHubHost(name.replace(/\.$/, ""));
}

/** The addresses behind a destination, both directions, with Git's rewrites. */
async function remoteAddresses(destination: string | undefined, cwd: string, exec: ExecPort, env: Partial<NodeJS.ProcessEnv>): Promise<string[]> {
  const listed = await exec("git", ["remote", "-v"], cwd, env, { timeoutMs: 5_000 });
  if (listed.code !== 0) throw new Error("Repository remotes could not be read (values withheld)");
  const remotes = listed.stdout.split(/\r?\n/).flatMap(line => {
    const row = /^([^\t]+)\t(.+) \((?:fetch|push)\)/.exec(line);
    return row ? [{ name: row[1]!, address: row[2]! }] : [];
  });
  if (destination === undefined) return remotes.map(remote => remote.address);
  const named = remotes.filter(remote => remote.name === destination).map(remote => remote.address);
  if (named.length) return named;
  // A delivery can store a URL directly. Have Git apply the current rewrite
  // rules to it too, without writing a remote or putting the URL in argv.
  const key = `delegatus-${crypto.randomUUID()}`;
  const resolved = await exec("git", ["remote", "get-url", "--push", "--all", key], cwd,
    { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `remote.${key}.url`, GIT_CONFIG_VALUE_0: destination },
    { timeoutMs: 5_000 });
  if (resolved.code !== 0 || !resolved.stdout.trim()) throw new Error("Repository push URL could not be read (values withheld)");
  return [destination, ...resolved.stdout.trim().split(/\r?\n/)];
}

/** The one choice for work without a GitHub account. A personal mailbox may
 * enter a commit only when that commit is not on its way to GitHub. */
async function accountlessCommitIdentity(cwd: string, directory: string, exec: ExecPort, env: Partial<NodeJS.ProcessEnv>,
  destination: CommitDestination): Promise<RepositoryCommitIdentity> {
  const refuse = (refusal: NonNullable<RepositoryCommitIdentity["refusal"]>): RepositoryCommitIdentity =>
    ({ policy: "repository", env: controllerCommitIdentityEnv(), refusal });
  // A login that was never read may belong to an installation that publishes
  // to GitHub, so every GitHub repository waits for a real answer.
  const targets = destination !== null ? await remoteAddresses(destination, cwd, exec, env) : [];
  if (!forgeCommitAccountSignedOut()) targets.push(...await remoteAddresses(undefined, cwd, exec, env));
  for (const address of new Set(targets)) {
    if (await reachesGitHub(address, cwd, exec, env)) return refuse(COMMIT_ACCOUNT_REFUSAL);
  }
  if (await repositoryHasPrivacyPolicy(directory)) return machineIdentity();
  const read = async (key: string) => {
    const value = await exec("git", ["config", "--null", "--get", key], cwd, env, { timeoutMs: 5_000, maxOutputBytes: 16_384 });
    if (value.code !== 0 && value.code !== 1) throw new Error("Repository Git identity could not be read (values withheld)");
    return value.code === 0 ? value.stdout.replace(/\0$/, "").trim() : "";
  };
  const [name, email] = [await read("user.name"), await read("user.email")];
  if (!name || !email) return refuse(COMMIT_CONFIG_REFUSAL);
  // Git drops some punctuation around a name. Commit under its spelling, which
  // is the one the history guard later compares.
  const ident = await exec("git", ["var", "GIT_COMMITTER_IDENT"], cwd,
    { ...env, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }, { timeoutMs: 5_000 });
  const written = ident.code === 0 ? /^(.+) <([^<>]+)> \d+ [+-]\d{4}\s*$/.exec(ident.stdout) : null;
  if (!written || !validConfiguredIdentity(written[1]!) || !validConfiguredIdentity(written[2]!)) return refuse(COMMIT_CONFIG_REFUSAL);
  return { ...repositoryIdentity(written[1]!, written[2]!), configured: true };
}

function repositoryIdentity(name: string, email: string): RepositoryCommitIdentity {
  const { commitAttribution } = readOperatorSettings();
  return {
    policy: "repository",
    env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
    ...(commitAttribution?.value !== false ? { coauthor: DELEGATUS_COAUTHOR } : {}),
  };
}

/** The installation's GitHub account supplies the email and Git the display
 * name, including worktree and global config. Without an account Git supplies
 * both, for work that stays off GitHub. */
export async function repositoryCommitIdentity(cwd: string, exec: ExecPort = realExec,
  source?: NodeJS.ProcessEnv, purpose: "launch" | "lane" = "launch", destination?: CommitDestination): Promise<RepositoryCommitIdentity> {
  try { await fs.stat(cwd); }
  catch (error) {
    // A synthetic/nonexistent launch directory has no repository identity.
    // The launcher still owns its normal directory/start error.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return machineIdentity();
    throw new Error("Repository directory could not be read (values withheld)");
  }
  const readEnv: Partial<NodeJS.ProcessEnv> = { ...source, LC_ALL: "C", GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG"]) readEnv[key] = undefined;
  const root = await exec("git", ["rev-parse", "--show-toplevel"], cwd, readEnv, { timeoutMs: 5_000 });
  if (root.code === 128 && /^fatal: not a git repository(?:[ (]|$)/.test(root.stderr)) return machineIdentity();
  if (root.code !== 0) throw new Error("Repository Git identity could not be read (values withheld)");
  const reportedRoot = root.stdout.replace(/\r?\n$/, "");
  const directory = path.isAbsolute(reportedRoot) ? reportedRoot : cwd;
  // Standalone tools such as the batch merger can retain the repository's
  // machine policy. A pipeline stage always binds the installation's owner.
  if (purpose === "launch" && !source?.LLV_STAGE_GIT_RECEIPT && await repositoryHasPrivacyPolicy(directory)) return machineIdentity();
  const account = await resolveForgeCommitAccount({ forceRefresh: purpose === "lane" });
  if (!account) return accountlessCommitIdentity(cwd, directory, exec, readEnv, destination);
  const configured = await exec("git", ["config", "--null", "--get", "user.name"], cwd, readEnv,
    { timeoutMs: 5_000, maxOutputBytes: 16_384 });
  if (configured.code !== 0 && configured.code !== 1) throw new Error("Repository Git identity could not be read (values withheld)");
  const candidate = configured.stdout.replace(/\0$/, "").trim();
  const name = configured.code === 0 && validRepositoryAuthorName(candidate) ? candidate : account.login;
  return repositoryIdentity(name, ownerNoreplyAddress(account));
}

/** Bind once before child filtering; both engine settings and the shell's
 * history guard consume the same selection. Rebind at each launch/resume. */
export async function repositoryPublicationSource(cwd: string, source: NodeJS.ProcessEnv,
  exec: ExecPort = realExec, purpose: "launch" | "lane" = "launch", destination?: CommitDestination): Promise<NodeJS.ProcessEnv> {
  // A stage launch learns its lane's destination from the stage's own receipt.
  if (destination === undefined && source.LLV_STAGE_GIT_RECEIPT) destination = await stageCommitDestination(source.LLV_STAGE_GIT_RECEIPT);
  const identity = await repositoryCommitIdentity(cwd, exec, source, purpose, destination);
  const bound = { ...source };
  if (identity.policy === "repository") bound[REPOSITORY_IDENTITY] = JSON.stringify(identity);
  else delete bound[REPOSITORY_IDENTITY];
  return bound;
}
