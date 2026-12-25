import { updateOperatorSettings } from "@/lib/operator/settings";
import { fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentCodexPublicationPolicy, agentPublicationIdentityEnv } from "./agentPublicationIdentity";
import { controllerCommitIdentityEnv } from "./controllerCommitIdentity";
import { withAgentConfigSandbox } from "@/lib/runtime/agentConfigSandbox";
import { applyClaudeSpawnPolicy } from "@/lib/agent/spawnPolicy";
import { DELEGATUS_COAUTHOR, repositoryPublicationSource } from "./repositoryCommitIdentity";
import { commitMessageFindings } from "../../../scripts/privacy-publication-gate";

test("hooks stay in the shared home across a container-to-host launch and sandbox reapplication", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-shared-home-"));
  try {
    const sharedHome = path.join(root, "shared-home");
    const containerTemp = path.join(root, "container-only-temp");
    fs.mkdirSync(sharedHome);
    fs.mkdirSync(containerTemp);
    const source: NodeJS.ProcessEnv = { HOME: sharedHome, TMPDIR: containerTemp, NODE_ENV: "test" };
    const env = withAgentConfigSandbox({ ...source }, source);
    /* The guard is the last entry; the App's push credential entries precede it. */
    const last = Number(env.GIT_CONFIG_COUNT) - 1;
    expect(env[`GIT_CONFIG_KEY_${last}`]).toBe("core.hooksPath");
    const hooks = env[`GIT_CONFIG_VALUE_${last}`]!;
    expect(hooks.startsWith(sharedHome + path.sep)).toBe(true);
    expect(fs.statSync(path.join(hooks, "reference-transaction")).isFile()).toBe(true);
    const reapplied = agentPublicationIdentityEnv(env);
    expect(reapplied.GIT_CONFIG_COUNT).toBe(env.GIT_CONFIG_COUNT);
    expect(reapplied[`GIT_CONFIG_VALUE_${last}`]).toBe(hooks);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("stage attempt bindings reuse warmed hook files across native launch configuration", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-stage-binding-"));
  try {
    const source = (launchId: string): NodeJS.ProcessEnv => ({ HOME: root, TMPDIR: path.join(root, "tmp"), NODE_ENV: "test",
      LLV_STAGE_GIT_RECEIPT: path.join(root, "receipts", launchId), LLV_STAGE_GIT_WORKTREE: path.join(root, "lane") });
    fs.mkdirSync(path.join(root, "tmp"));
    const first = source("first-launch");
    const firstEnv = withAgentConfigSandbox({ NODE_ENV: "test" }, first);
    const hookDir = firstEnv.LLV_AGENT_GIT_GUARD_DIR;
    const write = spyOn(fs, "writeFileSync");
    const rename = spyOn(fs, "renameSync");
    try {
      for (const launchId of ["second", "third", "fourth", "fifth", "sixth"]) {
        const next = withAgentConfigSandbox({ NODE_ENV: "test" }, source(`${launchId}-launch`));
        expect(next.LLV_AGENT_GIT_GUARD_DIR).toBe(hookDir);
        expect(next.LLV_STAGE_GIT_RECEIPT).toBe(path.join(root, "receipts", `${launchId}-launch`));
      }
      expect(write).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    } finally { write.mockRestore(); rename.mockRestore(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function fixture(engine?: "claude" | "codex", worktree = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-guard-test-"));
  let cwd = root;
  const source: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "absent") };
  const machine = { ...source, ...controllerCommitIdentityEnv() };
  const env = { ...source, ...agentPublicationIdentityEnv(source) };
  if (engine) {
    Object.assign(env, withAgentConfigSandbox({ ...source }, source));
    if (engine === "claude") {
      const home = path.join(root, "claude");
      fs.mkdirSync(home);
      const policy = applyClaudeSpawnPolicy(home, { publicationEnv: source });
      Object.assign(env, JSON.parse(fs.readFileSync(policy.settingsPath, "utf8")).env);
    } else Object.assign(env, agentCodexPublicationPolicy({ include_only: ["PATH", "HOME"] }, source).set);
  }
  const run = (args: string[], child = env) => Bun.spawnSync(["git", ...args], { cwd, env: child, stdout: "pipe", stderr: "pipe" });
  const ok = (args: string[], child = env) => {
    const result = run(args, child);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  ok(["init", "-q", "-b", "main"]);
  ok(["commit", "--allow-empty", "-m", "base"]);
  if (worktree) {
    const linked = path.join(root, "linked");
    ok(["worktree", "add", "-q", "-b", "agent", linked]);
    cwd = linked;
  }
  return { root: cwd, source, machine, env, run, ok, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function mailbox(root: string, name: string, email: string, footer?: string): string {
  const repo = fs.mkdtempSync(path.join(root, "mailbox-source-"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "missing-mailbox-config"),
    GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email,
    GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
  const run = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  run(["init", "-q", "-b", "mailbox"]);
  fs.writeFileSync(path.join(repo, "change.txt"), "mailbox change\n");
  run(["add", "change.txt"]);
  run(["commit", "-q", "-m", "mailbox change", ...(footer ? ["-m", footer] : [])]);
  return run(["format-patch", "--stdout", "-1"]);
}

test("git am adds one repository coauthor and --no-verify refuses to publish without it", async () => {
  const f = fixture();
  const userName = "Repository Fixture", userEmail = fixtureNoreply;
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "state");
  seedForgeCommitAccount();
  updateOperatorSettings({ protectCommitEmail: true }, "2026-11-26T16:10:00Z");
  try {
    f.ok(["config", "user.name", userName]);
    const source = await repositoryPublicationSource(f.root, f.source);
    Object.assign(f.env, agentPublicationIdentityEnv(source));
    const patch = mailbox(f.root, userName, userEmail);
    const patchFile = path.join(f.root, "change.patch"); fs.writeFileSync(patchFile, patch);
    f.ok(["am", patchFile]);
    expect(f.ok(["log", "-1", "--format=%an%n%ae"])).toBe(`${userName}\n${userEmail}`);
    expect(f.ok(["log", "-1", "--format=%B"]).split("\n").filter(line => line === DELEGATUS_COAUTHOR)).toHaveLength(1);

    f.ok(["reset", "--hard", "HEAD^"]);
    const before = f.ok(["rev-parse", "HEAD"]);
    const bypass = f.run(["am", "--no-verify", patchFile]);
    expect(bypass.exitCode).not.toBe(0);
    expect(bypass.stderr.toString()).toContain("run git am without --no-verify");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
    f.run(["am", "--abort"]);

    const address = ["noreply", "tools.example.invalid"].join("@");
    const expected = `Co-Authored-By: Build Agent <${address}>`;
    const doubled = expected.replace("<", "<<").replace(">", ">>");
    fs.writeFileSync(patchFile, mailbox(f.root, userName, userEmail, `${doubled}\n${DELEGATUS_COAUTHOR}`));
    const malformed = f.run(["am", "--no-verify", patchFile]);
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr.toString()).toContain("run git am without --no-verify");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
    f.ok(["am", "--abort"]);
    f.ok(["am", patchFile]);
    expect(f.ok(["log", "-1", "--format=%(trailers:only)"])).toBe(`${expected}\n${DELEGATUS_COAUTHOR}`);
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    f.close();
  }
});

test("machine-policy git am keeps its existing identity and trailer behavior under --no-verify", () => {
  const f = fixture();
  const machine = controllerCommitIdentityEnv();
  try {
    const patchFile = path.join(f.root, "machine.patch");
    fs.writeFileSync(patchFile, mailbox(f.root, machine.GIT_AUTHOR_NAME!, machine.GIT_AUTHOR_EMAIL!));
    const bypass = f.run(["am", "--no-verify", patchFile]);
    expect(bypass.exitCode, bypass.stderr.toString()).toBe(0);
    expect(f.ok(["log", "-1", "--format=%an%n%ae"])).toBe(`${machine.GIT_AUTHOR_NAME}\n${machine.GIT_AUTHOR_EMAIL}`);
    expect(f.ok(["log", "-1", "--format=%B"])).not.toContain(DELEGATUS_COAUTHOR);
  } finally { f.close(); }
});

test("machine-policy commits normalize attribution before a no-verify commit and after a repository hook", () => {
  const f = fixture();
  try {
    const address = ["no-reply", "tools.example.invalid"].join("@");
    const engine = `Co-Authored-By: Engine <${address}>`;
    const signoff = `Signed-Off-By: Engine <${address}>`;
    const plain = `Co-Authored-By: Engine ${address}`;
    const doubled = `Signed-Off-By: Engine <<${address}>>`;
    const other = `Reviewed-by: Reviewer <${["reviewer", "tools.example.invalid"].join("@")}>`;
    f.ok(["commit", "--no-verify", "--allow-empty", "-m", "agent work", "-m", plain, "-m", `${other}\n${engine}`]);
    expect(f.ok(["log", "-1", "--format=%B"])).toBe(`agent work\n\n${engine}\n${other}`);
    fs.writeFileSync(path.join(f.root, ".git/hooks/commit-msg"),
      `#!/bin/sh\nprintf '\\n%s\\n%s\\n' '${doubled}' '${doubled}' >> "$1"\n`, { mode: 0o700 });
    f.ok(["commit", "--amend", "--allow-empty", "--no-edit"]);
    expect(f.ok(["log", "-1", "--format=%B"])).toBe(`agent work\n\n${engine}\n${other}\n${signoff}`);
  } finally { f.close(); }
});

test("trailer blocks span metadata paragraphs and validate editor output at the ref boundary", () => {
  const f = fixture();
  try {
    const address = ["no-reply", "tools.example.invalid"].join("@");
    const canonical = `Co-Authored-By: Engine <${address}>`;
    const doubledContinuation = `Co-Authored-By: Engine\n  <<${address}>>`;
    const base = f.ok(["rev-parse", "HEAD"]);
    f.ok(["commit", "--no-verify", "--allow-empty", "-m", "agent work", "-m", doubledContinuation,
      "-m", "Refs: test-123\n  continued", "-m", canonical]);
    expect(f.ok(["log", "-1", "--format=%B"])).toBe(`agent work\n\n${canonical}\nRefs: test-123 continued`);
    expect([...commitMessageFindings(f.root, base)]).toEqual([]);
    const before = f.ok(["rev-parse", "HEAD"]);

    const editor = path.join(f.root, "fixture-editor");
    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' 'edited subject' '' '${canonical.replaceAll("'", "'\\''").replace("<", "<<").replace(">", ">>")}' > "$1"\n`, { mode: 0o700 });
    const refused = f.run(["commit", "--no-verify", "--allow-empty", "-e", "-m", "placeholder"], { ...f.env, GIT_EDITOR: editor });
    expect(refused.exitCode).not.toBe(0);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);

    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' 'edited subject' '' '${canonical}' '# editor note' '${DELEGATUS_COAUTHOR}' > "$1"\n`, { mode: 0o700 });
    f.ok(["commit", "--no-verify", "--allow-empty", "-e", "-m", "placeholder"], { ...f.env, GIT_EDITOR: editor });
    const committed = f.ok(["log", "-1", "--format=%B"]);
    expect(committed).toBe(`edited subject\n\n${canonical}\n${DELEGATUS_COAUTHOR}`);
    expect(f.ok(["log", "-1", "--format=%(trailers:only)"])).toBe(`${canonical}\n${DELEGATUS_COAUTHOR}`);
    f.ok(["commit", "--amend", "--allow-empty", "--no-edit"], { ...f.env, GIT_EDITOR: editor });
    expect(f.ok(["log", "-1", "--format=%B"])).toBe(committed);
  } finally { f.close(); }
});

test("body examples stay attributable while split footer credits normalize", () => {
  const f = fixture();
  try {
    const base = f.ok(["rev-parse", "HEAD"]);
    const address = ["noreply", "vendor.example.com"].join("@");
    const engine = `Co-authored-by: Sample Agent <${address}>`;
    const bodyExample = `Example: literal attribution syntax\n${engine}`;
    f.ok(["commit", "--allow-empty", "-m", "document attribution", "-m", bodyExample,
      "-m", "Refs: test-123", "-m", DELEGATUS_COAUTHOR]);
    const message = f.ok(["log", "-1", "--format=%B"]);
    expect(message).toContain(bodyExample);
    expect(message.endsWith(`Refs: test-123\n${DELEGATUS_COAUTHOR}`)).toBe(true);
    expect(commitMessageFindings(f.root, base).has("email_address")).toBe(true);
  } finally { f.close(); }
});

const codexCredit = `Co-Authored-By: Codex <${["noreply", "openai.com"].join("@")}>`;

test.each([
  ["Change-Id", ["Change-Id: fixture-change", codexCredit], ["Change-Id: fixture-change", codexCredit, DELEGATUS_COAUTHOR]],
  ["Bug", ["Bug: fixture-42", codexCredit, DELEGATUS_COAUTHOR], ["Bug: fixture-42", codexCredit, DELEGATUS_COAUTHOR]],
  ["See-also", ["See-also: related change"], ["See-also: related change", DELEGATUS_COAUTHOR]],
] as const)("a %s footer keeps one managed credit through commit and amend", async (_key, input, expected) => {
  const f = fixture();
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "state");
  try {
    seedForgeCommitAccount();
    updateOperatorSettings({ protectCommitEmail: true }, "2026-11-26T16:10:00Z");
    f.ok(["config", "user.name", "Repository Fixture"]);
    const source = await repositoryPublicationSource(f.root, f.source);
    Object.assign(f.env, agentPublicationIdentityEnv(source), {
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
    });
    const base = f.ok(["rev-parse", "HEAD"]);
    const subject = "record agent work";
    f.ok(["commit", "--allow-empty", "-m", subject, "-m", input.join("\n")]);
    const commit = f.ok(["rev-parse", "HEAD"]);
    const message = f.ok(["show", "-s", "--format=%B"]);
    const trailers = f.ok(["show", "-s", "--format=%(trailers:only)"]);
    const findings = [...commitMessageFindings(f.root, base)];

    f.ok(["commit", "--amend", "--allow-empty", "--no-edit"]);
    expect({ message, trailers, findings, unchanged: f.ok(["rev-parse", "HEAD"]) === commit }).toEqual({
      message: `${subject}\n\n${expected.join("\n")}`,
      trailers: expected.join("\n"),
      findings: [],
      unchanged: true,
    });
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    f.close();
  }
});

test("ref guard permits historical branch creation and fast-forward but checks an edited commit", () => {
  const f = fixture();
  try {
    f.ok(["checkout", "-q", "-b", "historical"], f.machine);
    f.ok(["commit", "--allow-empty", "-m", "historical without managed attribution"], f.machine);
    const historical = f.ok(["rev-parse", "HEAD"]);
    f.ok(["checkout", "-q", "main"], f.env);
    expect(f.run(["branch", "historical-tip", historical]).exitCode).toBe(0);
    f.ok(["merge", "--ff-only", "historical"], f.env);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(historical);

    f.ok(["commit", "--allow-empty", "-m", "guarded commit for editor test"], f.env);
    const before = f.ok(["rev-parse", "HEAD"]);
    const editor = path.join(f.root, "bad-editor");
    const address = ["no-reply", "tools.example.invalid"].join("@");
    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' 'edited' '' 'Co-Authored-By: Engine <<${address}>>' > "$1"\n`, { mode: 0o700 });
    const rejected = f.run(["commit", "--no-verify", "--allow-empty", "--amend", "-e", "-m", "placeholder"], { ...f.env, GIT_EDITOR: editor });
    expect(rejected.exitCode).not.toBe(0);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test.each(["default", "relative", "absolute", "environment"])("forwards %s repository hooks, including transaction input and rejection", (kind) => {
  const f = fixture();
  try {
    const hooks = kind === "default" ? ".git/hooks" : "custom-hooks";
    fs.mkdirSync(path.join(f.root, hooks), { recursive: true });
    if (kind === "environment") Object.assign(f.env, agentPublicationIdentityEnv({ ...f.source,
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks }));
    else if (kind !== "default") f.ok(["config", "core.hooksPath", kind === "absolute" ? path.join(f.root, hooks) : hooks]);
    const originalConfig = f.ok(["config", "--local", "--list"], f.source);
    const write = (name: string, body: string) => fs.writeFileSync(path.join(f.root, hooks, name), "#!/bin/sh\n" + body, { mode: 0o700 });
    write("reference-transaction", 'printf "%s\\n" "$1" >> hook-events\ncat >> hook-events\n');
    write("commit-msg", 'printf "%s\\n" "Co-Authored-By: Tool <' + ["noreply", "example.invalid"].join("@") + '>" >> "$1"\n');
    f.ok(["commit", "--allow-empty", "-m", "new work"]);
    expect(fs.readFileSync(path.join(f.root, "hook-events"), "utf8")).toContain("prepared\n");
    expect(fs.readFileSync(path.join(f.root, "hook-events"), "utf8")).toContain("refs/heads/main");
    expect(f.ok(["log", "-1", "--format=%B"])).toContain("Co-Authored-By: Tool");
    const before = f.ok(["rev-parse", "HEAD"]);
    write("pre-commit", 'echo "repository hook refusal" >&2\nexit 7\n');
    const rejected = f.run(["commit", "--allow-empty", "-m", "refused"]);
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr.toString()).toContain("repository hook refusal");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
    expect(f.ok(["config", "--local", "--list"], f.source)).toBe(originalConfig);
    const reapplied = agentPublicationIdentityEnv(f.env);
    expect(reapplied.GIT_CONFIG_COUNT).toBe(f.env.GIT_CONFIG_COUNT);
    expect(reapplied.LLV_AGENT_GIT_GUARD_DIR).toBe(f.env.LLV_AGENT_GIT_GUARD_DIR);
  } finally { f.close(); }
});

test("machine merges and rebases succeed while foreign history rewrites are refused", () => {
  const f = fixture();
  try {
    f.ok(["checkout", "-q", "-b", "topic"]);
    f.ok(["commit", "--allow-empty", "-m", "topic"]);
    f.ok(["checkout", "-q", "main"]);
    f.ok(["commit", "--allow-empty", "-m", "main"]);
    f.ok(["merge", "--no-ff", "topic", "-m", "merge"]);
    expect(f.ok(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(Object.values(controllerCommitIdentityEnv()).join("\n"));
    f.ok(["checkout", "-q", "topic"]);
    f.ok(["rebase", "main"]);
    f.ok(["commit", "--allow-empty", "-m", "foreign"], { ...f.machine,
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const foreign = f.ok(["rev-parse", "HEAD"]);
    const refused = f.run(["rebase", "--force-rebase", "main"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("add a new commit on top");
    expect(f.ok(["rev-parse", "refs/heads/topic"])).toBe(foreign);
  } finally { f.close(); }
});

test("detached inherited authors are protected, including author replacement", () => {
  const f = fixture();
  try {
    f.ok(["commit", "--allow-empty", "-m", "foreign"], { ...f.machine,
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    f.ok(["checkout", "--detach", "-q"]);
    const before = f.ok(["rev-parse", "HEAD"]);
    const result = f.run(["commit", "--amend", "--allow-empty", "--reset-author", "--no-verify", "-m", "replacement"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("add a new commit on top");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test("signed machine commits remain amendable when Git displays signatures", () => {
  const f = fixture();
  try {
    const key = path.join(f.root, "signing-key");
    const generated = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], { stdout: "pipe", stderr: "pipe" });
    expect(generated.exitCode).toBe(0);
    const allowed = path.join(f.root, "allowed-signers");
    fs.writeFileSync(allowed, "fixture " + fs.readFileSync(key + ".pub", "utf8"));
    for (const [name, value] of [["gpg.format", "ssh"], ["user.signingkey", key],
      ["gpg.ssh.allowedSignersFile", allowed], ["commit.gpgsign", "true"], ["log.showSignature", "true"], ["color.ui", "always"]]) f.ok(["config", name!, value!]);
    f.ok(["commit", "--allow-empty", "-m", "signed machine work"]);
    f.ok(["commit", "--amend", "--allow-empty", "-m", "revised signed machine work"]);
    expect(f.ok(["log", "-1", "--no-show-signature", "--no-color", "--format=%an%n%ae%n%cn%n%ce"])).toBe(Object.values(controllerCommitIdentityEnv()).join("\n"));
  } finally { f.close(); }
});

test.each(["cherry-pick", "reuse", "am", "am-no-verify", "am-n"])("refuses %s that would create a commit with an inherited author", (operation) => {
  const f = fixture();
  try {
    f.ok(["checkout", "-q", "-b", "foreign"]);
    fs.writeFileSync(path.join(f.root, "work.txt"), "foreign work\n");
    f.ok(["add", "work.txt"]);
    f.ok(["commit", "-m", "foreign work"], { ...f.machine,
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const patch = path.join(f.root, "foreign.patch");
    fs.writeFileSync(patch, f.ok(["format-patch", "-1", "--stdout"]) + "\n");
    f.ok(["checkout", "-q", "main"]);
    const before = f.ok(["rev-parse", "HEAD"]);
    const result = f.run(operation === "cherry-pick" ? ["cherry-pick", "foreign"]
      : operation.startsWith("am") ? ["am", ...(operation === "am-no-verify" ? ["--no-verify"] : operation === "am-n" ? ["-n"] : []), patch]
        : ["commit", "--allow-empty", "--no-verify", "-C", "foreign"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("add a new commit on top");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

const amCases = (["claude", "codex"] as const).flatMap((engine) =>
  [false, true].flatMap((worktree) => [false, true].flatMap((detached) =>
    (["direct", "continue", "skip"] as const).flatMap((resume) =>
      ["-n", "--no-verify"].flatMap((flag) => [false, true].map((machine) =>
        ({ engine, worktree, detached, resume, flag, machine })))))));

test.each(amCases)("am publication boundary %j", ({ engine, worktree, detached, resume, flag, machine }) => {
  const f = fixture(engine, worktree);
  try {
    const target = f.ok(["branch", "--show-current"]);
    f.ok(["checkout", "-q", "-b", "patch-source"]);
    if (resume === "skip") {
      fs.writeFileSync(path.join(f.root, "conflict.txt"), "mailbox change\n");
      f.ok(["add", "conflict.txt"]);
      f.ok(["commit", "-m", "patch to skip"]);
    }
    fs.writeFileSync(path.join(f.root, "patch.txt"), "mailbox change\n");
    f.ok(["add", "patch.txt"]);
    f.ok(["commit", "-m", "mailbox work"], machine ? f.env : { ...f.machine,
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const patch = path.join(f.root, "mailbox.patch");
    fs.writeFileSync(patch, f.ok(["format-patch", resume === "skip" ? "-2" : "-1", "--stdout"]) + "\n");
    f.ok(["checkout", "-q", target]);
    if (resume !== "direct") {
      const file = resume === "skip" ? "conflict.txt" : "patch.txt";
      fs.writeFileSync(path.join(f.root, file), "local conflict\n");
      f.ok(["add", file]);
      f.ok(["commit", "-m", "local work"]);
    }
    if (detached) f.ok(["checkout", "--detach", "-q"]);
    const before = f.ok(["rev-parse", "HEAD"]);
    const branchBefore = f.ok(["rev-parse", `refs/heads/${target}`]);
    const hooks = path.join(f.root, "repo-hooks");
    fs.mkdirSync(hooks);
    f.ok(["config", "core.hooksPath", "repo-hooks"]);
    fs.writeFileSync(path.join(hooks, "reference-transaction"),
      '#!/bin/sh\nprintf "%s\\n" "$1" >> hook-events\ncat >> hook-events\n', { mode: 0o700 });
    let result = f.run(["am", flag, patch]);
    if (resume !== "direct") {
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toContain("Patch failed");
      expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
      if (resume === "continue") {
        fs.writeFileSync(path.join(f.root, "patch.txt"), "resolved mailbox change\n");
        f.ok(["add", "patch.txt"]);
      }
      result = f.run(["am", flag, `--${resume}`]);
    }
    if (machine) {
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const after = f.ok(["rev-parse", "HEAD"]);
      expect(after).not.toBe(before);
      expect(f.ok(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(Object.values(controllerCommitIdentityEnv()).join("\n"));
      expect(fs.readFileSync(path.join(f.root, "hook-events"), "utf8")).toContain(`prepared\n${before} ${after} `);
      expect(fs.readFileSync(path.join(f.root, "patch.txt"), "utf8")).toBe(
        resume === "continue" ? "resolved mailbox change\n" : "mailbox change\n");
    } else {
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("add a new commit on top");
      expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
      expect(f.ok(["rev-parse", `refs/heads/${target}`])).toBe(branchBefore);
      f.ok(["am", "--abort"]);
      expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
    }
  } finally { f.close(); }
});

test("am can abort a partially applied machine mailbox back to an inherited author", () => {
  const f = fixture();
  try {
    f.ok(["commit", "--allow-empty", "-m", "inherited base"], { ...f.machine,
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const before = f.ok(["rev-parse", "HEAD"]);
    f.ok(["checkout", "-q", "-b", "patch-source"]);
    fs.writeFileSync(path.join(f.root, "patch.txt"), "machine work\n");
    f.ok(["add", "patch.txt"]);
    f.ok(["commit", "-m", "machine patch"]);
    const patch = path.join(f.root, "mailbox.patch");
    const mail = f.ok(["format-patch", "-1", "--stdout"]) + "\n";
    fs.writeFileSync(patch, mail + mail);
    f.ok(["checkout", "-q", "main"]);
    expect(f.run(["am", "--no-verify", patch]).exitCode).not.toBe(0);
    expect(f.ok(["rev-parse", "HEAD"])).not.toBe(before);
    f.ok(["am", "--abort"]);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test.each([false, true])("am guards an unborn branch (machine patch: %s)", (machine) => {
  const f = fixture();
  try {
    f.ok(["checkout", "--orphan", "patch-source", "-q"]);
    fs.writeFileSync(path.join(f.root, "patch.txt"), "root patch\n");
    f.ok(["add", "patch.txt"]);
    f.ok(["commit", "-m", "root patch"], machine ? f.env : { ...f.machine,
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const patch = path.join(f.root, "root.patch");
    fs.writeFileSync(patch, f.ok(["format-patch", "--root", "-1", "--stdout"]) + "\n");
    f.ok(["checkout", "--orphan", "destination", "-q"]);
    f.ok(["rm", "-f", "patch.txt"]);
    const result = f.run(["am", "--no-verify", patch]);
    if (machine) {
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(f.ok(["log", "-1", "--format=%an%n%ae%n%cn%n%ce"])).toBe(Object.values(controllerCommitIdentityEnv()).join("\n"));
    } else {
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("add a new commit on top");
      expect(f.run(["rev-parse", "--verify", "HEAD"]).exitCode).not.toBe(0);
      expect(f.run(["rev-parse", "--verify", "refs/heads/destination"]).exitCode).not.toBe(0);
    }
  } finally { f.close(); }
});

test("configured machine names use Git's normalized identity", () => {
  const f = fixture();
  try {
    const env = { ...f.source, ...agentPublicationIdentityEnv({ ...f.source, DELEGATUS_PUBLICATION_NAME: " Build Agent's Tools " }) };
    f.ok(["commit", "--allow-empty", "-m", "configured work"], env);
    f.ok(["commit", "--amend", "--allow-empty", "-m", "configured amendment"], env);
    expect(f.ok(["log", "-1", "--format=%an"])).toBe("Build Agent's Tools");
    f.ok(["checkout", "-q", "-b", "machine-patch"], env);
    fs.writeFileSync(path.join(f.root, "machine.txt"), "machine work\n");
    f.ok(["add", "machine.txt"], env);
    f.ok(["commit", "-m", "machine patch"], env);
    const patch = path.join(f.root, "machine.patch");
    fs.writeFileSync(patch, f.ok(["format-patch", "-1", "--stdout"], env) + "\n");
    f.ok(["checkout", "-q", "main"], env);
    f.ok(["am", patch], env);
    expect(f.ok(["log", "-1", "--format=%an"])).toBe("Build Agent's Tools");
  } finally { f.close(); }
});

test("renaming and deleting branches preserves foreign commits without rewriting them", () => {
  const f = fixture();
  try {
    f.ok(["commit", "--allow-empty", "-m", "foreign"], { ...f.machine,
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") });
    const before = f.ok(["rev-parse", "HEAD"]);
    f.ok(["branch", "-m", "renamed"]);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
    f.ok(["branch", "temporary"]);
    f.ok(["branch", "-d", "temporary"]);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

test.each([false, true])("pre-push preserves the repository hook input and refusal with stage binding=%s", (bound) => {
  const f = fixture();
  try {
    const origin = path.join(f.root, "origin.git");
    f.ok(["init", "--bare", origin]);
    f.ok(["remote", "add", "origin", origin]);
    const hooks = path.join(f.root, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-push"),
      '#!/bin/sh\ncat > push-input\necho "repository publication refused" >&2\nexit 7\n', { mode: 0o700 });
    if (bound) {
      const receipt = path.join(f.root, "receipt");
      fs.mkdirSync(receipt);
      fs.writeFileSync(path.join(receipt, "base"), f.ok(["rev-parse", "HEAD"]));
      Object.assign(f.env, agentPublicationIdentityEnv({ ...f.env,
        LLV_STAGE_GIT_RECEIPT: receipt, LLV_STAGE_GIT_WORKTREE: f.root }));
    }
    const head = f.ok(["rev-parse", "HEAD"]);
    const pushed = f.run(["push", "origin", "HEAD:refs/heads/result"]);
    expect(pushed.exitCode).not.toBe(0);
    expect(pushed.stderr.toString()).toContain("repository publication refused");
    expect(fs.readFileSync(path.join(f.root, "push-input"), "utf8")).toBe(`HEAD ${head} refs/heads/result ${"0".repeat(40)}\n`);
    expect(f.ok(["--git-dir=" + origin, "for-each-ref", "--format=%(objectname)"])).toBe("");
  } finally { f.close(); }
});

test.each(["-c", "config-env", "config-env joined"])("a stage keeps receipts and forwards hook argv/stdin with a %s hooks override", spelling => {
  const f = fixture();
  try {
    const receipt = path.join(f.root, "receipt"), hooks = path.join(f.root, "repository hooks");
    fs.mkdirSync(receipt); fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(receipt, "base"), f.ok(["rev-parse", "HEAD"]));
    Object.assign(f.env, agentPublicationIdentityEnv({ ...f.env, LLV_STAGE_GIT_RECEIPT: receipt, LLV_STAGE_GIT_WORKTREE: f.root }));
    fs.writeFileSync(path.join(hooks, "reference-transaction"), '#!/bin/sh\nprintf "%s\\n" "$@" >> hook-argv\ncat >> hook-stdin\n', { mode: 0o700 });
    const config = spelling === "-c" ? ["-c", "core.hooksPath=" + hooks]
      : spelling === "config-env" ? ["--config-env", "core.hooksPath=FIXTURE_HOOK_PATH"] : ["--config-env=core.hooksPath=FIXTURE_HOOK_PATH"];
    f.ok([...config, "-C", f.root, "commit", "--allow-empty", "-m", "stage command arguments"], { ...f.env, FIXTURE_HOOK_PATH: hooks });
    const head = f.ok(["rev-parse", "HEAD"]);
    expect(fs.readFileSync(path.join(receipt, "commits", head), "utf8")).toBe("");
    expect(fs.readFileSync(path.join(f.root, "hook-argv"), "utf8")).toBe("prepared\ncommitted\n");
    const input = fs.readFileSync(path.join(f.root, "hook-stdin"), "utf8");
    expect(input).toContain(` ${head} refs/heads/main\n`);
    expect(input.split("\n").filter(Boolean)).toHaveLength(4);
  } finally { f.close(); }
});

test("a stage Git binding preserves pushes from an unrelated fixture repository", () => {
  const f = fixture();
  try {
    const receipt = path.join(f.root, "receipt");
    fs.mkdirSync(receipt);
    const original = f.ok(["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(receipt, "base"), original);
    Object.assign(f.env, agentPublicationIdentityEnv({ ...f.env,
      LLV_STAGE_GIT_RECEIPT: receipt, LLV_STAGE_GIT_WORKTREE: f.root }));
    const other = path.join(f.root, "fixture");
    const origin = path.join(f.root, "fixture-origin.git");
    f.ok(["init", "--bare", origin]);
    f.ok(["init", "-b", "main", other]);
    f.ok(["-C", other, "commit", "--allow-empty", "-m", "fixture"]);
    f.ok(["-C", other, "remote", "add", "origin", origin]);
    const pushed = f.run(["-C", other, "push", "origin", "main"]);
    expect(pushed.exitCode, pushed.stderr.toString()).toBe(0);
    expect(fs.existsSync(path.join(receipt, "refused"))).toBe(false);
    expect(f.ok(["rev-parse", "HEAD"])).toBe(original);
  } finally { f.close(); }
});

test.each(["foreign", "same-size", "oversized", "missing", ...(process.platform === "win32" ? [] : ["symlink", "mode"])])("launch verifies warmed hook bodies: %s", (kind) => {
  const f = fixture();
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const directory = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    const hook = path.join(directory, "pre-push");
    const expected = fs.readFileSync(hook, "utf8");
    const peer = path.join(f.root, "foreign-hook");
    fs.writeFileSync(peer, "foreign body");
    if (kind === "foreign") fs.writeFileSync(hook, "#!/bin/sh\necho transport rejected once >&2\nexit 1\n");
    if (kind === "same-size") fs.writeFileSync(hook, expected.replace("set -eu", "set +eu"));
    if (kind === "oversized") fs.writeFileSync(hook, "x".repeat(1_000_000));
    if (kind === "missing") fs.unlinkSync(hook);
    if (kind === "symlink") { fs.unlinkSync(hook); fs.symlinkSync(peer, hook); }
    if (kind === "mode") fs.chmodSync(hook, 0o600);
    const next = agentPublicationIdentityEnv(f.env);
    expect(next.LLV_AGENT_GIT_GUARD_DIR).toBe(directory);
    expect(fs.lstatSync(hook).isFile()).toBe(true);
    expect(fs.readFileSync(hook, "utf8")).toBe(expected);
    if (process.platform !== "win32") expect(fs.statSync(hook).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(peer, "utf8")).toBe("foreign body");
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining("pre-push"));
    warnings.mockClear();
    agentPublicationIdentityEnv(next);
    expect(warnings).not.toHaveBeenCalled();
  } finally { warnings.mockRestore(); f.close(); }
});

test("a fresh launch process repairs an inherited guard before returning its environment", () => {
  const f = fixture();
  try {
    const directory = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    const hook = path.join(directory, "pre-push");
    const expected = fs.readFileSync(hook, "utf8");
    fs.writeFileSync(hook, "foreign body");
    const script = `import { agentPublicationIdentityEnv } from ${JSON.stringify(path.resolve("src/lib/git/agentPublicationIdentity.ts"))};
      console.log(JSON.stringify(agentPublicationIdentityEnv(${JSON.stringify(f.env)})));`;
    const child = Bun.spawnSync([process.execPath, "--eval", script], { env: { ...process.env, LLV_STATE_DIR: path.join(f.root, "child-state") }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString()).LLV_AGENT_GIT_GUARD_DIR).toBe(directory);
    expect(fs.readFileSync(hook, "utf8")).toBe(expected);
    expect(child.stderr.toString()).toContain("pre-push");
  } finally { f.close(); }
});

test("launch refuses an unreplaceable hook and cleans its pending file", () => {
  const f = fixture();
  try {
    const directory = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    const hook = path.join(directory, "pre-push");
    fs.unlinkSync(hook); fs.mkdirSync(hook);
    expect(() => agentPublicationIdentityEnv(f.env)).toThrow();
    expect(fs.statSync(hook).isDirectory()).toBe(true);
    expect(fs.readdirSync(directory).filter(name => name.startsWith("pre-push."))).toEqual([]);
  } finally { f.close(); }
});

test("a guard source without HOME uses the runner's private home", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-home-default-"));
  const previous = process.env.HOME;
  const passwdHome = spyOn(os, "homedir").mockReturnValue(path.join(root, "passwd-home"));
  try {
    process.env.HOME = path.join(root, "runner-home");
    const env = agentPublicationIdentityEnv({ NODE_ENV: "test" });
    expect(env.LLV_AGENT_GIT_GUARD_DIR!.startsWith(process.env.HOME + path.sep)).toBe(true);
    expect(fs.existsSync(path.join(root, "passwd-home"))).toBe(false);
  } finally {
    passwdHome.mockRestore();
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test.skipIf(process.platform === "win32").each(["root", "directory"])("launch refuses a symlinked generated %s", (kind) => {
  const f = fixture();
  try {
    const directory = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    const target = kind === "root" ? path.dirname(directory) : directory;
    const moved = path.join(f.root, "foreign-directory");
    fs.renameSync(target, moved);
    fs.symlinkSync(moved, target, "dir");
    const hook = path.join(moved, ...(kind === "root" ? [path.basename(directory)] : []), "pre-push");
    fs.writeFileSync(hook, "foreign body");
    expect(() => agentPublicationIdentityEnv(f.env)).toThrow("Invalid generated Git hook");
    expect(fs.readFileSync(hook, "utf8")).toBe("foreign body");
  } finally { f.close(); }
});

// Count real shell entries so the old recursive exec fails deterministically,
// without waiting for a timeout or leaving descendants behind.
test.each(["default", ".githooks", "guard", "relative guard", "symlink guard", "wrapper", "worktree .githooks", "worktree guard"]
  .flatMap(kind => [false, true].map(bound => ({ kind, bound }))))(
  "pre-push chains %j exactly once across fresh Git processes", ({ kind, bound }) => {
    const f = fixture(undefined, kind.startsWith("worktree"));
    try {
      const origin = path.join(f.root, "origin.git");
      f.ok(["init", "--bare", origin]);
      f.ok(["remote", "add", "origin", origin]);
      if (bound) {
        const receipt = path.join(f.root, "receipt");
        fs.mkdirSync(receipt);
        fs.writeFileSync(path.join(receipt, "base"), f.ok(["rev-parse", "HEAD"]));
        Object.assign(f.env, agentPublicationIdentityEnv({ ...f.env,
          LLV_STAGE_GIT_RECEIPT: receipt, LLV_STAGE_GIT_WORKTREE: f.root }));
      }
      const guard = f.env.LLV_AGENT_GIT_GUARD_DIR!;
      const generated = path.join(guard, "pre-push");
      const body = fs.readFileSync(generated, "utf8");
      fs.writeFileSync(generated, body.replace("set -eu", `set -eu
printf 'entry\\n' >> guard-entries
[ "$(wc -l < guard-entries)" -le 3 ] || { echo 'recursive guard entry' >&2; exit 99; }`));
      const hooks = kind === "default" ? f.ok(["rev-parse", "--git-common-dir"]) + "/hooks" : ".githooks";
      fs.mkdirSync(path.resolve(f.root, hooks), { recursive: true });
      const target = path.resolve(f.root, hooks, "pre-push");
      fs.writeFileSync(target, `#!/bin/sh
${kind === "wrapper" ? `input=$(cat)\nprintf '%s\\n' "$input" | "${generated}" "$@" || exit $?\nprintf '%s\\n' "$input" > hook-input\n` : "cat > hook-input\n"}printf '%s\\n' "$@" > hook-args
printf 'called\\n' >> hook-calls
if [ -f reject-push ]; then echo 'repository publication refused' >&2; exit 7; fi
`, { mode: 0o700 });
      if (kind.includes("guard")) {
        let configured = guard;
        if (kind === "relative guard") configured = path.relative(f.root, guard);
        if (kind === "symlink guard") {
          configured = path.join(f.root, "guard-link");
          fs.symlinkSync(guard, configured, "dir");
        }
        f.ok(["config", "core.hooksPath", configured]);
      } else if (kind !== "default") f.ok(["config", "core.hooksPath", ".githooks"]);
      const config = f.ok(["config", "--local", "--list"], f.source);
      const head = f.ok(["rev-parse", "HEAD"]);
      for (const refused of [false, true]) {
        if (refused) fs.writeFileSync(path.join(f.root, "reject-push"), "");
        for (const file of ["guard-entries", "hook-calls"]) fs.rmSync(path.join(f.root, file), { force: true });
        const ref = `refs/heads/${refused ? "refused" : "accepted"}`;
        const input = `HEAD ${head} ${ref} ${"0".repeat(40)}\n`;
        const result = f.run(["push", "origin", `HEAD:${ref}`]);
        if (refused) expect(result.exitCode).not.toBe(0);
        else expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(fs.readFileSync(path.join(f.root, "guard-entries"), "utf8")).toBe(kind === "wrapper" ? "entry\nentry\n" : "entry\n");
        expect(fs.readFileSync(path.join(f.root, "hook-calls"), "utf8")).toBe("called\n");
        expect(fs.readFileSync(path.join(f.root, "hook-args"), "utf8")).toBe(`origin\n${origin}\n`);
        expect(fs.readFileSync(path.join(f.root, "hook-input"), "utf8")).toBe(input);
        if (refused) expect(result.stderr.toString()).toContain("repository publication refused");
      }
      expect(f.ok(["config", "--local", "--list"], f.source)).toBe(config);
    } finally { f.close(); }
  });

test("a retained pre-fix guard path routes pushes to the repository hook once", () => {
  const f = fixture();
  try {
    const origin = path.join(f.root, "origin.git");
    f.ok(["init", "--bare", origin]);
    f.ok(["remote", "add", "origin", origin]);
    const currentGuard = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    const cacheRoot = path.dirname(path.dirname(currentGuard));
    const oldDirectory = path.join(cacheRoot, "guard-legacy", "0123456789abcdef01234567");
    fs.mkdirSync(oldDirectory, { recursive: true });
    const currentBody = fs.readFileSync(path.join(currentGuard, "pre-push"), "utf8");
    const legacyBody = currentBody.replace(
      /# A repository may have persisted the launch override[\s\S]*?export LLV_AGENT_GIT_CHAINED_HOOK="\$chain_target"\n/,
      "",
    );
    expect(legacyBody).not.toBe(currentBody);
    fs.writeFileSync(path.join(oldDirectory, "pre-push"), legacyBody.replace("set -eu", `set -eu
printf 'legacy\\n' >> legacy-entries`), { mode: 0o700 });
    const liveGuard = path.join(currentGuard, "pre-push");
    fs.writeFileSync(liveGuard, currentBody.replace("set -eu", `set -eu
printf 'current\\n' >> current-entries`), { mode: 0o700 });
    const hooks = path.join(f.root, ".githooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh
cat > hook-input
printf 'called\\n' >> hook-calls
if [ -f reject-push ]; then echo 'repository publication refused' >&2; exit 7; fi
`, { mode: 0o700 });
    f.ok(["config", "core.hooksPath", oldDirectory]);
    const head = f.ok(["rev-parse", "HEAD"]);
    for (const refused of [false, true]) {
      if (refused) fs.writeFileSync(path.join(f.root, "reject-push"), "");
      for (const file of ["legacy-entries", "current-entries", "hook-calls"]) {
        fs.rmSync(path.join(f.root, file), { force: true });
      }
      const ref = `refs/heads/${refused ? "refused" : "accepted"}`;
      const result = f.run(["push", "origin", `HEAD:${ref}`]);
      if (refused) {
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("repository publication refused");
      } else expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(fs.readFileSync(path.join(f.root, "current-entries"), "utf8")).toBe("current\n");
      expect(fs.existsSync(path.join(f.root, "legacy-entries"))).toBe(false);
      expect(fs.readFileSync(path.join(f.root, "hook-calls"), "utf8")).toBe("called\n");
      expect(fs.readFileSync(path.join(f.root, "hook-input"), "utf8")).toBe(
        `HEAD ${head} ${ref} ${"0".repeat(40)}\n`,
      );
    }
  } finally { f.close(); }
});


test.each(["missing", "self symlink"])("a self-configured guard tolerates a %s fallback", (kind) => {
  const f = fixture();
  try {
    const guard = f.env.LLV_AGENT_GIT_GUARD_DIR!;
    f.ok(["config", "core.hooksPath", guard]);
    if (kind === "self symlink") fs.symlinkSync(guard, path.join(f.root, ".githooks"), "dir");
    f.ok(["commit", "--allow-empty", "-m", "guarded work"]);
    const before = f.ok(["rev-parse", "HEAD"]);
    const refused = f.run(["commit", "--amend", "--reset-author", "--allow-empty", "-m", "inherited author"], {
      ...f.env, GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@"),
      LLV_AGENT_GIT_CHAINED_HOOK: path.join(f.root, ".githooks", "prepare-commit-msg"),
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("add a new commit on top");
    expect(f.ok(["rev-parse", "HEAD"])).toBe(before);
  } finally { f.close(); }
});

/* Git 2.46 and later run reference-transaction while `git init` names HEAD, before the
   repository can be opened; 2.54 adds the `preparing` phase. The hook calls below
   replay that exchange, so an older Git here still covers it. */
const namesHead = `${"0".repeat(40)} ref:refs/heads/main HEAD\n`;
function hook(f: ReturnType<typeof fixture>, phase: string, input: string, cwd: string, gitDir: string) {
  return Bun.spawnSync([path.join(f.env.LLV_AGENT_GIT_GUARD_DIR!, "reference-transaction"), phase], {
    cwd, env: { ...f.env, GIT_DIR: gitDir }, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" });
}
/** What an aborted `git init` leaves: template files and empty ref directories. */
function unfinishedRepository(root: string, name: string) {
  const cwd = path.join(root, name);
  const gitDir = path.join(cwd, ".git");
  for (const directory of ["info", "hooks", "refs/heads", "refs/tags"]) fs.mkdirSync(path.join(gitDir, directory), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
  return { cwd, gitDir };
}
function bindStage(f: ReturnType<typeof fixture>) {
  const receipt = path.join(f.root, "stage-receipt");
  fs.mkdirSync(receipt);
  const owner = path.join(f.root, ".git", "delegatus-stage-owner");
  fs.writeFileSync(path.join(receipt, "base"), f.ok(["rev-parse", "HEAD"]));
  fs.writeFileSync(path.join(receipt, "owner"), owner);
  fs.writeFileSync(owner, receipt);
  Object.assign(f.env, agentPublicationIdentityEnv({ ...f.env, LLV_STAGE_GIT_RECEIPT: receipt, LLV_STAGE_GIT_WORKTREE: f.root }));
  return receipt;
}

test.each([false, true])("a fresh folder takes git init and a first commit under the guard (stage binding=%p)", (bound) => {
  const f = fixture();
  try {
    const receipt = bound ? bindStage(f) : null;
    const fresh = path.join(f.root, "fresh");
    f.ok(["init", "-b", "main", fresh]);
    f.ok(["-C", fresh, "commit", "--allow-empty", "-m", "first"]);
    expect(f.ok(["-C", fresh, "rev-list", "--count", "main"])).toBe("1");
    // An attempt that already failed left this behind; the same command finishes it.
    const { cwd } = unfinishedRepository(f.root, "retried");
    f.ok(["init", "-b", "main", cwd]);
    f.ok(["-C", cwd, "commit", "--allow-empty", "-m", "first"]);
    f.ok(["init", "--bare", "-b", "main", path.join(f.root, "bare.git")]);
    if (receipt) expect(fs.existsSync(path.join(receipt, "refused"))).toBe(false);
  } finally { f.close(); }
});

test.each([false, true])("the guard lets a repository being created name HEAD in every phase (stage binding=%p)", (bound) => {
  const f = fixture();
  try {
    const receipt = bound ? bindStage(f) : null;
    const { cwd, gitDir } = unfinishedRepository(f.root, "creating");
    for (const phase of ["preparing", "prepared", "committed", "aborted"]) {
      if (phase === "committed") fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      const result = hook(f, phase, namesHead, cwd, gitDir);
      expect(result.exitCode, `${phase}: ${result.stderr}`).toBe(0);
      expect(result.stderr.toString()).toBe("");
    }
    if (receipt) expect(fs.existsSync(path.join(receipt, "refused"))).toBe(false);
  } finally { f.close(); }
});

test("a repository being created still runs the hook its template installed", () => {
  const f = fixture();
  try {
    const { cwd, gitDir } = unfinishedRepository(f.root, "templated");
    fs.writeFileSync(path.join(gitDir, "hooks", "reference-transaction"), "#!/bin/sh\necho template refused >&2\nexit 3\n", { mode: 0o700 });
    const result = hook(f, "prepared", namesHead, cwd, gitDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("template refused");
  } finally { f.close(); }
});

test("only naming HEAD in a repository being created passes unchecked", () => {
  const f = fixture();
  try {
    const receipt = bindStage(f);
    const { cwd, gitDir } = unfinishedRepository(f.root, "other");
    const branch = `${"0".repeat(40)} ${f.ok(["rev-parse", "HEAD"])} refs/heads/main\n`;
    expect(hook(f, "prepared", branch, cwd, gitDir).exitCode).not.toBe(0);
    expect(hook(f, "prepared", namesHead + branch, cwd, gitDir).exitCode).not.toBe(0);
    // A complete repository Git cannot open is broken, not new.
    const broken = path.join(f.root, "broken");
    f.ok(["init", "-b", "main", broken]);
    fs.writeFileSync(path.join(broken, ".git", "HEAD"), "broken\n");
    expect(hook(f, "prepared", namesHead, broken, path.join(broken, ".git")).exitCode).not.toBe(0);
    // The lane's own repository keeps its fence even after losing HEAD.
    fs.rmSync(path.join(receipt, "refused"), { force: true });
    fs.rmSync(path.join(f.root, ".git", "HEAD"));
    expect(hook(f, "prepared", namesHead, f.root, path.join(f.root, ".git")).exitCode).not.toBe(0);
  } finally { f.close(); }
});

/* Git 2.46 added `symref-update`; an older Git here still covers it through the hook. */
test.each([["a branch", false], ["a detached HEAD", true]] as const)("pointing %s at an older branch cannot drop another author's commits", (_name, detached) => {
  const f = fixture();
  try {
    f.ok(["branch", "old"]);
    const other = { ...f.machine, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
      GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: ["fixture", "example.invalid"].join("@") };
    f.ok(["commit", "--allow-empty", "-m", "second"], other);
    f.ok(["commit", "--allow-empty", "-m", "third"], other);
    if (detached) f.ok(["checkout", "-q", "--detach"]);
    const tip = f.ok(["rev-parse", "HEAD"]);
    const ref = detached ? "HEAD" : "refs/heads/main";
    const result = hook(f, "prepared", `${tip} ref:refs/heads/old ${ref}\n`, f.root, path.join(f.root, ".git"));
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("refusing to rewrite a commit");
    const update = Bun.spawnSync(["git", "update-ref", "--no-deref", "--stdin"], { cwd: f.root, env: f.env,
      stdin: Buffer.from(`symref-update ${ref} refs/heads/old oid ${tip}\n`), stdout: "pipe", stderr: "pipe" });
    expect(update.exitCode).not.toBe(0);
    expect(f.ok(["rev-parse", ref])).toBe(tip);
    expect(f.ok(["rev-list", "--count", ref])).toBe("3");
  } finally { f.close(); }
});

test("leaving a detached HEAD for a branch is not a history rewrite", () => {
  const f = fixture();
  try {
    f.ok(["commit", "--allow-empty", "-m", "second"]);
    f.ok(["checkout", "-q", "--detach", "HEAD~1"]);
    f.ok(["checkout", "-q", "main"]);
    expect(f.ok(["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
  } finally { f.close(); }
});
