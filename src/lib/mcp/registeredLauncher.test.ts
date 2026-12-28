import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cliRuntimeHostConfig } from "../../../bin/server-runtime.mjs";
import { applyClaudeSpawnPolicy, viewerMcpServerEntry, withReleaseLauncher } from "@/lib/agent/spawnPolicy";
import { headlessCodexThreadConfig } from "@/lib/codexHeadlessConfig";
import { freshSpecFor } from "@/lib/agent/cli";
import { mcpLauncherImports } from "@/runtime-host/mcpRuntimeRelease";
import { reportRegisteredLaunchers } from "./registeredLauncher";

const SOURCE_BIN = path.resolve(import.meta.dir, "../../../bin");
let sandbox: string;
let installRoot: string;
let release: string;
let launcher: string;
let releaseLauncher: string;

function installLauncher(root: string, note = "") {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["mcp-server.mjs", ...mcpLauncherImports(SOURCE_BIN)]) fs.copyFileSync(path.join(SOURCE_BIN, name), path.join(bin, name));
  if (note) fs.appendFileSync(path.join(bin, "mcp-server.mjs"), `// ${note}\n`);
  return path.join(bin, "mcp-server.mjs");
}

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-registered-launcher-")));
  installRoot = path.join(sandbox, "install");
  launcher = installLauncher(installRoot, "an older launcher");
  release = path.join(sandbox, "cache", "delegatus", "self-update", cliRuntimeHostConfig(installRoot).installId, "releases", "0123456789ab");
  releaseLauncher = installLauncher(release);
});
afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

test("a registered launcher of this install starts the serving release's launcher", () => {
  const definition = { command: "node", args: ["--flag", launcher, "tail"], env: { KEPT: "yes" } };
  expect(withReleaseLauncher(definition, release)).toEqual({ command: "node", args: ["--flag", releaseLauncher, "tail"], env: { KEPT: "yes" } });
  expect(definition.args[1]).toBe(launcher);
  // The Viewer of a built release runs from its standalone server directory.
  const standalone = path.join(release, ".next", "standalone");
  fs.mkdirSync(standalone, { recursive: true });
  expect(withReleaseLauncher(definition, standalone).args).toEqual(["--flag", releaseLauncher, "tail"]);
  // A path written through a link, and one that names a retired release.
  const link = path.join(sandbox, "linked");
  fs.symlinkSync(installRoot, link);
  expect(withReleaseLauncher({ args: [path.join(link, "bin", "mcp-server.mjs")] }, release).args).toEqual([releaseLauncher]);
  expect(withReleaseLauncher({ args: [path.join(path.dirname(release), "ba9876543210", "bin", "mcp-server.mjs")] }, release).args).toEqual([releaseLauncher]);
});

test("a packaged self-update release replaces the npm install's launcher", () => {
  const packaged = path.join(path.dirname(release), "npm-1.2.3", "node_modules", "delegatus-cli");
  const own = installLauncher(packaged);
  const standalone = path.join(packaged, "dist", "standalone");
  fs.mkdirSync(standalone, { recursive: true });
  expect(withReleaseLauncher({ args: [launcher] }, standalone).args).toEqual([own]);
});

test("other installs, wrappers and installs without a release keep their registered launcher", () => {
  const foreign = installLauncher(path.join(sandbox, "another"));
  for (const definition of [{ command: "bun", args: [foreign] }, { command: "delegatus-mcp" }, { command: "bun", args: [path.join(installRoot, "bin", "wrapper.mjs")] },
    { command: "bun", args: ["bin/mcp-server.mjs"] }, { url: "http://127.0.0.1:1/api/mcp" }]) {
    expect(withReleaseLauncher(definition, release)).toBe(definition);
  }
  const definition = { command: "bun", args: [launcher] };
  // The install root itself, an npm package or an image, and a directory without a launcher.
  for (const cwd of [installRoot, path.join(sandbox, "another"), sandbox]) expect(withReleaseLauncher(definition, cwd)).toBe(definition);
});

test("an unregistered agent of a release starts that release's launcher; others keep the published runtime first", () => {
  const home = path.join(sandbox, "home");
  const stable = installLauncher(path.join(home, ".agents", "tools", "llv-mcp-runtime"));
  expect(viewerMcpServerEntry(release, { HOME: home }).args).toEqual([releaseLauncher]);
  expect(viewerMcpServerEntry(installRoot, { HOME: home }).args).toEqual([stable]);
});

test("Codex threads, terminal Codex and Claude launches all replace the registered launcher", () => {
  const home = path.join(sandbox, "account");
  const codex = path.join(sandbox, "codex");
  fs.mkdirSync(home);
  const registered = { type: "stdio", command: "bun", args: [launcher] };
  const config = JSON.stringify({ mcpServers: { viewer: registered } });
  fs.writeFileSync(path.join(home, ".claude.json"), config);
  fs.writeFileSync(codex, `#!/bin/sh\ncase "$*" in *"mcp list"*) printf '%s' '${JSON.stringify([{ name: "viewer", enabled: true, transport: registered }])}' ;; esac\n`, { mode: 0o755 });
  const cwd = spyOn(process, "cwd").mockReturnValue(release);
  const previous = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = codex;
  try {
    const thread = headlessCodexThreadConfig({ config: { mcp_servers: { viewer: registered } } }) as { mcp_servers: { viewer: { command: string; args: string[] } } };
    expect(thread.mcp_servers.viewer).toMatchObject({ command: "bun", args: [releaseLauncher] });
    expect(freshSpecFor("codex", sandbox, { codexHome: home }).command).toContain(`mcp_servers.viewer.args=["${releaseLauncher}"]`);
    const installed = applyClaudeSpawnPolicy(home, { profileId: "registered", cwd: sandbox });
    expect(JSON.parse(fs.readFileSync(installed.mcpConfigPath, "utf8")).mcpServers.viewer).toMatchObject({ command: "bun", args: [releaseLauncher] });
    expect(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).toBe(config);
    cwd.mockReturnValue(installRoot);
    expect(freshSpecFor("codex", sandbox, { codexHome: home }).command).not.toContain("mcp_servers.viewer.args");
  } finally {
    cwd.mockRestore();
    if (previous === undefined) delete process.env.LLV_CODEX_BINARY; else process.env.LLV_CODEX_BINARY = previous;
  }
});

test("a serving release names each registered launcher that differs from its own in one line", async () => {
  const home = path.join(sandbox, "home"), codexHome = path.join(home, ".codex"), accountsRoot = path.join(sandbox, "accounts");
  const toml = (args: string) => `[mcp_servers.viewer]\ncommand = "bun"\nargs = [${JSON.stringify(args)}]\n`;
  const missing = path.join(sandbox, "removed", "bin", "mcp-server.mjs");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { viewer: { command: "bun", args: [launcher] } } }));
  fs.writeFileSync(path.join(codexHome, "config.toml"), toml(launcher));
  for (const [engine, account, name, text] of [["codex", "one", "config.toml", toml(missing)], ["codex", "two", "config.toml", "not = [toml"], ["claude", "three", ".claude.json", "{}"]] as const) {
    fs.mkdirSync(path.join(accountsRoot, engine, account), { recursive: true });
    fs.writeFileSync(path.join(accountsRoot, engine, account, name), text);
  }
  // An account sharing the operator's file through a link counts once.
  fs.mkdirSync(path.join(accountsRoot, "codex", "linked"));
  fs.symlinkSync(path.join(codexHome, "config.toml"), path.join(accountsRoot, "codex", "linked", "config.toml"));
  const report = async (packageCwd = release) => {
    const lines: string[] = [];
    await reportRegisteredLaunchers(line => { lines.push(line); }, { home, codexHome, accountsRoot, packageCwd });
    return lines;
  };
  const lines = await report();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`${launcher} (2 configurations; agents started by Delegatus get`);
  expect(lines[0]).toContain(`${missing} (1 configuration, missing; `);

  // Same launcher, different sibling module: still a different launcher.
  fs.rmSync(path.join(accountsRoot, "codex", "one"), { recursive: true });
  fs.copyFileSync(releaseLauncher, launcher);
  expect(await report()).toEqual([]);
  fs.appendFileSync(path.join(installRoot, "bin", "mcp-lifetime.mjs"), "// older\n");
  expect(await report()).toHaveLength(1);
  // The install root serving itself has nothing to say.
  expect(await report(installRoot)).toEqual([]);
});
