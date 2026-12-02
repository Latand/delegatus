import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const attempts = 3;
// Allow Bun's five-minute network timeout to report the failed package.
const budgetMs = 8 * 60_000;
const cacheDirectory = () => process.env.BUN_INSTALL_CACHE_DIR ||
  join(process.env.BUN_INSTALL || join(process.env.XDG_CACHE_HOME || homedir(), ".bun"), "install", "cache");
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

function failedDownloads(stderr) {
  const packages = new Set();
  for (const line of stripVTControlCharacters(stderr).split(/\r?\n/)) {
    if (/^error: (?:lockfile\b|frozen lockfile\b)/i.test(line)) return [];
    const named = /^error: (?:Integrity check failed for tarball: |\w+ downloading (?:tarball|package manifest) )(\S+)$/i.exec(line);
    if (named) {
      // A transport error can include the resolved version after the name.
      const version = named[1].indexOf("@", 1);
      const name = version < 0 ? named[1] : named[1].slice(0, version);
      if (packageName.test(name)) packages.add(name);
      continue;
    }
    const get = /^error: GET (https?:\/\/\S+) - (?:408|429|5\d\d)$/.exec(line);
    if (get) {
      if (!URL.canParse(get[1])) continue;
      const url = new URL(get[1]);
      const path = url.pathname.slice(1).replace(/%2f/ig, "/").split("/-/")[0];
      if (packageName.test(path)) packages.add(path);
    }
  }
  return [...packages];
}

function evictPackage(cache, name) {
  const parent = join(cache, dirname(name));
  // A scoped package lives one directory deeper. Never traverse a scope link.
  if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return;
  const leaf = basename(name);
  for (const entry of readdirSync(parent)) {
    if (entry === leaf || entry.startsWith(leaf + "@")) {
      rmSync(join(parent, entry), { recursive: true, force: true });
    }
  }
}

export function installFrozen(installer = ["bun"], cache = cacheDirectory()) {
  const deadline = performance.now() + budgetMs;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) break;
    const result = spawnSync(installer[0], [...installer.slice(1), "install", "--frozen-lockfile"], {
      encoding: "utf8",
      stdio: ["ignore", "inherit", "pipe"],
      env: { ...process.env, BUN_CONFIG_HTTP_RETRY_COUNT: "0" },
      timeout,
      killSignal: "SIGKILL",
    });
    const stderr = result.stderr || "";
    process.stderr.write(stderr);
    if (result.error) {
      console.error(result.error.message);
      return 1;
    }
    if (result.status === 0) return 0;
    const packages = failedDownloads(stderr);
    if (result.signal || !packages.length || attempt === attempts) return result.status || 1;
    console.error(`Retrying frozen install after download failure for ${packages.join(", ")} (attempt ${attempt + 1}/${attempts})`);
    for (const name of packages) evictPackage(cache, name);
  }
  console.error("Frozen install exceeded its eight-minute budget");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = installFrozen();
}
