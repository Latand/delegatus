import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { QUIET_DIAGNOSTICS_ENV } from "@/lib/startupDiagnostics";
import { STATE_OWNER_ENV, underOperatorRoot } from "@/lib/stateOwnership";

import { agentConfigSandboxRoot, withAgentConfigSandbox } from "./agentConfigSandbox";

test("isolating configuration pins shared defaults and preserves explicit package caches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-cache-sandbox-"));
  try {
    const env = { NODE_ENV: "test" as const, HOME: path.join(root, "child-home"), XDG_CACHE_HOME: path.join(root, "child-cache") };
    const xdg = path.join(root, "machine-cache"), local = path.join(root, "machine-local");
    const source = { NODE_ENV: env.NODE_ENV, HOME: root, TMPDIR: root, XDG_CACHE_HOME: xdg, LOCALAPPDATA: local };
    const caches = { BUN_INSTALL_CACHE_DIR: path.join(root, "bun"), UV_CACHE_DIR: path.join(root, "uv"), PIP_CACHE_DIR: path.join(root, "pip") };
    expect(withAgentConfigSandbox({ ...env }, { ...source, ...caches })).toMatchObject(caches);
    const unpinned = withAgentConfigSandbox({ ...env }, source);
    expect(unpinned).toMatchObject({
      BUN_INSTALL_CACHE_DIR: path.join(xdg, ".bun", "install", "cache"),
      UV_CACHE_DIR: process.platform === "win32" ? path.join(local, "uv", "cache") : path.join(xdg, "uv"),
      PIP_CACHE_DIR: process.platform === "win32" ? path.join(local, "pip", "Cache") : path.join(xdg, "pip"),
      GOMODCACHE: path.join(root, "go", "pkg", "mod"),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* The spawn boundary's half of #1905. The hosts' own suites assert the child
   command carries this; these cases pin what "isolated" means. */

test("a spawned agent's environment carries its own config and state root", () => {
  /* The launch writes its Git hooks under the home's cache, so the home is a
     real directory here. */
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "operator-home-"));
  const pluginKey = ["EXAMPLE", "PLUGIN", "API", "KEY"].join("_");
  const source: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    LLV_STATE_DIR: path.join(home, ".config", "agent-log-viewer", "state"),
    TMPDIR: "/scratch/tmp",
    BUN_INSTALL_CACHE_DIR: "/shared/bun",
    UV_CACHE_DIR: "/shared/uv",
    GOMODCACHE: "/shared/go-mod",
    [STATE_OWNER_ENV]: "viewer",
    [QUIET_DIAGNOSTICS_ENV]: "1",
    [pluginKey]: "private-fixture",
  };
  const env = withAgentConfigSandbox({ ...source }, source, path.join(home, ".config", "agent-log-viewer", "accounts", "claude", "lane"));

  const sandbox = path.join("/scratch/tmp", "llv-spawn-sandbox", "lane", "config");
  expect(env.XDG_CONFIG_HOME).toBe(sandbox);
  expect(env.LLV_STATE_DIR).toBe(path.join(sandbox, "agent-log-viewer", "state"));
  /* The claim the Viewer made for itself stops at the boundary. */
  expect(env[STATE_OWNER_ENV]).toBeUndefined();
  /* So does the CLI launcher's quiet terminal. */
  expect(env[QUIET_DIAGNOSTICS_ENV]).toBeUndefined();
  expect(env[pluginKey]).toBeUndefined();
  /* `gh` read its configuration out of XDG_CONFIG_HOME, so it is pinned. */
  expect(env.GH_CONFIG_DIR).toBe(path.join(home, ".config", "gh"));
  expect(env).toMatchObject({ BUN_INSTALL_CACHE_DIR: "/shared/bun", UV_CACHE_DIR: "/shared/uv", GOMODCACHE: "/shared/go-mod" });
  fs.rmSync(home, { recursive: true, force: true });
});

test("the sandbox is derived from the temp root, never from the operator's installation", () => {
  const source: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    HOME: "/opt/operator-home",
    XDG_CONFIG_HOME: "/opt/operator-home/.config",
    LLV_STATE_DIR: "/opt/operator-home/.config/agent-log-viewer/state",
  };
  const root = agentConfigSandboxRoot(source, "/opt/operator-home/.config/agent-log-viewer/accounts/codex/lane");
  expect(root).toBe(path.join(os.tmpdir(), "llv-spawn-sandbox", "lane"));
  expect(root.startsWith("/opt/operator-home")).toBeFalse();
});

test("an account home with no usable name still gets a root of its own, and a forwarded gh config wins", () => {
  const source: NodeJS.ProcessEnv = { NODE_ENV: "production", TMPDIR: "/scratch/tmp", XDG_CONFIG_HOME: "/shared/config" };
  const env = withAgentConfigSandbox({ NODE_ENV: "production", GH_CONFIG_DIR: "/forwarded/gh" }, source, undefined);
  expect(env.XDG_CONFIG_HOME).toBe(path.join("/scratch/tmp", "llv-spawn-sandbox", "default", "config"));
  expect(env.GH_CONFIG_DIR).toBe("/forwarded/gh");
});

test("a TMPDIR inside the operator's state directory is not where the sandbox goes", () => {
  const source: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    HOME: "/opt/operator-home",
    XDG_CONFIG_HOME: "/opt/operator-home/.config",
    /* What a restricted stage is handed: the scratch directory the Viewer
       made for it under statePath("scratch"). Honouring it put the agent's
       "isolated" root inside the operator's own state directory, and every
       directory the agent then mktemped read as the operator's. */
    TMPDIR: "/opt/operator-home/.config/agent-log-viewer/state/scratch/llv-read-only-stage-a1b2c3/tmp",
  };

  const root = agentConfigSandboxRoot(source, "/opt/operator-home/.config/agent-log-viewer/accounts/claude/lane");

  expect(root).toBe(path.join(os.tmpdir(), "llv-spawn-sandbox", "lane"));
  expect(underOperatorRoot(root, source)).toBeFalse();
});
