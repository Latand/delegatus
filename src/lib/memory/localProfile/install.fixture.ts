import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function profileInstallPaths(root: string): Record<string, string> {
  const dirs = { HOME: "home", XDG_CONFIG_HOME: "config", XDG_CACHE_HOME: "cache", XDG_DATA_HOME: "data",
    XDG_STATE_HOME: "xdg-state", TMPDIR: "tmp", LLV_STATE_DIR: "state" };
  const paths: Record<string, string> = {};
  for (const [key, leaf] of Object.entries(dirs)) {
    paths[key] = path.join(root, leaf);
    fs.mkdirSync(paths[key], { recursive: true });
  }
  return { ...paths, GIT_CONFIG_GLOBAL: path.join(paths.HOME, ".gitconfig"),
    https_proxy: "", HTTPS_PROXY: "", all_proxy: "", ALL_PROXY: "", no_proxy: "", NO_PROXY: "" };
}

/** All stateful imports start in the runner's isolated environment. Each
    install gets its own Git configuration and state inside that sandbox. */
export async function inProfileInstall<T>(run: (root: string) => Promise<T>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-fixture-"));
  const variables = profileInstallPaths(root);
  const before = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, variables);
    return await run(root);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
