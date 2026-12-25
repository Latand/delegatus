import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { fixtureForgeAccount, fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { realExec } from "@/lib/workflows/provision";
import { controllerCommitIdentityEnv } from "./controllerCommitIdentity";
import * as forgeCommitAccount from "./forgeCommitAccount";
import { DELEGATUS_COAUTHOR, GIT_CONFIG_IDENTITY, REPOSITORY_IDENTITY, repositoryCommitIdentity, repositoryPublicationSource, verifyRepositoryCommitRange } from "./repositoryCommitIdentity";
import { prepareStageGitGuard } from "./stageAttemptGuard";
import { agentCodexPublicationPolicy, agentPublicationIdentityEnv } from "./agentPublicationIdentity";
import { withAgentConfigSandbox } from "@/lib/runtime/agentConfigSandbox";
import { prepareAgentPublicationSpec, shellQuote, withSpawnCapability } from "@/lib/agent/cli";
import { prepareHeadlessPublication } from "@/lib/agent/headless";
import { applyClaudeSpawnPolicy } from "@/lib/agent/spawnPolicy";
import { commitMessageFindings } from "../../../scripts/privacy-publication-gate";

async function fixture(repositoryName = "renamed-project", protectCommitEmail = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "repository-identity-"));
  const repo = path.join(root, repositoryName); fs.mkdirSync(repo);
  const source: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.keys(process.env).filter(k => k.startsWith("GIT_")).map(k => [k, undefined])), PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: path.join(root, "xdg"),
    TMPDIR: root, LLV_STATE_DIR: path.join(root, "state"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "global"),
    NODE_ENV: "test", ...controllerCommitIdentityEnv() };
  const run = async (args: string[], env: NodeJS.ProcessEnv = source, cwd = repo) => {
    const r = await realExec("git", args, cwd, { ...process.env, ...Object.fromEntries(Object.keys(process.env).filter(k => k.startsWith("GIT_")).map(k => [k, undefined])), ...env });
    expect(r.code, r.stderr).toBe(0); return r.stdout.trim();
  };
  await run(["init", "-q", "-b", "main"]);
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = source.LLV_STATE_DIR;
  seedForgeCommitAccount();
  if (protectCommitEmail) updateOperatorSettings({ protectCommitEmail: true }, "2026-11-26T16:10:00Z");
  return { root, repo, source, run, close: () => {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  } };
}
const email = ["fixture", "example.invalid"].join("@");

test.each(["fresh install", "existing settings", "explicit opt-out"] as const)("Git config supplies authorship without a GitHub lookup for %s", async install => {
  const f = await fixture("renamed-project", false);
  const lookup = spyOn(forgeCommitAccount, "resolveForgeCommitAccount");
  try {
    if (install === "existing settings") updateOperatorSettings({ locale: "uk", commitAttribution: false });
    if (install === "explicit opt-out") updateOperatorSettings({ protectCommitEmail: false });
    await f.run(["config", "user.name", "Repository Fixture"]);
    await f.run(["config", "user.email", email]);
    const source = await repositoryPublicationSource(f.repo, f.source);
    expect(source[REPOSITORY_IDENTITY]).toBe(GIT_CONFIG_IDENTITY);
    const env = withAgentConfigSandbox({ ...f.source }, source);
    expect(env.GIT_AUTHOR_EMAIL).toBeUndefined();
    expect(env.GIT_COMMITTER_EMAIL).toBeUndefined();
    const codex = agentCodexPublicationPolicy({ include_only: ["PATH", "HOME"] }, source);
    expect(codex.set).not.toHaveProperty("GIT_AUTHOR_EMAIL");
    expect(codex.include_only).toContain(REPOSITORY_IDENTITY);
    await f.run(["commit", "--allow-empty", "-qm", "configured author"], env);
    expect(await f.run(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(
      ["Repository Fixture", email, "Repository Fixture", email].join("\n"),
    );
    const committer = ["committer", "example.invalid"].join("@");
    await f.run(["config", "committer.email", committer]);
    await f.run(["commit", "--amend", "--allow-empty", "-qm", "amended configured author"], env);
    expect(await f.run(["log", "-1", "--format=%ae%n%ce"])).toBe(`${email}\n${committer}`);
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toBe(install === "existing settings" ? "" : DELEGATUS_COAUTHOR);
    expect(lookup).not.toHaveBeenCalled();
  } finally { lookup.mockRestore(); f.close(); }
});

test("an unreadable protection setting refuses the agent's commit and names the repair", async () => {
  const f = await fixture();
  try {
    await f.run(["config", "user.name", "Repository Fixture"]);
    await f.run(["config", "user.email", email]);
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    const base = await f.run(["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "operator-settings.json"), "{");
    const env = withAgentConfigSandbox({ ...f.source }, await repositoryPublicationSource(f.repo, f.source));
    const refused = await realExec("git", ["commit", "--allow-empty", "-qm", "leaks the address"], f.repo, { ...process.env, ...env });
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("operator-settings.json");
    expect(await f.run(["rev-parse", "HEAD"])).toBe(base);
    fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "operator-settings.json"));
    const open = withAgentConfigSandbox({ ...f.source }, await repositoryPublicationSource(f.repo, f.source));
    await f.run(["commit", "--allow-empty", "-qm", "configured author"], open);
    expect(await f.run(["log", "-1", "--format=%ae"])).toBe(email);
  } finally { f.close(); }
});

const attributionAddress = ["noreply", "openai.com"].join("@");
const attribution = `Co-Authored-By: Build Agent <${attributionAddress}>`;
const signoff = `Signed-Off-By: Build Agent <${attributionAddress}>`;

test.each([
  ["plain", [`Co-Authored-By: Build Agent ${attributionAddress}`], [attribution, DELEGATUS_COAUTHOR]],
  ["bracketed", [attribution], [attribution, DELEGATUS_COAUTHOR]],
  ["doubled", [`Co-Authored-By: Build Agent <<${attributionAddress}>>`], [attribution, DELEGATUS_COAUTHOR]],
  ["doubled continuation", [`Co-Authored-By: Build Agent\n  <<${attributionAddress}>>`], [attribution, DELEGATUS_COAUTHOR]],
  ["separate message paragraphs", [attribution, DELEGATUS_COAUTHOR], [attribution, DELEGATUS_COAUTHOR]],
  ["duplicate trailers", [`${attribution}\n${attribution.toLowerCase()}\n${signoff}\n${signoff}\n${DELEGATUS_COAUTHOR}\n${DELEGATUS_COAUTHOR}`],
    [attribution, signoff, DELEGATUS_COAUTHOR]],
] as const)("repository commits normalize %s attribution", async (_shape, paragraphs, expected) => {
  const f = await fixture();
  try {
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    const base = await f.run(["rev-parse", "HEAD"]);
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    await f.run(["commit", "--allow-empty", "-m", "agent work", ...paragraphs.flatMap(value => ["-m", value])], env);
    expect([...commitMessageFindings(f.repo, base)]).toEqual([]);
    const message = ["agent work", "", ...expected].join("\n");
    expect(await f.run(["log", "-1", "--format=%B"])).toBe(message);
    await f.run(["commit", "--amend", "--allow-empty", "--no-edit"], env);
    expect(await f.run(["log", "-1", "--format=%B"])).toBe(message);
  } finally { f.close(); }
});

test.each(["configured", "privacy"] as const)("a merger commit uses the %s publication policy and bound commit identity", async policy => {
  const f = await fixture();
  try {
    await f.run(["config", "user.name", "Repository Fixture"]);
    await f.run(["config", "user.email", email]);
    if (policy === "privacy") {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "../../..", "package.json"), "utf8"));
      fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": manifest.scripts["privacy:check"] } }));
      fs.mkdirSync(path.join(f.repo, "scripts"));
      fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    }
    const source = await repositoryPublicationSource(f.repo, f.source);
    const expected = policy === "configured"
      ? { GIT_AUTHOR_NAME: "Repository Fixture", GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_NAME: "Repository Fixture", GIT_COMMITTER_EMAIL: fixtureNoreply }
      : controllerCommitIdentityEnv();
    expect(source[REPOSITORY_IDENTITY]).toBe(policy === "configured"
      ? JSON.stringify({ policy: "repository", env: expected, coauthor: DELEGATUS_COAUTHOR }) : undefined);
    // A later configuration change cannot replace the identity selected at launch.
    await f.run(["config", "user.name", "Later Fixture"]);
    await f.run(["config", "user.email", ["later", "example.invalid"].join("@")]);
    const env = { ...f.source, ...agentPublicationIdentityEnv(source) };
    expect(env).toMatchObject(expected);
    const machineAttribution = "Co-Authored-By: Build Agent <" + ["no-reply", "build.example.invalid"].join("@") + ">";
    await f.run(["commit", "--allow-empty", "-qm", policy === "configured" ? "reviewed change" : `reviewed change\n\n${machineAttribution}`], env);
    expect(await f.run(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe([
      expected.GIT_AUTHOR_NAME, expected.GIT_AUTHOR_EMAIL, expected.GIT_COMMITTER_NAME, expected.GIT_COMMITTER_EMAIL,
    ].join("\n"));
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toBe(policy === "configured" ? DELEGATUS_COAUTHOR : machineAttribution);
  } finally { f.close(); }
});

test.each(["local", "global", "included", "worktree"] as const)("repository identity reads %s user config, ignoring inherited and role identities", async kind => {
  const f = await fixture();
  try {
    const scope = kind === "global" ? "--global" : "--local";
    await f.run(["config", scope, "user.name", "Repository Fixture"]);
    await f.run(["config", scope, "user.email", email]);
    if (kind === "included") {
      await f.run(["config", "--unset", "user.name"]); await f.run(["config", "--unset", "user.email"]);
      const included = path.join(f.root, "included");
      fs.writeFileSync(included, `[user]\nname = Repository Fixture\nemail = ${email}\n`);
      await f.run(["config", "--global", "include.path", included]);
    }
    await f.run(["config", "author.name", "Role Fixture"]);
    await f.run(["config", "committer.email", ["other", "example.invalid"].join("@")]);
    let cwd = f.repo;
    if (kind === "worktree") {
      await f.run(["commit", "--allow-empty", "-qm", "base"]);
      cwd = path.join(f.root, "lane");
      await f.run(["worktree", "add", "-qb", "lane", cwd]);
      await f.run(["config", "extensions.worktreeConfig", "true"]);
      await f.run(["config", "user.name", "Shared Fixture"]);
      await f.run(["config", "--worktree", "user.name", "Repository Fixture"], f.source, cwd);
    }
    const before = await f.run(["config", "--local", "--list"]);
    const readSource = { ...f.source, GIT_DIR: path.join(f.root, "unrelated-git"), GIT_WORK_TREE: path.join(f.root, "unrelated-tree"),
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Injected Fixture" };
    const identity = await repositoryCommitIdentity(cwd, realExec, readSource);
    expect(identity).toEqual({ policy: "repository", env: { GIT_AUTHOR_NAME: "Repository Fixture", GIT_AUTHOR_EMAIL: fixtureNoreply,
      GIT_COMMITTER_NAME: "Repository Fixture", GIT_COMMITTER_EMAIL: fixtureNoreply }, coauthor: DELEGATUS_COAUTHOR });
    expect(await f.run(["config", "--local", "--list"])).toBe(before);
  } finally { f.close(); }
});

test("publication verification skips published upstream history despite a stale local base", async () => {
  const f = await fixture();
  const remote = path.join(f.root, "remote.git");
  const foreign = path.join(f.root, "foreign");
  try {
    await f.run(["init", "-q", "--bare", "--initial-branch=main", remote], f.source, f.root);
    await f.run(["config", "user.name", "Fixture Owner"]);
    await f.run(["config", "user.email", fixtureNoreply]);
    fs.writeFileSync(path.join(f.repo, "tracked.txt"), "base\n");
    await f.run(["add", "tracked.txt"]);
    await f.run(["commit", "-qm", "base"]);
    await f.run(["remote", "add", "origin", remote]);
    await f.run(["push", "origin", "main"]);
    await f.run(["checkout", "-qb", "topic"]);
    await f.run(["clone", remote, foreign], f.source, f.root);
    await f.run(["config", "user.name", "Foreign Fixture"], f.source, foreign);
    await f.run(["config", "user.email", ["foreign", "example.invalid"].join("@")], f.source, foreign);
    await f.run(["commit", "--allow-empty", "-qm", "main advances"], f.source, foreign);
    await f.run(["push", "origin", "main"], f.source, foreign);
    await f.run(["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    await f.run(["merge", "--no-ff", "origin/main", "-m", "merge main"], {
      ...f.source, GIT_AUTHOR_NAME: "Fixture Owner", GIT_AUTHOR_EMAIL: fixtureNoreply,
      GIT_COMMITTER_NAME: "Fixture Owner", GIT_COMMITTER_EMAIL: fixtureNoreply,
    });

    expect(await verifyRepositoryCommitRange(f.repo, "main..topic", fixtureNoreply, realExec)).toBeNull();
    const bad = await realExec("git", ["commit", "--allow-empty", "-m", "private identity"], f.repo, {
      ...f.source, GIT_AUTHOR_NAME: "Fixture Owner", GIT_AUTHOR_EMAIL: ["private", "example.invalid"].join("@"),
      GIT_COMMITTER_NAME: "Fixture Owner", GIT_COMMITTER_EMAIL: ["private", "example.invalid"].join("@"),
    });
    expect(bad.code, bad.stderr).toBe(0);
    expect(await verifyRepositoryCommitRange(f.repo, "main..topic", fixtureNoreply, realExec)).toContain("installation owner's noreply mailbox");
  } finally { f.close(); }
});

test.each(["absent", "partial"])("repository identity supplies the account identity with %s Git user config", async kind => {
  const f = await fixture();
  try {
    if (kind === "partial") await f.run(["config", "user.name", "Repository Fixture"]);
    const name = kind === "partial" ? "Repository Fixture" : fixtureForgeAccount.login;
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source)).toEqual({ policy: "repository",
      env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: fixtureNoreply },
      coauthor: DELEGATUS_COAUTHOR });
  } finally { f.close(); }
});

test.each([true, false])("a stage uses owner noreply in a repository with a privacy policy (attribution: %s)", async attribution => {
  const f = await fixture();
  try {
    await f.run(["config", "--global", "user.name", "Repository Fixture"]);
    await f.run(["config", "--global", "user.email", email]);
    const before = fs.readFileSync(f.source.GIT_CONFIG_GLOBAL!, "utf8");
    fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    fs.mkdirSync(path.join(f.repo, "scripts"));
    fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    await f.run(["add", "package.json", "scripts"]);
    await f.run(["commit", "-qm", "base"]);
    const lane = path.join(f.root, "lane");
    await f.run(["worktree", "add", "-qb", "topic", lane]);
    if (!attribution) updateOperatorSettings({ commitAttribution: false }, "2026-11-26T16:10:00Z");
    const guard = await prepareStageGitGuard("fixture-launch", lane, realExec, "2026-11-26T16:10:00Z", () => {});
    const source = await repositoryPublicationSource(lane, { ...f.source, ...guard });
    const env = { ...source, ...agentPublicationIdentityEnv(source) };
    await f.run(["commit", "--allow-empty", "-qm", "lane change"], env, lane);
    expect(await f.run(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"], f.source, lane)).toBe(
      ["Repository Fixture", fixtureNoreply, "Repository Fixture", fixtureNoreply].join("\n"),
    );
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"], f.source, lane)).toBe(attribution ? DELEGATUS_COAUTHOR : "");
    expect(fs.readFileSync(f.source.GIT_CONFIG_GLOBAL!, "utf8")).toBe(before);
    fs.unlinkSync(path.join(f.source.LLV_STATE_DIR!, "forge-commit-account.json"));
    const unresolved = await repositoryPublicationSource(lane, { ...f.source, ...guard });
    const failed = await realExec("git", ["commit", "--allow-empty", "-qm", "cannot commit"], lane, {
      ...unresolved, ...agentPublicationIdentityEnv(unresolved),
    });
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain("gh auth login --hostname github.com");
  } finally { f.close(); }
});

test("without the opt-in a privacy policy repository keeps the noreply address, and a missing account blocks nothing", async () => {
  const f = await fixture("renamed-project", false);
  try {
    await f.run(["config", "user.name", "Repository Fixture"]); await f.run(["config", "user.email", email]);
    fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    fs.mkdirSync(path.join(f.repo, "scripts"));
    fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane")).toMatchObject({
      policy: "repository", env: { GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_EMAIL: fixtureNoreply },
    });
    fs.unlinkSync(path.join(f.source.LLV_STATE_DIR!, "forge-commit-account.json"));
    const unresolved = await repositoryCommitIdentity(f.repo, realExec, f.source, "lane");
    expect(unresolved.policy).toBe(GIT_CONFIG_IDENTITY);
    expect(unresolved.refusal).toBeUndefined();
  } finally { f.close(); }
});

test.each([["renamed-project", false], ["renamed-project ", true]] as const)(
  "standalone launch retains checked-in machine policy in %s (protection=%s)", async (repositoryName, protectCommitEmail) => {
  const f = await fixture(repositoryName, protectCommitEmail);
  try {
    await f.run(["config", "user.name", "Repository Fixture"]); await f.run(["config", "user.email", email]);
    fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    fs.mkdirSync(path.join(f.repo, "scripts")); fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    const user = await repositoryPublicationSource(f.repo, f.source);
    // A retained launch binding from another repository cannot choose policy.
    user[REPOSITORY_IDENTITY] = JSON.stringify({ env: { GIT_AUTHOR_NAME: "Unrelated Fixture", GIT_AUTHOR_EMAIL: email }, coauthor: DELEGATUS_COAUTHOR });
    const source = await repositoryPublicationSource(f.repo, user);
    expect(source[REPOSITORY_IDENTITY]).toBeUndefined();
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source)).toEqual({ policy: "machine", env: controllerCommitIdentityEnv() });
    const env = agentPublicationIdentityEnv(source);
    expect(env.GIT_AUTHOR_NAME).toBe("Delegatus");
    await f.run(["commit", "--allow-empty", "-qm", "policy preserved"], { ...f.source, ...env });
    expect(await f.run(["log", "-1", "--format=%an%n%ae"])).toBe("Delegatus\n" + controllerCommitIdentityEnv().GIT_AUTHOR_EMAIL);
    expect(await f.run(["log", "-1", "--format=%B"])).not.toContain(DELEGATUS_COAUTHOR);
  } finally { f.close(); }
});

test.each(["claude", "codex"] as const)("%s settings and sandbox keep repository authorship and add one coauthor through real hooks", async engine => {
  const f = await fixture();
  try {
    await f.run(["config", "user.name", "Repository Fixture"]); await f.run(["config", "user.email", email]);
    const before = await f.run(["config", "--local", "--list"]);
    const source = await repositoryPublicationSource(f.repo, f.source);
    const env = withAgentConfigSandbox({ ...f.source }, source);
    if (engine === "codex") Object.assign(env, agentCodexPublicationPolicy({ include_only: ["PATH", "HOME"] }, source).set);
    else {
      const policy = applyClaudeSpawnPolicy(f.root, { cwd: f.repo, publicationEnv: source });
      Object.assign(env, JSON.parse(fs.readFileSync(policy.settingsPath, "utf8")).env);
    }
    await f.run(["commit", "--allow-empty", "-qm", "user work"], env);
    await f.run(["commit", "--amend", "--allow-empty", "--no-edit"], env);
    expect(await f.run(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(["Repository Fixture", fixtureNoreply, "Repository Fixture", fixtureNoreply].join("\n"));
    expect((await f.run(["log", "-1", "--format=%B"])).split(DELEGATUS_COAUTHOR)).toHaveLength(2);
    expect(await f.run(["config", "--local", "--list"])).toBe(before);
  } finally { f.close(); }
});

test("identity read errors and hostile multiline values refuse without exposing values", async () => {
  const f = await fixture();
  try {
    await expect(repositoryCommitIdentity(f.repo, async () => ({ code: 128, stdout: "", stderr: "private diagnostic" }), f.source)).rejects.toThrow("values withheld");
    await f.run(["config", "user.name", "Fixture\nspoofed trailer"]); await f.run(["config", "user.email", email]);
    expect((await repositoryCommitIdentity(f.repo, realExec, f.source)).env.GIT_AUTHOR_NAME).toBe(fixtureForgeAccount.login);
    fs.writeFileSync(path.join(f.repo, "package.json"), "{broken");
    await expect(repositoryCommitIdentity(f.repo, realExec, f.source)).rejects.toThrow("publication configuration could not be read");
  } finally { f.close(); }
});

test.each([["malformed", "malformed private value"], ["null", "null"], ["forged", JSON.stringify({ env: {}, coauthor: "forged trailer" })]])("invalid retained %s identity binding refuses without logging its contents", (_shape, value) => {
  expect(() => agentPublicationIdentityEnv({ [REPOSITORY_IDENTITY]: value })).toThrow("Invalid repository Git identity (values withheld)");
});


test("terminal publication preserves literal identity text through shell and inline engine settings", async () => {
  const f = await fixture();
  try {
    const name = "Fixture '$& $(touch unexpected)";
    await f.run(["config", "user.name", name]); await f.run(["config", "user.email", email]);
    const script = path.join(f.root, "engine.mjs");
    fs.writeFileSync(script, `import { spawnSync } from "node:child_process";
const settings = JSON.parse(process.argv[3]);
const r = spawnSync("git", ["commit", "--allow-empty", "-qm", "terminal work"], { env: { ...process.env, ...settings.env }, stdio: "inherit" });
process.exit(r.status ?? 1);
`);
    const settings = { env: agentPublicationIdentityEnv(f.source), permissions: { deny: ["Edit"] } };
    const spec = await prepareAgentPublicationSpec({ engine: "claude", cwd: f.repo, windowName: "fixture",
      command: `${shellQuote(process.execPath)} ${shellQuote(script)} --settings ${shellQuote(JSON.stringify(settings))}`,
      publicationSettings: settings });
    const boot = withSpawnCapability(spec, "a".repeat(43));
    const result = await realExec("sh", ["-c", boot.command], f.repo, f.source);
    expect(result.code, result.stderr).toBe(0);
    expect(await f.run(["log", "-1", "--format=%an%n%ae"])).toBe(name + "\n" + fixtureNoreply);
    expect(await f.run(["log", "-1", "--format=%B"])).toContain(DELEGATUS_COAUTHOR);
    expect(fs.existsSync(path.join(f.repo, "unexpected"))).toBe(false);
  } finally { f.close(); }
});

test("headless publication rebinds identity without losing existing engine restrictions", async () => {
  const f = await fixture();
  try {
    await f.run(["config", "user.name", "Repository Fixture"]); await f.run(["config", "user.email", email]);
    const prepared = await prepareHeadlessPublication({ command: "claude", args: ["--settings", JSON.stringify({ env: {}, permissions: { deny: ["Edit"] }, autoMemoryEnabled: false })],
      env: f.source, stdin: null, outputPath: null, sessionId: null, reviewerPath: null }, f.repo);
    expect(prepared.env.GIT_AUTHOR_NAME).toBe("Repository Fixture");
    const settings = JSON.parse(prepared.args[1]);
    expect(settings.permissions).toEqual({ deny: ["Edit"] }); expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.env.GIT_AUTHOR_EMAIL).toBe(fixtureNoreply);
    fs.mkdirSync(path.join(f.repo, "scripts")); fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    const rebound = await prepareHeadlessPublication(prepared, f.repo);
    expect(rebound.env.GIT_AUTHOR_NAME).toBe("Delegatus");
    expect(rebound.env[REPOSITORY_IDENTITY]).toBeUndefined();
    expect(JSON.parse(rebound.args[1]).env[REPOSITORY_IDENTITY]).toBeUndefined();
  } finally { f.close(); }
});

test("a running stage applies both attribution toggle directions and preserves body text and other trailers", async () => {
  const f = await fixture();
  try {
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    const message = path.join(f.root, "commit-message.txt");
    fs.writeFileSync(message, `initial work\n\nBody example:\n${DELEGATUS_COAUTHOR}\nKeep this literal line.\n\nCo-Authored-By: Other <noreply@example.invalid>\nCo-Authored-By:  Delegatus <noreply@delegatus.invalid>\n`);
    await f.run(["commit", "--allow-empty", "-F", message], env);
    expect(await f.run(["log", "-1", "--format=%B"])).toContain(DELEGATUS_COAUTHOR);
    updateOperatorSettings({ commitAttribution: false }, "2026-11-26T16:10:00Z");
    const settingsFile = path.join(f.source.LLV_STATE_DIR!, "operator-settings.json");
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).commitAttribution.value).toBe(false);
    expect(fs.readFileSync(path.join(env.LLV_AGENT_GIT_GUARD_DIR!, "prepare-commit-msg"), "utf8")).toContain(settingsFile);
    await f.run(["commit", "--amend", "--allow-empty", "--no-edit"], env);
    expect(await f.run(["log", "-1", "--format=%ae%n%ce"])).toBe([fixtureNoreply, fixtureNoreply].join("\n"));
    let body = await f.run(["log", "-1", "--format=%B"]);
    expect(body).toContain(`Body example:\n${DELEGATUS_COAUTHOR}\nKeep this literal line.`);
    expect(body).toContain("Co-Authored-By: Other <noreply@example.invalid>");
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toBe("Co-Authored-By: Other <noreply@example.invalid>");
    updateOperatorSettings({ commitAttribution: true }, "2026-11-26T16:11:00Z");
    await f.run(["commit", "--amend", "--allow-empty", "--no-edit"], env);
    body = await f.run(["log", "-1", "--format=%B"]);
    expect((await f.run(["log", "-1", "--format=%(trailers:only)"])).split("\n").filter(line => line === DELEGATUS_COAUTHOR)).toHaveLength(1);
    for (const key of ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) {
      const rejected = await realExec("git", ["commit", "--allow-empty", "--no-verify", "-m", "overridden"], f.repo, { ...env, [key]: email });
      expect(rejected.code).not.toBe(0);
      expect(rejected.stderr).toContain("configured identity");
    }
    updateOperatorSettings({ commitAttribution: false }, "2026-11-26T16:13:00Z");
    const compactManaged = DELEGATUS_COAUTHOR.replace(" <", "<");
    await f.run(["commit", "--allow-empty", "-m", "compact opt-out", "-m", compactManaged], env);
    expect(await f.run(["log", "-1", "--format=%B"])).toBe("compact opt-out");
    const engine = `Co-Authored-By: Engine <${["no-reply", "tools.example.invalid"].join("@")}>`;
    await f.run(["commit", "--allow-empty", "--cleanup=verbatim", "-m", "comment opt-out",
      "-m", `${engine}\n# retained comment\n\n${DELEGATUS_COAUTHOR}`], env);
    const firstPass = await f.run(["log", "-1", "--format=%B"]);
    expect(firstPass).toContain(engine);
    expect(firstPass).toContain("# retained comment");
    expect(firstPass).not.toContain(DELEGATUS_COAUTHOR);
    await f.run(["commit", "--amend", "--allow-empty", "--no-edit", "--cleanup=verbatim"], env);
    expect(await f.run(["log", "-1", "--format=%B"])).toBe(firstPass);
  } finally { f.close(); }
});

test("editor-path amend removes only the Delegatus trailer when attribution is disabled", async () => {
  const f = await fixture();
  try {
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    const claude = "Co-Authored-By: Claude <claude@example.invalid>";
    await f.run(["commit", "--allow-empty", "-m", `Editor path amend\n\nKeep this body.\n\n${claude}`], env);
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toContain(DELEGATUS_COAUTHOR);

    updateOperatorSettings({ commitAttribution: false }, "2026-11-26T16:12:00Z");
    await f.run(["commit", "--amend", "--allow-empty"], { ...env, GIT_EDITOR: "true" });

    const message = await f.run(["log", "-1", "--format=%B"]);
    expect(message).toContain("Keep this body.");
    expect(message).toContain(claude);
    expect(message).not.toContain(DELEGATUS_COAUTHOR);
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toBe(claude);
  } finally { f.close(); }
});

test.each(["commit", "merge", "cherry-pick", "am", "am --no-verify"])("unresolved account guards %s with an actionable refusal", async operation => {
  const f = await fixture();
  try {
    await f.run(["config", "--global", "user.email", email]);
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    const before = await f.run(["rev-parse", "HEAD"]);
    await f.run(["checkout", "-qb", "other"]);
    fs.writeFileSync(path.join(f.repo, "change.txt"), "change\n");
    await f.run(["add", "."]);
    // The old identity deliberately matches am's unresolved placeholder.
    await f.run(["commit", "-qm", "change"]);
    const patch = path.join(f.root, "patch");
    await f.run(["format-patch", "-1", "-o", f.root]);
    fs.renameSync(path.join(f.root, "0001-change.patch"), patch);
    await f.run(["checkout", "main"]);
    fs.unlinkSync(path.join(process.env.LLV_STATE_DIR!, "forge-commit-account.json"));
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    const args = operation === "commit" ? ["commit", "--allow-empty", "-m", "change"]
      : operation === "merge" ? ["merge", "--no-ff", "--no-edit", "other"]
      : operation === "cherry-pick" ? ["cherry-pick", "other"] : [...operation.split(" "), patch];
    const result = await realExec("git", args, f.repo, env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("gh auth login --hostname github.com");
    expect(result.stderr).not.toContain(email);
    expect(await f.run(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test("a conversation host in a folder with an unfinished .git starts with the identity a plain folder gets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unfinished-identity-"));
  try {
    const identity = async (name: string, build: (gitDir: string) => void) => {
      const cwd = path.join(root, name);
      fs.mkdirSync(cwd);
      build(path.join(cwd, ".git"));
      return agentPublicationIdentityEnv(await repositoryPublicationSource(cwd, { ...process.env, HOME: root }));
    };
    const plain = await identity("plain", () => {});
    expect(await identity("empty", gitDir => fs.mkdirSync(gitDir))).toEqual(plain);
    expect(await identity("aborted", gitDir => {
      fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
    })).toEqual(plain);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
