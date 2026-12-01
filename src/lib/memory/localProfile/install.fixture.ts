import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A private HOME also keeps the fixture's deliberately unrelated git config
    away from every other checkout. All stateful imports use the test runner's
    isolated environment before this narrower per-case root is installed. */
export async function inProfileInstall<T>(run: (root: string) => Promise<T>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-fixture-"));
  const variables: Record<string, string> = {
    HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"),
    TMPDIR: path.join(root, "tmp"), LLV_STATE_DIR: path.join(root, "state"),
  };
  const gitConfig = process.env.GIT_CONFIG_GLOBAL;
  const before = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(variables)) {
      fs.mkdirSync(value, { recursive: true });
      process.env[key] = value;
    }
    process.env.GIT_CONFIG_GLOBAL = path.join(variables.HOME, ".gitconfig");
    return await run(root);
  } finally {
    if (gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = gitConfig;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
