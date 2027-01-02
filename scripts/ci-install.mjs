// The frozen dependency install shared by the GitHub workflows.
//
// A package download that fails in transit or arrives with a bad integrity
// hash is retried a few times, each retry with a fresh, empty Bun cache so a
// corrupt or partial entry in the runner's cache (or one restored by
// actions/cache) is never read again. The original cache is left untouched.
// Any other failure, a lockfile mismatch included, ends the step at once, and
// the integrity check itself is never relaxed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const attempts = 3;
// Bun waits up to five minutes on a stalled download before it reports the
// package, so the budget leaves room for one such stall and a fresh retry.
const defaultBudgetMs = 8 * 60_000;

/** Names the packages a failed frozen install could not download, or none when the failure is not transient. */
export function transientFailures(stderr) {
  const packages = new Set();
  for (const line of stripVTControlCharacters(stderr).split(/\r?\n/)) {
    if (/^error: (?:lockfile|frozen lockfile)\b/i.test(line)) return [];
    const named = /^error: (?:Integrity check failed for tarball: |\w+ downloading (?:tarball|package manifest) )(\S+)$/i.exec(line);
    if (named) {
      packages.add(named[1]);
      continue;
    }
    const get = /^error: GET (https?:\/\/\S+) - (?:408|429|5\d\d)$/.exec(line);
    if (get) packages.add(get[1]);
  }
  return [...packages];
}

export function installFrozen({
  installer = ["bun"],
  env = process.env,
  budgetMs = defaultBudgetMs,
  scratchParent = tmpdir(),
} = {}) {
  const deadline = performance.now() + budgetMs;
  let scratch;
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) break;
      const childEnv = attempt === 1 ? env : { ...env, BUN_INSTALL_CACHE_DIR: join(scratch, `cache-${attempt}`) };
      const result = spawnSync(installer[0], [...installer.slice(1), "install", "--frozen-lockfile"], {
        encoding: "utf8",
        stdio: ["ignore", "inherit", "pipe"],
        env: childEnv,
        timeout,
        killSignal: "SIGKILL",
      });
      const stderr = result.stderr || "";
      process.stderr.write(stderr);
      if (result.error?.code === "ETIMEDOUT") break;
      if (result.error) {
        console.error(result.error.message);
        return 1;
      }
      if (result.status === 0) return 0;
      const packages = result.signal ? [] : transientFailures(stderr);
      if (!packages.length || attempt === attempts) return result.status || 1;
      scratch ??= mkdtempSync(join(scratchParent, "ci-install-"));
      console.log(`::warning::Retrying the frozen install with a fresh cache after a download failure for ${packages.join(", ")} (attempt ${attempt + 1}/${attempts}).`);
    }
    console.error(`Frozen install exceeded its ${budgetMs} ms budget`);
    return 1;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = installFrozen();
}
