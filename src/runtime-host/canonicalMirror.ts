import fs from "node:fs";

import { retryTransientNetwork } from "@/lib/git/transientFailure";
import {
  CANONICAL_MAIN_REF,
  canonicalRevisionQuery,
  DeploymentRevisionRefused,
  isExactRevision,
  isRevisionPrefix,
  resolveTrackedCommitPrefix,
  REQUESTED_REVISION_REFUSAL,
  revisionNotFoundMessage,
} from "@/lib/runtime/canonicalRevision";

export interface CanonicalMirrorOptions {
  deploymentDir: string;
  mirrorDir: string;
  remote: string;
}

export interface CanonicalMirrorDependencies {
  /** `timeoutMs` bounds one network attempt; a runner that cannot enforce it
      is still bounded by the adapter action's own deadline. */
  run(argv: string[], options?: { timeoutMs?: number }): Promise<string>;
  /** Injected in tests; a real wait otherwise. */
  sleep?(ms: number): Promise<void>;
  /** Told each time a transient network failure is about to be retried, so
      the deployment can say "network unavailable, retrying" meanwhile. */
  onRetry?(detail: string): void;
  /** Replaced in tests so the shared network budget can be exercised quickly. */
  now?(): number;
}

/* A resolver that fails one lookup in six refused two deploys outright
   (#2220). Clone and fetch share 100 seconds of network time. Each attempt is
   bounded at 25 seconds, with at most six seconds of backoff; even a failed
   clone followed by fetch retries settles within 106 seconds of the
   110-second `resolve-revision` action deadline. Refused login, missing repo
   and unrecognized errors fail at once. */
const MIRROR_NETWORK_BACKOFF_MS = [2_000, 4_000] as const;
const MIRROR_NETWORK_TIMEOUT_MS = 25_000;
const MIRROR_NETWORK_BUDGET_MS = 100_000;

function retryMirrorNetwork<T>(dependencies: CanonicalMirrorDependencies, operation: () => Promise<T>): Promise<T> {
  return retryTransientNetwork(operation, {
    backoffMs: MIRROR_NETWORK_BACKOFF_MS,
    sleep: dependencies.sleep,
    onRetry: dependencies.onRetry,
    action: "retry the deploy",
  });
}

async function isValidBareMirror(directory: string, run: CanonicalMirrorDependencies["run"]): Promise<boolean> {
  try {
    return (await run(["git", "--git-dir", directory, "rev-parse", "--is-bare-repository"])).trim() === "true";
  } catch {
    return false;
  }
}

async function isShallowMirror(directory: string, run: CanonicalMirrorDependencies["run"]): Promise<boolean> {
  const value = (await run(["git", "--git-dir", directory, "rev-parse", "--is-shallow-repository"])).trim();
  if (value !== "true" && value !== "false") throw new Error("Could not determine canonical mirror history depth");
  return value === "true";
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export async function ensureCanonicalMirror(
  options: CanonicalMirrorOptions,
  dependencies: CanonicalMirrorDependencies,
  requireCompleteHistory = false,
): Promise<void> {
  fs.mkdirSync(options.deploymentDir, { recursive: true, mode: 0o700 });
  const now = dependencies.now ?? Date.now;
  const networkDeadline = now() + MIRROR_NETWORK_BUDGET_MS;
  let lastNetworkFailure = "no network failure was recorded";
  const runNetwork: CanonicalMirrorDependencies["run"] = async (argv) => {
    const remainingMs = networkDeadline - now();
    if (remainingMs <= 0) {
      throw new Error(`canonical mirror network budget timed out after ${MIRROR_NETWORK_BUDGET_MS / 1_000}s; last network failure: ${lastNetworkFailure}`);
    }
    try {
      return await dependencies.run(argv, { timeoutMs: Math.min(MIRROR_NETWORK_TIMEOUT_MS, remainingMs) });
    } catch (error) {
      lastNetworkFailure = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };
  const networkDependencies: CanonicalMirrorDependencies = { ...dependencies, run: runNetwork };
  const retryNetwork = <T>(operation: () => Promise<T>) => retryMirrorNetwork(networkDependencies, operation);
  const incomingDir = `${options.mirrorDir}.incoming`;
  if (!await isValidBareMirror(options.mirrorDir, dependencies.run)) {
    fs.rmSync(options.mirrorDir, { recursive: true, force: true });
    await retryNetwork(async () => {
      fs.rmSync(incomingDir, { recursive: true, force: true });
      await runNetwork(["git", "clone", "--mirror", options.remote, incomingDir]);
    });
    if (!await isValidBareMirror(incomingDir, dependencies.run)) throw new Error("canonical mirror clone is invalid");
    fs.renameSync(incomingDir, options.mirrorDir);
    syncDirectory(options.deploymentDir);
  } else {
    fs.rmSync(incomingDir, { recursive: true, force: true });
  }
  await dependencies.run(["git", "--git-dir", options.mirrorDir, "remote", "set-url", "origin", options.remote]);
  await retryNetwork(async () => {
    // Accept shallow updates so Git cannot silently skip a changed branch.
    const depth = requireCompleteHistory ? ["--update-shallow"] : [];
    if (requireCompleteHistory && await isShallowMirror(options.mirrorDir, dependencies.run)) depth.push("--unshallow");
    await runNetwork(["git", "--git-dir", options.mirrorDir, "fetch", "--prune", ...depth, "origin", "+refs/heads/*:refs/heads/*"]);
  });
}

/**
 * Resolves a requested deploy revision to the immutable commit it names, in the
 * canonical mirror (#1033). A branch ref resolves to the tip the canonical
 * repository holds right now; a full SHA already in a valid bare mirror is
 * verified locally before refreshing. `rev-parse --verify <40-hex>` alone
 * echoes any well-formed hex string back, which is why the `^{commit}` peel is
 * the check that matters.
 */
export async function resolveCanonicalRevision(
  requested: string,
  options: Pick<CanonicalMirrorOptions, "mirrorDir" | "remote"> & { trackedRef?: string },
  dependencies: CanonicalMirrorDependencies & { ensureMirror(requireCompleteHistory?: boolean): Promise<void> },
): Promise<string> {
  if (isRevisionPrefix(requested) || (options.trackedRef !== undefined && isExactRevision(requested.toLowerCase()))) {
    const ref = options.trackedRef ?? CANONICAL_MAIN_REF;
    if (!ref.startsWith("refs/heads/")) throw new Error("Invalid tracked deployment branch");
    await dependencies.run(["git", "check-ref-format", ref]);
    await dependencies.ensureMirror(true);
    if (await isShallowMirror(options.mirrorDir, dependencies.run)) {
      throw new Error("The canonical remote did not provide complete tracked branch history");
    }
    const history = await dependencies.run(["git", "--git-dir", options.mirrorDir, "rev-list", ref, "--"]);
    return resolveTrackedCommitPrefix(history, requested);
  }
  const query = canonicalRevisionQuery(requested);
  if (!query) throw new Error(REQUESTED_REVISION_REFUSAL);
  const git = (...args: string[]) => dependencies.run(["git", "--git-dir", options.mirrorDir, ...args]);
  const readRevision = async (): Promise<string | null> => {
    if (isExactRevision(requested)) {
      // Enumerate literal object IDs so a branch named after an absent SHA
      // cannot stand in for it. A successful empty result proves absence.
      const object = await git("rev-parse", `--disambiguate=${requested}`);
      if (!object) return null;
      if (object !== requested) throw new Error("canonical object does not match the requested revision");
      const type = await git("cat-file", "-t", `${object}^{}`);
      if (type === "tree" || type === "blob") return null;
    } else {
      const ref = requested === "origin/main" ? CANONICAL_MAIN_REF : requested;
      const refs = await git("for-each-ref", "--format=%(refname)", ref);
      if (!refs.split("\n").includes(ref)) return null;
    }
    const revision = await git("rev-parse", "--verify", query);
    if (!isExactRevision(revision)) throw new Error("canonical repository returned an invalid revision");
    return revision;
  };
  if (isExactRevision(requested) && await isValidBareMirror(options.mirrorDir, dependencies.run)) {
    try {
      const revision = await readRevision();
      if (revision) return revision;
    } catch { /* Refresh once before reporting an unreadable local object. */ }
  }
  await dependencies.ensureMirror();
  const revision = await readRevision();
  if (!revision) throw new DeploymentRevisionRefused(revisionNotFoundMessage(requested, options.remote));
  return revision;
}
