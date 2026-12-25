import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { fixtureForgeAccount, fixtureNoreply, seedForgeCommitAccount, seedForgeSignedOut } from "@/test-helpers/forgeCommitAccount";
import { finishMerge, finishPr, realExec, type ExecPort } from "@/lib/workflows/provision";
import type { Workflow } from "@/lib/workflows/types";
import { controllerCommitIdentityEnv } from "./controllerCommitIdentity";
import { COMMIT_ACCOUNT_REFUSAL } from "./forgeCommitAccount";
import { COMMIT_CONFIG_REFUSAL, DELEGATUS_COAUTHOR, REPOSITORY_IDENTITY, repositoryCommitIdentity, repositoryPublicationSource, verifyRepositoryPushIdentity } from "./repositoryCommitIdentity";
import { prepareStageGitGuard } from "./stageAttemptGuard";
import { agentCodexPublicationPolicy, agentPublicationIdentityEnv } from "./agentPublicationIdentity";
import { withAgentConfigSandbox } from "@/lib/runtime/agentConfigSandbox";
import { prepareAgentPublicationSpec, shellQuote, withSpawnCapability } from "@/lib/agent/cli";
import { prepareHeadlessPublication } from "@/lib/agent/headless";
import { applyClaudeSpawnPolicy } from "@/lib/agent/spawnPolicy";
import { commitMessageFindings } from "../../../scripts/privacy-publication-gate";

async function fixture(repositoryName = "renamed-project") {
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
  return { root, repo, source, run, close: () => {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  } };
}
const email = ["fixture", "example.invalid"].join("@");
const githubRemote = "https://github.com/example/project.git";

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

test.each(["configured", "privacy"] as const)("a merger commit honors the %s publication policy and bound commit identity", async policy => {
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

    expect(await verifyRepositoryPushIdentity(f.repo, "topic", fixtureNoreply, realExec)).toBeNull();
    const bad = await realExec("git", ["commit", "--allow-empty", "-m", "private identity"], f.repo, {
      ...f.source, GIT_AUTHOR_NAME: "Fixture Owner", GIT_AUTHOR_EMAIL: ["private", "example.invalid"].join("@"),
      GIT_COMMITTER_NAME: "Fixture Owner", GIT_COMMITTER_EMAIL: ["private", "example.invalid"].join("@"),
    });
    expect(bad.code, bad.stderr).toBe(0);
    expect(await verifyRepositoryPushIdentity(f.repo, "topic", fixtureNoreply, realExec)).toContain("installation owner's noreply mailbox");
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
    await f.run(["remote", "add", "origin", githubRemote]);
    const unresolved = await repositoryPublicationSource(lane, { ...f.source, ...guard });
    const failed = await realExec("git", ["commit", "--allow-empty", "-qm", "cannot commit"], lane, {
      ...unresolved, ...agentPublicationIdentityEnv(unresolved),
    });
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain("gh auth login --hostname github.com");
  } finally { f.close(); }
});

test.each(["renamed-project", "renamed-project "])("standalone launch retains checked-in machine policy in %s", async repositoryName => {
  const f = await fixture(repositoryName);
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
    await f.run(["remote", "add", "origin", githubRemote]);
    seedForgeSignedOut();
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

const person = { GIT_AUTHOR_NAME: "Repository Fixture", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "Repository Fixture", GIT_COMMITTER_EMAIL: email };
const configured = { policy: "repository", env: person, coauthor: DELEGATUS_COAUTHOR, configured: true };
const refusedAccount = { policy: "repository", env: controllerCommitIdentityEnv(), refusal: COMMIT_ACCOUNT_REFUSAL };
const elsewhere = "https://git.example.invalid/example/project.git";

async function accountless(login: "signed out" | "never read" = "signed out") {
  const f = await fixture();
  await f.run(["config", "user.name", "Repository Fixture"]);
  await f.run(["config", "user.email", email]);
  if (login === "signed out") seedForgeSignedOut();
  else fs.unlinkSync(path.join(process.env.LLV_STATE_DIR!, "forge-commit-account.json"));
  return f;
}

/** Answers `ssh -G` for one alias the way a person's SSH config would. */
function sshAlias(root: string, alias: string, host: string): string {
  const bin = path.join(root, "bin"); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\n[ "$1" = -G ] || exit 64\n[ "$2" = ${alias} ] && printf 'user git\\nhostname ${host}\\n' || printf 'hostname %s\\n' "$2"\n`, { mode: 0o700 });
  return bin + path.delimiter + process.env.PATH;
}

test.each([
  ["rule 2: no remote", null, undefined, "configured"],
  ["rule 2: a remote on another host", elsewhere, "origin", "configured"],
  ["rule 2: a remote on another host, destination unknown", elsewhere, undefined, "configured"],
  ["rule 2: a folder whose path names github.com", "/srv/github.com/example/project.git", "origin", "configured"],
  ["rule 2: a host that only starts like github.com", "https://github.com.example.invalid/example/project.git", "origin", "configured"],
  ["rule 3: a GitHub remote and nothing published", githubRemote, null, "configured"],
  ["rule 4: publishes to GitHub over HTTPS", githubRemote, "origin", "refused"],
  ["rule 4: the destination is the URL itself", elsewhere, githubRemote, "refused"],
  ["rule 4: a GitHub remote, destination unknown", githubRemote, undefined, "refused"],
  ["rule 4: the short SSH form", ["git", "github.com:example/project.git"].join("@"), "origin", "refused"],
  ["rule 4: SSH over the HTTPS port", "ssh://" + ["git", "ssh.github.com:443/example/project.git"].join("@"), "origin", "refused"],
  ["rule 4: letter case and a trailing dot", "HTTPS://GitHub.com./example/project.git", "origin", "refused"],
] as const)("without an account %s", async (_rule, remote, destination, expected) => {
  const f = await accountless();
  try {
    if (remote) await f.run(["remote", "add", "origin", remote]);
    for (const purpose of ["launch", "lane"] as const) {
      expect(await repositoryCommitIdentity(f.repo, realExec, f.source, purpose, destination))
        .toEqual((expected === "configured" ? configured : refusedAccount) as never);
    }
  } finally { f.close(); }
});

test.each(["push URL", "URL rewrite", "SSH alias"] as const)("rule 4: a GitHub destination behind a %s is still refused", async disguise => {
  const f = await accountless();
  try {
    await f.run(["remote", "add", "origin", elsewhere]);
    if (disguise === "push URL") await f.run(["remote", "set-url", "--push", "origin", githubRemote]);
    if (disguise === "URL rewrite") await f.run(["config", "--global", "url.https://github.com/.pushInsteadOf", "https://git.example.invalid/"]);
    if (disguise === "SSH alias") await f.run(["remote", "set-url", "origin", "work_forge:example/project.git"]);
    const source = { ...f.source, PATH: sshAlias(f.root, "work_forge", "github.com") };
    expect(await repositoryCommitIdentity(f.repo, realExec, source, "lane", "origin")).toEqual(refusedAccount as never);
    if (disguise === "URL rewrite") {
      expect(await repositoryCommitIdentity(f.repo, realExec, source, "lane", elsewhere)).toEqual(refusedAccount as never);
    }
    expect(await repositoryCommitIdentity(f.repo, realExec, source, "lane", null)).toEqual(configured as never);
  } finally { f.close(); }
});

test("rule 4: a login that could not be read never falls back to the mailbox in a GitHub repository", async () => {
  const f = await accountless("never read");
  try {
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null)).toEqual(configured as never);
    await f.run(["remote", "add", "origin", githubRemote]);
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null)).toEqual(refusedAccount as never);
    seedForgeSignedOut();
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null)).toEqual(configured as never);
  } finally { f.close(); }
});

test("rule 1: a resolved account decides the mailbox whatever the destination", async () => {
  const f = await fixture();
  try {
    await f.run(["config", "user.name", "Repository Fixture"]); await f.run(["config", "user.email", email]);
    const owner = { policy: "repository", env: { ...person, GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_EMAIL: fixtureNoreply }, coauthor: DELEGATUS_COAUTHOR };
    for (const destination of [undefined, null, "origin", elsewhere]) {
      expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", destination)).toEqual(owner as never);
    }
  } finally { f.close(); }
});

test.each(["global", "worktree"] as const)("rule 2: without an account both settings come from %s config", async scope => {
  const f = await fixture();
  try {
    seedForgeSignedOut();
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    let cwd = f.repo;
    if (scope === "worktree") {
      cwd = path.join(f.root, "lane");
      await f.run(["worktree", "add", "-qb", "lane", cwd]);
      await f.run(["config", "extensions.worktreeConfig", "true"]);
      await f.run(["config", "user.name", "Shared Fixture"]);
      await f.run(["config", "user.email", ["shared", "example.invalid"].join("@")]);
    }
    await f.run(["config", `--${scope}`, "user.name", "Repository Fixture"], f.source, cwd);
    await f.run(["config", `--${scope}`, "user.email", email], f.source, cwd);
    const inherited = { ...f.source, GIT_AUTHOR_EMAIL: ["other", "example.invalid"].join("@"),
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.email", GIT_CONFIG_VALUE_0: ["injected", "example.invalid"].join("@") };
    expect(await repositoryCommitIdentity(cwd, realExec, inherited)).toEqual(configured as never);
  } finally { f.close(); }
});

test.each(["user.name", "user.email", "both"] as const)("rule 5: missing %s names both settings and commits nothing", async missing => {
  const f = await accountless();
  try {
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    for (const key of missing === "both" ? ["user.name", "user.email"] : [missing]) await f.run(["config", "--unset", key]);
    const identity = await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null);
    expect(identity).toEqual({ policy: "repository", env: controllerCommitIdentityEnv(), refusal: COMMIT_CONFIG_REFUSAL });
    expect(COMMIT_CONFIG_REFUSAL).toContain("user.name");
    expect(COMMIT_CONFIG_REFUSAL).toContain("user.email");
    const before = await f.run(["rev-parse", "HEAD"]);
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    const refused = await realExec("git", ["commit", "--allow-empty", "--no-verify", "-m", "agent work"], f.repo, env);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain(COMMIT_CONFIG_REFUSAL);
    expect(refused.stderr).not.toContain(email);
    expect(await f.run(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test("rule 6: a repository with the machine policy keeps it for a stage without an account", async () => {
  const f = await accountless();
  try {
    fs.writeFileSync(path.join(f.repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    fs.mkdirSync(path.join(f.repo, "scripts"));
    fs.writeFileSync(path.join(f.repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
    const machine = { policy: "machine", env: controllerCommitIdentityEnv() };
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null)).toEqual(machine as never);
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source)).toEqual(machine as never);
    await f.run(["remote", "add", "origin", githubRemote]);
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", null)).toEqual(machine as never);
    expect(await repositoryCommitIdentity(f.repo, realExec, f.source, "lane", "origin")).toEqual(refusedAccount as never);
  } finally { f.close(); }
});

test("an accountless author is committed under Git's own spelling of the name", async () => {
  const f = await accountless();
  try {
    await f.run(["config", "user.name", "\"Repository Fixture, Inc\","]);
    const env = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    await f.run(["commit", "--allow-empty", "-qm", "agent work"], env);
    expect(await f.run(["log", "-1", "--format=%an%n%ae"])).toBe(`Repository Fixture, Inc\n${email}`);
  } finally { f.close(); }
});

test("rules 2 to 4: a local stage's agent commits and merges through the guard, and its commits cannot be pushed to GitHub", async () => {
  const f = await accountless();
  try {
    await f.run(["commit", "--allow-empty", "-qm", "base"]);
    await f.run(["branch", "other"]);
    await f.run(["remote", "add", "origin", githubRemote]);
    const local = await prepareStageGitGuard("local-launch", f.repo, realExec, "2026-11-26T16:10:00Z", () => {}, null, null);
    const env: NodeJS.ProcessEnv = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, { ...f.source, ...local })) };
    await f.run(["commit", "--allow-empty", "-qm", "agent work"], env);
    const own = await f.run(["rev-parse", "HEAD"]);
    await f.run(["commit", "--amend", "--allow-empty", "-qm", "agent work, reworded"], env);
    await f.run(["checkout", "-q", "other"], env);
    await f.run(["commit", "--allow-empty", "-qm", "side work"], env);
    await f.run(["merge", "--no-ff", "-qm", "join", "main"], env);
    expect(own).not.toBe(await f.run(["rev-parse", "main"]));
    expect(await f.run(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(["Repository Fixture", email, "Repository Fixture", email].join("\n"));
    expect(await f.run(["log", "-1", "--format=%(trailers:only)"])).toBe(DELEGATUS_COAUTHOR);
    const other = await realExec("git", ["commit", "--allow-empty", "--no-verify", "-m", "overridden"], f.repo,
      { ...env, GIT_AUTHOR_EMAIL: ["other", "example.invalid"].join("@") });
    expect(other.code).not.toBe(0);

    // The same lane once it publishes: its next launch refuses the commit itself.
    const publishing = await prepareStageGitGuard("local-launch", f.repo, realExec, "2026-11-26T16:10:00Z", () => {}, null, githubRemote).catch(() => null);
    expect(publishing).toBeNull(); // the head moved, so the attempt cannot be prepared twice
    const next = await prepareStageGitGuard("publishing-launch", f.repo, realExec, "2026-11-26T16:11:00Z", () => {}, null, githubRemote);
    const bound = await repositoryPublicationSource(f.repo, { ...f.source, ...next });
    expect(JSON.parse(bound[REPOSITORY_IDENTITY]!)).toEqual(refusedAccount);
  } finally { f.close(); }
});

test("rule 4: the guard refuses a push to GitHub under every address and admits another host", async () => {
  const f = await accountless();
  try {
    const remote = path.join(f.root, "remote.git");
    await f.run(["init", "-q", "--bare", remote], f.source, f.root);
    const env: NodeJS.ProcessEnv = { ...f.source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, f.source)) };
    await f.run(["commit", "--allow-empty", "-qm", "agent work"], env);
    // Stands in for the network: whatever the address, the peer is a local repository.
    const transport = path.join(f.root, "transport");
    fs.writeFileSync(transport, `#!/bin/sh\nexec git receive-pack '${remote}'\n`, { mode: 0o700 });
    const push = { ...env, GIT_SSH_COMMAND: transport, GIT_SSH_VARIANT: "simple", PATH: sshAlias(f.root, "work-forge", "GitHub.com.") };
    for (const address of [["git", "github.com:example/project.git"].join("@"), "ssh://" + ["git", "ssh.github.com/example/project.git"].join("@"),
      ["git", "GitHub.com:example/project.git"].join("@"), "work-forge:example/project.git"]) {
      const refused = await realExec("git", ["push", address, "HEAD:refs/heads/topic"], f.repo, push);
      expect(refused.code, address).not.toBe(0);
      expect(refused.stderr).toContain("push to GitHub refused");
      expect(refused.stderr).not.toContain(email);
      expect(await f.run(["for-each-ref"], f.source, remote)).toBe("");
    }
    await f.run(["push", "-q", ["git", "git.example.invalid:example/project.git"].join("@"), "HEAD:refs/heads/topic"], push);
    await f.run(["push", "-q", remote, "HEAD:refs/heads/second"], push);
    expect((await f.run(["for-each-ref", "--format=%(refname:short)"], f.source, remote)).split("\n")).toEqual(["second", "topic"]);
    // HTTPS has no local peer here, so the hook is asked with Git's own arguments.
    const hook = path.join(env.LLV_AGENT_GIT_GUARD_DIR!, "pre-push");
    for (const [address, code] of [[githubRemote, 1], ["https://" + ["user", "github.com/example/project.git"].join("@"), 1], [elsewhere, 0]] as const) {
      expect((await realExec("sh", [hook, "origin", address], f.repo, push)).code, address).toBe(code);
    }
  } finally { f.close(); }
});

/** A signed-out lane beside a GitHub remote whose main is published. The peer
 * behind the GitHub address is a local repository; gh answers for the fixture. */
async function publishedMain() {
  const f = await accountless();
  const remote = path.join(f.root, "remote.git");
  await f.run(["init", "-q", "--bare", "--initial-branch=main", remote], f.source, f.root);
  const transport = path.join(f.root, "transport");
  fs.writeFileSync(transport, `#!/bin/sh
case "$2" in
  git-upload-pack*) exec git upload-pack '${remote}' ;;
  git-receive-pack*) exec git receive-pack '${remote}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const bin = path.join(f.root, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho '${fixtureNoreply.split("@")[0]}'\n`, { mode: 0o700 });
  const network = { GIT_SSH_COMMAND: transport, GIT_SSH_VARIANT: "simple", PATH: bin + path.delimiter + process.env.PATH };
  // Published history keeps whatever mailbox it already has.
  await f.run(["commit", "--allow-empty", "-qm", "base"], { ...f.source, ...person });
  await f.run(["remote", "add", "origin", ["git", "github.com:example/project.git"].join("@")]);
  await f.run(["push", "-q", "origin", "main"], { ...f.source, ...network });
  await f.run(["checkout", "-qb", "lane"]);
  const stage = async (launch: string, destination: string | null) => {
    const source = { ...f.source, ...network, ...await prepareStageGitGuard(launch, f.repo, realExec, "2026-11-26T16:10:00Z", () => {}, null, destination) };
    return { ...source, ...agentPublicationIdentityEnv(await repositoryPublicationSource(f.repo, source)), PATH: network.PATH };
  };
  const refs = () => f.run(["for-each-ref", "--format=%(refname) %(objectname)"], f.source, remote);
  const exec: ExecPort = (command, args, cwd, env, options) => command === "gh"
    ? { code: 0, stdout: "https://github.com/example/project/pull/1", stderr: "" }
    : realExec(command, args, cwd, { ...f.source, ...network, ...env }, options);
  const workflow = (branch: string) => ({ id: branch, name: "fixture", task: "Fixture", repoDir: f.repo, worktreeDir: f.repo,
    baseBranch: "main", branch, template: {} }) as Workflow;
  return { f, network, stage, refs, exec, workflow, remote };
}

test.each([["new", "no commit"], ["new", "a commit"], ["existing", "no commit"], ["existing", "a commit"]] as const)(
  "rule 4: a later stage cannot push an earlier local stage's mailbox to a %s GitHub branch after %s of its own", async (branch, own) => {
    const { f, network, stage, refs } = await publishedMain();
    try {
      if (branch === "existing") await f.run(["push", "-q", "origin", "main:refs/heads/lane"], { ...f.source, ...network });
      await f.run(["commit", "--allow-empty", "-qm", "local stage"], await stage("local-stage", null));
      expect(await f.run(["log", "-1", "--format=%ae"])).toBe(email);
      seedForgeCommitAccount();
      const later = await stage("later-stage", "origin");
      if (own === "a commit") await f.run(["commit", "--allow-empty", "-qm", "later stage"], later);
      const before = await refs();
      const pushed = await realExec("git", ["push", "origin", "HEAD:refs/heads/lane"], f.repo, later);
      expect(pushed.code).not.toBe(0);
      expect(pushed.stderr).toContain("unpublished commit identity must be a noreply address");
      expect(pushed.stdout + pushed.stderr).not.toContain(email);
      expect(await refs()).toBe(before);
    } finally { f.close(); }
  });

test.each(["author", "committer", "display name"] as const)("rule 4: one earlier commit with a personal %s keeps the whole lane off GitHub", async field => {
  const { f, stage, refs } = await publishedMain();
  try {
    const safe = { ...f.source, ...person, GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_EMAIL: fixtureNoreply };
    await f.run(["commit", "--allow-empty", "-qm", "unsafe"], { ...safe,
      ...(field === "author" ? { GIT_AUTHOR_EMAIL: email } : field === "committer" ? { GIT_COMMITTER_EMAIL: email } : { GIT_AUTHOR_NAME: email }) });
    await f.run(["commit", "--allow-empty", "-qm", "safe"], safe);
    seedForgeCommitAccount();
    const before = await refs();
    const pushed = await realExec("git", ["push", "origin", "HEAD:refs/heads/lane"], f.repo, await stage("later-stage", "origin"));
    expect(pushed.code).not.toBe(0);
    expect(pushed.stdout + pushed.stderr).not.toContain(email);
    expect(await refs()).toBe(before);
  } finally { f.close(); }
});

test("rule 1: a lane whose earlier commits all carry noreply addresses still pushes", async () => {
  const { f, stage, refs } = await publishedMain();
  try {
    seedForgeCommitAccount();
    await f.run(["commit", "--allow-empty", "-qm", "first stage"], await stage("first-stage", "origin"));
    // The controller's own machine identity is what it writes in an opted-in repository.
    await f.run(["commit", "--allow-empty", "-qm", "controller"], f.source);
    const second = await stage("second-stage", "origin");
    await f.run(["push", "origin", "HEAD:refs/heads/lane"], second);
    await f.run(["commit", "--allow-empty", "-qm", "second stage"], second);
    await f.run(["push", "origin", "HEAD:refs/heads/lane"], second);
    expect(await refs()).toContain("refs/heads/lane " + await f.run(["rev-parse", "HEAD"]));
  } finally { f.close(); }
});

for (const pathToPush of ["stage", "workflow"]) {
  test.each(["missing tracking ref", "mirror only", "hidden heads", ...(pathToPush === "workflow" ? ["two push URLs"] : [])])(
    `${pathToPush} checks published ancestry at the push destination (%s)`, async scenario => {
      const { f, stage, refs, exec, workflow, remote } = await publishedMain();
      try {
        expect(await refs()).toBe("refs/heads/main " + await f.run(["rev-parse", "main"]));
        const mirror = path.join(f.root, "mirror.git");
        const mirrored = scenario === "mirror only" || scenario === "two push URLs";
        if (mirrored) {
          await f.run(["init", "-q", "--bare", mirror]);
          const target = await f.run(["remote", "get-url", "origin"]);
          await f.run(["remote", "set-url", "origin", mirror]);
          await f.run(["commit", "--allow-empty", "-qm", "local work"], await stage("local-stage", null));
          expect(await f.run(["log", "-1", "--format=%ae"])).toBe(email);
          await f.run(["push", "-q", "origin", "lane"]);
          expect(await f.run(["rev-parse", "origin/lane"])).toBe(await f.run(["rev-parse", "HEAD"]));
          // A workflow must check every destination before its first push.
          if (scenario === "two push URLs") await f.run(["remote", "set-url", "--push", "origin", mirror]);
          await f.run(["remote", "set-url", "--add", "--push", "origin", target]);
        } else if (scenario === "hidden heads") {
          await f.run(["config", "uploadpack.hideRefs", "refs/heads"], f.source, remote);
        } else {
          await f.run(["branch", "-rd", "origin/main"]);
        }
        seedForgeCommitAccount();
        const later = await stage("later-stage", "origin");
        await f.run(["commit", "--allow-empty", "-qm", "owner work"], later);
        expect(await f.run(["log", "-1", "--format=%ae"])).toBe(fixtureNoreply);
        const before = await refs();
        const push = async () => {
          if (pathToPush === "workflow") return finishPr(workflow("lane"), "body", exec);
          const result = await realExec("git", ["push", "origin", "lane"], f.repo, later);
          return { ok: result.code === 0, error: result.stderr };
        };
        const result = await push();
        if (scenario === "missing tracking ref") {
          expect(result.ok, JSON.stringify(result)).toBe(true);
          expect(await refs()).toContain("refs/heads/lane " + await f.run(["rev-parse", "HEAD"]));
        } else {
          expect(result).toMatchObject({ ok: false, error: expect.stringContaining("noreply") });
          expect(JSON.stringify(result)).not.toContain(email);
          expect(await refs()).toBe(before);
          if (mirrored) {
            const privateTip = await f.run(["rev-parse", "HEAD^"]);
            expect(await f.run(["rev-parse", "lane"], f.source, mirror)).toBe(privateTip);
            expect((await realExec("git", ["cat-file", "-e", privateTip], remote, f.source)).code).not.toBe(0);
          }
        }
      } finally { f.close(); }
    });
}

test.each(["personal", "safe"] as const)("rule 4: a workflow pull request counts unpushed merges on local main (%s)", async merge => {
  const { f, refs, exec, workflow } = await publishedMain();
  try {
    const owner = { ...f.source, ...person, GIT_AUTHOR_EMAIL: fixtureNoreply, GIT_COMMITTER_EMAIL: fixtureNoreply };
    await f.run(["checkout", "-qb", "wf/one", "main"]);
    await f.run(["commit", "--allow-empty", "-qm", "feature one"], owner);
    await f.run(["checkout", "-q", "main"]);
    if (merge === "safe") seedForgeCommitAccount();
    expect(await finishMerge(workflow("wf/one"), exec)).toEqual({ ok: true, prUrl: null });
    expect(await f.run(["log", "-1", "--format=%ae"])).toBe(merge === "safe" ? fixtureNoreply : email);
    seedForgeCommitAccount();
    await f.run(["checkout", "-qb", "wf/two", "main"]);
    await f.run(["commit", "--allow-empty", "-qm", "feature two"], owner);
    const before = await refs();
    const result = await finishPr(workflow("wf/two"), "body", exec);
    if (merge === "safe") {
      expect(result).toEqual({ ok: true, prUrl: "https://github.com/example/project/pull/1" });
      expect(await refs()).toContain("refs/heads/wf/two " + await f.run(["rev-parse", "HEAD"]));
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("noreply mailbox") });
      expect(JSON.stringify(result)).not.toContain(email);
      expect(await refs()).toBe(before);
    }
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
