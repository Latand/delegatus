import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanCodexArgs, openCleanCodexHome } from "./cleanCodexHome";
import { applyClaudeSpawnPolicy, claudeSettingSourceArgs } from "./spawnPolicy";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { headlessCodexThreadConfig } from "@/lib/codexHeadlessConfig";
import { parseStartContext } from "./startContext";

const directories: string[] = [];
function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clean-account-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("in-place and atomic sign-in updates converge on the account file, including after interrupted custody", async () => {
  const account = directory();
  const auth = path.join(account, "auth.json");
  fs.writeFileSync(auth, "first");
  const home = await openCleanCodexHome(account);
  const local = path.join(home.home, "auth.json");
  let modified = 1_900_000_000;
  const replace = (value: string) => {
    fs.writeFileSync(local + ".next", value);
    modified += 10;
    fs.utimesSync(local + ".next", modified, modified);
    fs.renameSync(local + ".next", local);
  };
  const shared = (value: string) => {
    expect(fs.readFileSync(auth, "utf8")).toBe(value);
    expect(fs.realpathSync(local)).toBe(fs.realpathSync(auth));
    expect(fs.lstatSync(local).isSymbolicLink()).toBe(true);
  };
  try {
    fs.writeFileSync(local, "second");
    fs.utimesSync(auth, modified, modified);
    shared("second");
    replace("third");
    const deadline = performance.now() + 3000;
    while (!fs.lstatSync(local).isSymbolicLink() && performance.now() < deadline) await Bun.sleep(10);
    shared("third");
    fs.writeFileSync(auth, "fourth");
    fs.utimesSync(auth, modified, modified);
    expect(fs.readFileSync(local, "utf8")).toBe("fourth");
    replace("fifth");
  } finally { home.close(); }
  shared("fifth");
  replace("interrupted");
  const resumed = await openCleanCodexHome(account);
  try {
    shared("interrupted");
    expect(resumed.home).toBe(home.home);
    const file = path.join(home.home, "sessions", "rollout.jsonl");
    expect(home.transcript(file)).toBe(path.join(fs.realpathSync(account), "sessions", "rollout.jsonl"));
    fs.writeFileSync(file, "fixture");
    expect(home.transcript(file)).toBe(fs.realpathSync(file));
    expect(fs.readlinkSync(path.join(home.home, "rules"))).toBe(path.join(fs.realpathSync(account), "rules"));
    const other = await openCleanCodexHome(directory());
    try { expect(other.home).not.toBe(home.home); } finally { other.close(); }
  } finally { resumed.close(); }
  for (const delta of [10, 0]) {
    replace("stale replacement");
    fs.writeFileSync(auth, "signed in again");
    fs.utimesSync(auth, modified + delta, modified + delta);
    const recovered = await openCleanCodexHome(account);
    try { shared("signed in again"); } finally { recovered.close(); }
  }
  fs.unlinkSync(local);
  fs.symlinkSync(path.join(account, "other"), local);
  await expect(openCleanCodexHome(account)).rejects.toThrow("Unexpected entry");
});

test.each([false, true])("clean options retain tool guards and isolate instructions with repository %s", repository => {
  const home = directory();
  const cwd = path.join(directory(), "project");
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  const hook = (command: string) => [{ hooks: [{ type: "command", command }] }];
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    permissions: { deny: ["Read(./locked)"], ask: ["Bash"] }, env: { EXAMPLE: "kept" }, model: "fixture",
    hooks: { PreToolUse: hook("guard"), PermissionRequest: hook("decide"), SessionStart: hook("intro"), UserPromptSubmit: hook("submit") },
  }));
  fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({
    permissions: { deny: ["Read(./private)"] }, hooks: { PreToolUse: hook("check"), SessionStart: hook("project") },
  }));
  const installed = applyClaudeSpawnPolicy(home, { cleanRepository: repository, cwd });
  const settings = JSON.parse(fs.readFileSync(installed.settingsPath, "utf8"));
  expect(settings.autoMemoryEnabled).toBe(false);
  expect(settings.model).toBe("fixture");
  expect(settings.env.EXAMPLE).toBe("kept");
  expect(settings.permissions.ask).toEqual(["Bash"]);
  expect(settings.permissions.deny).toContain("Read(./locked)");
  expect(settings.hooks.PreToolUse).toContainEqual(hook("guard")[0]);
  expect(settings.hooks.PermissionRequest).toEqual(hook("decide"));
  expect(settings.hooks.SessionStart).toBeUndefined();
  expect(settings.hooks.UserPromptSubmit).toBeUndefined();
  if (!repository) {
    expect(settings.permissions.deny).toContain("Read(./private)");
    expect(settings.hooks.PreToolUse).toContainEqual(hook("check")[0]);
  } else expect(settings.claudeMdExcludes).toContain(path.join(path.dirname(cwd), "CLAUDE.md").split(path.sep).join("/"));
  expect(JSON.parse(fs.readFileSync(installed.mcpConfigPath, "utf8")).mcpServers.viewer).toBeDefined();
  expect(claudeSettingSourceArgs(repository)).toEqual(["--setting-sources", repository ? "project" : ""]);
  expect(claudeSettingSourceArgs(undefined)).toEqual([]);
  const args = cleanCodexArgs(repository);
  expect(args.includes("project_doc_max_bytes=0")).toBe(!repository);
  expect(args).toContain("cli_auth_credentials_store=file");
  expect(args).toContain("skills.include_instructions=false");
  const profile = emptyLaunchProfile({ startContext: parseStartContext({ clean: true, repository }) });
  const config = headlessCodexThreadConfig({ config: { mcp_servers: {} } }, false, ["viewer"], [], "stdio", [],
    profile.cleanMemory, profile.omitSkillsInstructions);
  expect(config).toMatchObject({ features: { memories: false }, skills: { include_instructions: false }, mcp_servers: { viewer: { enabled: true } } });
});

test("Claude anchors file rules at each disabled source and preserves literal directory grants", () => {
  const home = directory();
  const cwd = directory();
  const base = directory();
  const accountPath = path.join(base, "settings.json");
  const fixed = ["Read(./relative)", "Read(~/personal)", "Read(//absolute)", "Read(bare)", "Bash(/bin/tool:*)"];
  const permissions = { allow: ["Edit(/editable/**)", ...fixed], ask: ["Write(/output)"], deny: ["Read(/private)"],
    additionalDirectories: ["/shared", "./local"] };
  fs.writeFileSync(accountPath, JSON.stringify({ permissions }));
  fs.mkdirSync(path.join(cwd, ".claude"));
  fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions }));
  const installed = applyClaudeSpawnPolicy(home, { cleanRepository: false, cwd, baseSettingsPath: accountPath });
  const result = JSON.parse(fs.readFileSync(installed.settingsPath, "utf8")).permissions;
  for (const dir of [base, fs.realpathSync(cwd)]) {
    const prefix = "//" + dir.split(path.sep).join("/").replace(/^\//, "");
    expect(result.allow).toContain("Edit(" + prefix + "/editable/**)");
    expect(result.ask).toContain("Write(" + prefix + "/output)");
    expect(result.deny).toContain("Read(" + prefix + "/private)");
  }
  for (const rule of fixed) expect(result.allow).toContain(rule);
  expect(result.additionalDirectories).toEqual(permissions.additionalDirectories);
});

test("Codex keeps only tool guard trust for this account and rereads it on the next open", async () => {
  const account = fs.realpathSync(directory());
  const config = path.join(account, "config.toml");
  const hooks = path.join(account, "hooks.json");
  const group = [{ matcher: "Bash", hooks: [{ type: "command", command: "exit 2" }] }];
  fs.writeFileSync(hooks, JSON.stringify({ hooks: { PermissionRequest: group, UserPromptSubmit: group } }));
  const key = (file: string) => file + ":permission_request:0:0";
  const state = (file: string) => "[hooks.state." + JSON.stringify(key(file)) + "]\nenabled=false\n";
  fs.writeFileSync(config, 'developer_instructions="discard"\n[shell_environment_policy]\nexclude=["PRIVATE"]\n'
    + '[shell_environment_policy.set]\nCUSTOM="discard"\n' + state(hooks) + state(path.join(directory(), "hooks.json")));
  const first = await openCleanCodexHome(account);
  const localHooks = path.join(first.home, "hooks.json");
  const read = () => Bun.TOML.parse(fs.readFileSync(path.join(first.home, "config.toml"), "utf8"));
  try {
    expect(JSON.parse(fs.readFileSync(localHooks, "utf8"))).toEqual({ hooks: { PermissionRequest: group } });
    expect(read()).toEqual({ hooks: { state: { [key(localHooks)]: { enabled: false } } },
      shell_environment_policy: { exclude: ["PRIVATE"] } });
  } finally { first.close(); }
  fs.unlinkSync(hooks);
  fs.unlinkSync(config);
  const next = await openCleanCodexHome(account);
  try {
    expect(read()).toEqual({ hooks: { state: {} } });
    expect(JSON.parse(fs.readFileSync(localHooks, "utf8"))).toEqual({ hooks: {} });
  } finally { next.close(); }
  fs.writeFileSync(hooks, "{");
  await expect(openCleanCodexHome(account)).rejects.toThrow("Cannot read Codex account guard settings");
});
