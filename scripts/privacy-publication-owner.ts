import { isAbsolute } from "node:path";
import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";
import { isOwnerNoreplyAddress, ownerNoreplyAddress, readCachedForgeCommitAccount, validRepositoryAuthorName } from "../src/lib/privacy/ownerIdentity";

type Environment = Record<string, string | undefined>;
export type PublicationOwner = { name: string; address: string };

export function ownerEnvironmentIsInherited(args: readonly string[] = process.execArgv): boolean {
  // Bun loads explicitly requested env files even with --no-env-file.
  return args.includes("--no-env-file") && !args.some(arg => arg === "--env-file" || arg.startsWith("--env-file="));
}

/** This process's environment with the owner evidence only its launcher can
 * have set. A Bun started without the option has already merged the checkout's
 * dotenv, so its evidence is dropped and nothing is exempt. */
export function inheritedOwnerEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return ownerEnvironmentIsInherited() ? source : { ...source, ...publicationOwnerEnvironment() } as NodeJS.ProcessEnv;
}

/** Callers establish these inputs before Bun can read any checkout dotenv. */
export function publicationOwner(repository: string, source: Environment): PublicationOwner | undefined {
  const stateDirectory = source.LLV_GATE_STATE_DIR;
  if (stateDirectory) {
    if (!isAbsolute(stateDirectory)) return;
    const account = readCachedForgeCommitAccount(stateDirectory);
    if (!account) return;
    const env = withoutUnsupportedApiCredentials(source);
    for (const key of ["GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
    const configured = Bun.spawnSync({
      cmd: ["git", "-C", repository, "config", "--null", "--get", "user.name"],
      env, stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    if (configured.exitCode !== 0 && configured.exitCode !== 1) return;
    const name = configured.stdout.toString().replace(/\0$/, "").trim();
    return { name: validRepositoryAuthorName(name) ? name : account.login, address: ownerNoreplyAddress(account) };
  }
  try {
    const binding = JSON.parse(source.LLV_REPOSITORY_PUBLICATION_IDENTITY ?? "null");
    const name = binding?.env?.GIT_AUTHOR_NAME;
    const address = binding?.env?.GIT_AUTHOR_EMAIL;
    if (binding?.policy === "repository" && binding.refusal === undefined
      && typeof name === "string" && validRepositoryAuthorName(name)
      && typeof address === "string" && isOwnerNoreplyAddress(address)
      && name === binding.env.GIT_COMMITTER_NAME && address === binding.env.GIT_COMMITTER_EMAIL) {
      return { name, address };
    }
  } catch { /* Missing or invalid owner evidence leaves normal inspection in place. */ }
}

/** Forward the resolved pair into a scratch checkout with different Git config. */
export function publicationOwnerEnvironment(owner?: PublicationOwner): Environment {
  return {
    LLV_GATE_STATE_DIR: undefined,
    LLV_REPOSITORY_PUBLICATION_IDENTITY: owner && JSON.stringify({ policy: "repository", env: {
      GIT_AUTHOR_NAME: owner.name, GIT_AUTHOR_EMAIL: owner.address,
      GIT_COMMITTER_NAME: owner.name, GIT_COMMITTER_EMAIL: owner.address,
    } }),
  };
}
