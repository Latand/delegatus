import { expect, test, afterAll, afterEach, beforeAll } from "bun:test";
import { writeFileSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { withAgentConfigSandbox } from "../src/lib/runtime/agentConfigSandbox";
import { instanceCpuPrioritySource } from "../src/lib/runtime/cpuAdmissionScope";
import { cpuPriorityEnv } from "../src/lib/runtime/cpuPriority";
import { applyClaudeSpawnPolicy } from "../src/lib/agent/spawnPolicy";
import { agentCodexPublicationPolicy } from "../src/lib/git/agentPublicationIdentity";
import { candidateOf, git, MergeBatch, commandRunner, laneRunsToCancel, report, type CommandRunner, type WorkflowRun } from "./merge-batch";
import { batchView, cleanupBatchFixtures, fixture, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch, seedRealTrustedPrivacyFiles, realBodyPrivacyRunner, seedTrustedPrivacyFiles, trustedPrivacyRunner } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

test("the pinned main privacy scanner rejects an identity before the batch can publish", async () => {
  const personalEmail = ["synthetic-person", "invalid.example"].join("@");
  const trustedDirs: string[] = [];
  const f = landingFixture("green", undefined, (fixture) => {
    seedTrustedPrivacyFiles(fixture);
    return trustedPrivacyRunner(fixture, personalEmail, trustedDirs);
  });
  f.addPr(12, "identity.txt", personalEmail);
  git(f.repo, ["checkout", "topic-12"]);
  writeFileSync(join(f.repo, "scripts/privacy-publication-gate.ts"), "export const weakened = true;\n");
  git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Weaken branch scanner"]);
  const head = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "--force", "origin", `${head}:refs/pull/12/head`, `${head}:refs/heads/topic-12`]);
  f.views.get(12)!.headRefOid = head;
  git(f.repo, ["checkout", "main"]);
  const built = await f.batch.build(`12@${head}`);
  const gated = await f.batch.gate();
  expect(gated.rows[0]!.status).toBe("clean");
  await expect(f.batch.land()).rejects.toThrow("Batch failed the trusted publication gate");

  expect(built.rows[0]!.head).toBe(head);
  expect(gated.gated).toBeNull();
  expect(f.batch.read().published).toBeNull();
  expect(trustedDirs.length).toBeGreaterThan(0);
  expect(trustedDirs.every((directory) => directory !== built.work)).toBe(true);
  expect(f.calls.some((args) => args[1] === "create")).toBe(false);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${built.branch}`])).toBe("");
});

test("a stale branch privacy scanner cannot block publication after pinned main passes", async () => {
  const trustedDirs: string[] = [];
  const f = landingFixture("green", undefined, (fixture) => {
    seedTrustedPrivacyFiles(fixture);
    return trustedPrivacyRunner(fixture, undefined, trustedDirs);
  });
  f.addPr(12, "a.txt", "healthy change");
  git(f.repo, ["checkout", "topic-12"]);
  writeFileSync(join(f.repo, "scripts/privacy-publication-gate.ts"), "export const stale = true;\n");
  git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Refresh branch scanner"]);
  const movedHead = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "--force", "origin", `${movedHead}:refs/pull/12/head`, `${movedHead}:refs/heads/topic-12`]);
  f.views.get(12)!.headRefOid = movedHead;
  git(f.repo, ["checkout", "main"]);
  mkdirSync(join(f.repo, ".githooks"));
  const hook = join(f.repo, ".githooks/pre-push");
  writeFileSync(hook, "#!/bin/sh\nwhile read local_ref local_sha remote_ref remote_sha; do\n  [ \"$remote_ref\" = refs/heads/main ] && exit 0\ndone\n[ \"${LLV_SKIP_HOOKS:-0}\" = 1 ]\n");
  chmodSync(hook, 0o755);
  git(f.repo, ["config", "core.hooksPath", ".githooks"]);
  await f.batch.build(`12@${movedHead}`);
  await f.batch.gate();
  const landed = await f.batch.land();

  expect(landed.rows[0]!.status).toBe("merged");
  expect(trustedDirs.length).toBe(3);
  expect(trustedDirs.every((directory) => directory !== landed.work)).toBe(true);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  const mergeCall = f.calls.find(isBatchMerge)!;
  expect(mergeCall[1]).toBe("repos/example/fixture/pulls/99/merge");
});

test("the real main scanner checks the batch, then an unproven hosted red blocks landing", async () => {
  const scans: { code: number; output: string }[] = [];
  const f = landingFixture("attributed", undefined, (fixture) => {
    seedRealTrustedPrivacyFiles(fixture);
    return realBodyPrivacyRunner(scans);
  });
  f.addPr(12, "healthy.txt", "healthy remainder\n");
  git(f.repo, ["checkout", "topic-12"]);
  mkdirSync(join(f.repo, "scripts"), { recursive: true });
  writeFileSync(join(f.repo, "scripts/privacy-publication-gate.ts"), "export const stale = true;\n");
  git(f.repo, ["add", "scripts/privacy-publication-gate.ts"]);
  git(f.repo, ["commit", "--amend", "--no-edit"]);
  const movedHead = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "--force", "origin", `${movedHead}:refs/pull/12/head`, `${movedHead}:refs/heads/topic-12`]);
  f.views.get(12)!.headRefOid = movedHead;
  const rejected = f.addPr(13, "rejected.txt", "rejected change\n");
  mkdirSync(join(f.repo, ".githooks"));
  const hook = join(f.repo, ".githooks/pre-push");
  writeFileSync(hook, "#!/bin/sh\nwhile read local_ref local_sha remote_ref remote_sha; do\n  [ \"$remote_ref\" = refs/heads/main ] && exit 0\ndone\n[ \"${LLV_SKIP_HOOKS:-0}\" = 1 ]\n");
  chmodSync(hook, 0o755);
  git(f.repo, ["config", "core.hooksPath", join(f.repo, ".githooks")]);
  git(f.repo, ["checkout", "main"]);

  const built = await f.batch.build(`12@${movedHead},13@${rejected}`);
  // The shared hook must refuse from the actual batch worktree without the
  // trusted-scanner bypass; a dry run leaves the remote untouched.
  const staleHook = await commandRunner(built.work, ["git", "push", "--dry-run", "origin", `${built.tip}:refs/heads/${built.branch}`],
    { ...process.env, LLV_SKIP_HOOKS: "0" });
  expect(staleHook.code).toBe(1);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${built.branch}`])).toBe("");
  await f.batch.gate();
  await expect(f.batch.land()).rejects.toThrow("Cannot attribute red required checks");

  expect(f.batch.read().rows.map((row) => row.status)).toEqual(["clean", "clean"]);
  expect(scans).toHaveLength(1);
  for (const scan of scans) {
    expect(scan.code).toBe(0);
    expect(scan.output).toBe("PRIVACY GATE: PASS\n");
  }
  expect(f.calls.filter(isBatchMerge)).toHaveLength(0);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${built.branch}`])).not.toBe("");
}, 30_000);

test("a batch saved without issue repositories reads them again before it publishes", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  f.views.get(12)!.closingIssuesReferences = [{ repository: "other/widgets", number: 42 }];
  await f.batch.build(`12@${head}`);
  await f.batch.gate();
  const state = f.batch.read();
  state.rows[0]!.view.closingIssuesReferences = [{ number: 42 }];
  f.batch.save(state);
  await restartBatch(f).land();
  expect(f.batchCloses()).toEqual(["Closes other/widgets#42"]);
});

const legacyBody = "Reviewed patches, one commit per pull request.\n\nCloses #42";
/** An open batch PR published by the version that dropped issue repositories. */
async function legacyBatch() {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  f.views.get(12)!.closingIssuesReferences = [{ repository: "other/widgets", number: 42 }];
  await f.batch.build(`12@${head}`);
  await f.batch.gate();
  await expect(restartBatch(f, async args => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") throw new Error("stopped after creation");
    return f.batch.gh(args);
  }).land()).rejects.toThrow("stopped after creation");
  const state = f.batch.read();
  expect(state).toMatchObject({ published: state.tip, batch: { number: 99 } });
  state.rows[0]!.view.closingIssuesReferences = [{ number: 42 }];
  f.batch.save(state);
  f.setBatchBody(legacyBody);
  f.calls.length = 0;
  return f;
}

test("an open batch published without issue repositories is corrected before it merges", async () => {
  const f = await legacyBatch();
  expect((await restartBatch(f).land()).rows[0]!.status).toBe("merged");
  expect(f.batchCloses()).toEqual(["Closes other/widgets#42"]);
  const edit = f.calls.findIndex(args => args[0] === "pr" && args[1] === "edit");
  expect(edit).toBeGreaterThanOrEqual(0);
  expect(edit).toBeLessThan(f.calls.findIndex(isBatchMerge));
});

test.each(["refused", "not applied"])("a correction of the open batch body that is %s merges nothing, also after a restart", async fault => {
  const f = await legacyBatch();
  let edits = 0;
  const gh = async (args: string[]) => {
    if (args[0] === "pr" && args[1] === "edit") {
      edits++;
      if (fault === "refused") throw new Error("edit refused");
      return "";
    }
    return f.batch.gh(args);
  };
  const message = fault === "refused" ? "edit refused" : "does not carry its members' closing references";
  for (const run of [1, 2]) {
    await expect(restartBatch(f, gh).land()).rejects.toThrow(message);
    expect(edits).toBe(run);
  }
  expect(f.calls.filter(isBatchMerge)).toEqual([]);
  expect((await restartBatch(f).land()).rows[0]!.status).toBe("merged");
  expect(f.batchCloses()).toEqual(["Closes other/widgets#42"]);
});

const local = { repository: "example/fixture", number: 42 }, foreign = { repository: "other/widgets", number: 42 };
const edits = [
  { name: "moved to another repository", before: [local], after: [foreign], closes: ["Closes other/widgets#42"] },
  { name: "removed", before: [local], after: [], closes: [] },
  { name: "added", before: [], after: [local], closes: ["Closes #42"] },
];
const moments = ["before publication", "during the publication checks", "between the push and the creation", "while checks are pending", "at the merge boundary"] as const;
test.each(moments.flatMap(moment => edits.map(edit => ({ ...edit, moment }))))("a member reference $name $moment on the same head reaches the batch body", async ({ before, after, closes, moment }) => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  const member = f.views.get(12)!;
  member.closingIssuesReferences = before;
  await f.batch.build(`12@${head}`);
  await f.batch.gate();
  let batchViews = 0, principals = 0;
  const change = () => { member.closingIssuesReferences = after; };
  if (moment === "before publication") change();
  const gh = async (args: string[]) => {
    // The branch is pushed before its PR exists, so the next pass looks for one.
    if (args[0] === "pr" && args[1] === "list") return "[]";
    const result = await f.batch.gh(args);
    // land() proves its principal before publish(), publish() before its push.
    if (args[1]?.startsWith("installation/repositories") && ++principals === 2 && moment === "during the publication checks") change();
    if (args[1]?.includes("/actions/runs?") && moment === "between the push and the creation") change();
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      batchViews++;
      if (moment === "while checks are pending" && batchViews === 1) {
        change();
        return JSON.stringify({ ...JSON.parse(result), mergeStateStatus: "BLOCKED" });
      }
      // The second read is the last one before the landing snapshot.
      if (moment === "at the merge boundary" && batchViews === 2) change();
    }
    return result;
  };
  const landed = await restartBatch(f, gh).land();
  expect(landed.rows[0]).toMatchObject({ status: "merged", head });
  expect(member.closingIssuesReferences).toEqual(after);
  expect(f.batchCloses()).toEqual(closes);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
});

test("a closing keyword written into the batch body at the merge boundary is removed before the merge", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  await f.batch.build(`12@${head}`);
  await f.batch.gate();
  let batchViews = 0;
  await restartBatch(f, async args => {
    const result = await f.batch.gh(args);
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && ++batchViews === 2) f.setBatchBody("Closes #112\nFixes #7");
    return result;
  }).land();
  expect(f.calls.filter(args => args[0] === "pr" && args[1] === "edit")).toHaveLength(1);
  expect(f.batchCloses()).toEqual(["Closes #112"]);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
});

test.each(["Closes #42", "fixes: example/fixture#42", "Resolved https://github.com/example/fixture/issues/42", "closed GH-42"])("a reference corrected after the build leaves no closing keyword in the batch commits: %s", async reference => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  const member = f.views.get(12)!;
  Object.assign(member, { title: `Feature 12 ${reference}`, body: `${reference}\n\nDetails.`, closingIssuesReferences: [local] });
  const built = await f.batch.build(`12@${head}`);
  await f.batch.gate();
  Object.assign(member, { body: "Closes other/widgets#42", closingIssuesReferences: [foreign] });
  const landed = await f.batch.land();
  expect(landed.rows[0]!.status).toBe("merged");
  const message = git(f.repo, ["show", "-s", "--format=%B", landed.rows[0]!.commit]);
  expect(message).toContain("42");
  expect(message).not.toMatch(/\b(?:closes|closed|fixes|resolved)\b/i);
  expect(built.rows[0]!.head).toBe(head);
  expect(f.batchCloses()).toEqual(["Closes other/widgets#42"]);
});

test.each([{ now: foreign, merges: false }, { now: local, merges: true }])("a batch commit written with a closing keyword merges only while its member closes that issue: $merges", async ({ now, merges }) => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  f.views.get(12)!.closingIssuesReferences = [now];
  await f.batch.build(`12@${head}`);
  // The commit the version before this change wrote.
  const state = f.batch.read();
  git(state.work, ["commit", "--amend", "-m", "Feature 12 (#12)\n\nCloses #42"]);
  state.tip = state.rows[0]!.commit = git(state.work, ["rev-parse", "HEAD"]);
  f.batch.save(state);
  await f.batch.gate();
  const landing = restartBatch(f).land();
  if (merges) expect((await landing).rows[0]!.status).toBe("merged");
  else await expect(landing).rejects.toThrow("A batch commit closes example/fixture#42");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(merges ? 1 : 0);
});

test("the real main scanner blocks a sensitive generated PR body before push", async () => {
  const scans: { code: number; output: string }[] = [];
  const f = landingFixture("green", undefined, (fixture) => {
    seedRealTrustedPrivacyFiles(fixture);
    return realBodyPrivacyRunner(scans);
  });
  const head = f.addPr(12, "healthy.txt", "healthy change\n");
  const sensitiveBody = ["synthetic-person", "invalid.example"].join("@");
  const built = await f.batch.build(`12@${head}`);
  await f.batch.gate();
  // Exercise the publication fence even if persisted metadata is corrupted.
  const state = f.batch.read();
  state.hostedAttribution = [{ candidate: candidateOf(state), tip: state.tip, check: sensitiveBody, prs: [12], source: "reviewed head" }];
  f.batch.save(state);

  await expect(f.batch.land()).rejects.toThrow("Batch PR body failed the publication gate");
  expect(scans).toHaveLength(1);
  expect(scans[0]!.code).toBe(1);
  expect(scans[0]!.output).toContain("email_address: 1");
  expect(scans[0]!.output).not.toContain(sensitiveBody);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${built.branch}`])).toBe("");
  expect(f.calls.some((args) => args[1] === "create")).toBe(false);
});

test.each([
  ["claude", false], ["codex", false], ["claude", true], ["codex", true],
] as const)("%s merger verifies forge identity in a launched environment (worktree: %s)", async (engine, worktree) => {
  const f = landingFixture();
  const trailer = "Co-Authored-By: Tool <" + ["noreply", "example.invalid"].join("@") + ">";
  f.addPr(12, "a.txt", "good");
  git(f.repo, ["checkout", "topic-12"]);
  git(f.repo, ["commit", "--allow-empty", "-m", `Machine attribution\n\n${trailer}`]);
  const head = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "origin", `${head}:refs/pull/12/head`, `${head}:refs/heads/topic-12`]);
  f.views.get(12)!.headRefOid = head;
  git(f.repo, ["checkout", "main"]);
  let repo = f.repo;
  if (worktree) {
    repo = join(f.root, "linked");
    git(f.repo, ["worktree", "add", "-b", "merger", repo]);
  }
  const source: NodeJS.ProcessEnv = { ...process.env, HOME: f.root, TMPDIR: f.root, NODE_ENV: "test" };
  // A stage keeps the installation's hold registry when its own state is sandboxed.
  const env = withAgentConfigSandbox({ ...source, ...cpuPriorityEnv(instanceCpuPrioritySource([])) }, source);
  if (engine === "claude") {
    const home = join(f.root, "claude");
    mkdirSync(home);
    const policy = applyClaudeSpawnPolicy(home, { publicationEnv: source });
    Object.assign(env, JSON.parse(readFileSync(policy.settingsPath, "utf8")).env);
  } else Object.assign(env, agentCodexPublicationPolicy({ include_only: ["PATH", "HOME"] }, source).set);
  const prior = { ...process.env };
  try {
    Object.assign(process.env, env);
    const batch = new MergeBatch(repo, f.batch.stateFile, f.batch.run, f.batch.gh, async () => {});
    const built = await batch.build(`12@${head}`);
    await batch.gate();
    // A private/no-reply address on a User still represents a person.
    f.forge.credential = "personal";
    f.forge.committerName = "Fixture Principal";
    f.forge.committerEmail = ["noreply", "fixture.example.invalid"].join("@");
    await expect(batch.land()).rejects.toThrow("verified machine principal");
    expect(f.calls.some((args) => isBatchMerge(args) || args[1] === "create")).toBe(false);
    expect(git(f.repo, ["ls-remote", "origin", "refs/heads/main"]).split("\t")[0]).toBe(built.base);
    expect(batch.read().mergeIntent).toBeUndefined();
    // The identical gated batch can land after machine credentials are available.
    f.forge.credential = "installation";
    f.forge.committerName = "Forge Automation";
    f.forge.committerEmail = ["noreply", "forge.example.invalid"].join("@");
    const landed = await batch.land();
    const commit = landed.rows[0]!.commit;
    expect(git(f.repo, ["show", "-s", "--format=%an%n%ae%n%cn%n%ce", commit]))
      .toBe([env.GIT_AUTHOR_NAME, env.GIT_AUTHOR_EMAIL, f.forge.committerName, f.forge.committerEmail].join("\n"));
    expect(git(f.repo, ["show", "-s", "--format=%B", commit])).toContain(trailer);
    expect(f.commands.some((args) => args.includes("--check-commits"))).toBe(true);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
    Object.assign(process.env, prior);
  }
}, 20_000);

test.each(["", "null", "{}", "other/fixture", "example/fixture-other", "other/example/fixture",
  "example/fixture\nother/fixture",
])("installation must prove access to the exact target before any batch publication: %j", async (response) => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  f.forge.installationResponse = response;
  await expect(f.batch.land()).rejects.toThrow("verified machine principal");
  expect(f.calls.some((args) => isBatchMerge(args) || args[1] === "create")).toBe(false);
  expect(f.batch.read().published).toBeNull();
});

test.each(["personal", "app-user"] as const)("%s credentials cannot prove an installation principal", async (credential) => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  f.forge.credential = credential;
  await expect(f.batch.land()).rejects.toThrow("verified machine principal");
  expect(f.calls.some((args) => isBatchMerge(args) || args[1] === "create")).toBe(false);
});

test.each([undefined, "other/fixture"])("an undeclared merger explains how to enable App routing before publication: %j", async (declared) => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  const batch = new MergeBatch(f.repo, f.batch.stateFile, async (cwd, args, env) => {
    if (args[0] !== "gh") return f.batch.run(cwd, args, env);
    if (args[1] === "api" && args[2] === "installation/repositories?per_page=100") {
      return { code: 1, output: "HTTP 403: private credential diagnostic" };
    }
    return { code: 0, output: await f.batch.gh(args.slice(1)) };
  }, undefined, async () => {});
  const previous = process.env.LLV_AGENT_FORGE_REPOSITORIES;
  if (declared === undefined) delete process.env.LLV_AGENT_FORGE_REPOSITORIES;
  else process.env.LLV_AGENT_FORGE_REPOSITORIES = declared;
  try {
    const built = await batch.build(`12@${head}`); await batch.gate();
    const refusal = await batch.land().catch(error => error as Error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("forge-app-repositories.json");
    expect((refusal as Error).message).toContain("running Delegatus state directory");
    expect((refusal as Error).message).toContain("JSON array of owner/name strings");
    expect((refusal as Error).message).toContain("launch a new merger");
    expect((refusal as Error).message).not.toMatch(/403|private credential diagnostic/);
    expect(f.calls.some(args => args[1] === "create" || isBatchMerge(args))).toBeFalse();
    expect(batch.read().published).toBeNull();
    expect(batch.read().mergeIntent).toBeUndefined();
    expect(git(f.repo, ["ls-remote", "origin", "refs/heads/main"]).split("\t")[0]).toBe(built.base);
  } finally {
    if (previous === undefined) delete process.env.LLV_AGENT_FORGE_REPOSITORIES;
    else process.env.LLV_AGENT_FORGE_REPOSITORIES = previous;
  }
});

test("unreadable forge credentials refuse landing without disclosing diagnostics", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  f.forge.unavailable = true;
  await expect(f.batch.land()).rejects.toThrow("personal or unverified credentials refused");
  expect(f.calls.some((args) => isBatchMerge(args) || args[1] === "create")).toBe(false);
});

test("a declared merger points to the App credential and installation when verification fails", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  const previous = process.env.LLV_AGENT_FORGE_REPOSITORIES;
  process.env.LLV_AGENT_FORGE_REPOSITORIES = "other/fixture,EXAMPLE/fixture";
  try {
    await f.batch.build(`12@${head}`); await f.batch.gate();
    f.forge.unavailable = true;
    const refusal = await f.batch.land().catch(error => error as Error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("encrypted App credential and repository installation");
    expect((refusal as Error).message).toContain("launch a new merger");
    expect((refusal as Error).message).not.toMatch(/add the repository|private credential diagnostic/);
    expect(f.calls.some(args => args[1] === "create" || isBatchMerge(args))).toBeFalse();
    expect(f.batch.read().published).toBeNull();
    expect(f.batch.read().mergeIntent).toBeUndefined();
    f.forge.unavailable = false;
    const landed = await f.batch.land();
    expect(landed.rows[0]!.status).toBe("merged");
  } finally {
    if (previous === undefined) delete process.env.LLV_AGENT_FORGE_REPOSITORIES;
    else process.env.LLV_AGENT_FORGE_REPOSITORIES = previous;
  }
});

test("forge credentials are checked again immediately before the merge", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "good");
  const gh = async (args: string[]): Promise<string> => {
    const result = await f.batch.gh(args);
    if (args[0] === "pr" && args[1] === "create") f.forge.credential = "personal";
    return result;
  };
  const batch = new MergeBatch(f.repo, f.batch.stateFile, f.batch.run, gh, async () => {});
  await batch.build(`12@${head}`); await batch.gate();
  await expect(batch.land()).rejects.toThrow("verified machine principal");
  expect(f.calls.filter((args) => args[0] === "api" && args[1] === "installation/repositories?per_page=100")).toHaveLength(4);
  expect(f.calls.some(isBatchMerge)).toBe(false);
  expect(batch.read().mergeIntent).toBeUndefined();
});

test("a personal attribution trailer makes only its PR the culprit", async () => {
  const f = landingFixture();
  const good12 = f.addPr(12, "a.txt", "healthy 12");
  f.addPr(13, "personal.txt", "rejected 13");
  const personalEmail = ["synthetic-person", "invalid.example"].join("@");
  git(f.repo, ["checkout", "topic-13"]);
  git(f.repo, ["commit", "--amend", "-m", `Feature 13\n\nCo-Authored-By: Fixture <${personalEmail}>`]);
  const personalHead = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "--force", "origin", `${personalHead}:refs/pull/13/head`, `${personalHead}:refs/heads/topic-13`]);
  f.views.get(13)!.headRefOid = personalHead;
  git(f.repo, ["checkout", "main"]);
  const good14 = f.addPr(14, "c.txt", "healthy 14");

  await f.batch.build(`12@${good12},13@${personalHead},14@${good14}`);
  await f.batch.gate();
  const state = await f.batch.land();

  expect(state.rows.map((row) => row.status)).toEqual(["merged", "culprit", "merged"]);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  for (const row of state.rows.filter((entry) => entry.status === "merged")) {
    expect(git(state.work, ["show", "-s", "--format=%B", row.commit])).not.toContain(personalEmail);
  }
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).toContain("a.txt");
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).toContain("c.txt");
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).not.toContain("personal.txt");
});

test("a hosted fingerprint notice stays diagnostic without a red reviewed-head check", async () => {
  const f = landingFixture("privacy-file");
  const value = "hosted-fingerprint-fixture-value";
  const badPath = `attack\nfile: a.txt:1 known_value\nprobe-${value}.txt`;
  const good = f.addPr(12, "a.txt", "healthy change");
  const bad = f.addPr(13, badPath, value);
  await f.batch.build(`12@${good},13@${bad}`);
  await f.batch.gate();
  await expect(f.batch.land()).rejects.toThrow("Cannot attribute red required checks");
  const state = f.batch.read();
  expect(state.rows.map((row) => row.status)).toEqual(["clean", "clean"]);
  expect(state.hostedAttribution?.at(-1)).toMatchObject({ check: "privacy", prs: [13], source: "privacy diagnostic" });
  expect(f.calls.some(args => isBatchMerge(args) || args[1] === "close")).toBeFalse();
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).not.toContain(badPath);
});

test.each(["candidate", "body"])("T5 refreshed %s privacy refusal prevents the next push and PR edit", async refused => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  let moved = false, checked = 0;
  const gh = async (args: string[]) => {
    if (!moved && args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      moved = true; f.seed("advance.txt", "main moved");
      return batchView(f, "SUCCESS", "BEHIND");
    }
    return f.batch.gh(args);
  };
  const run: CommandRunner = async (cwd, args, env) => {
    if (moved && args[3] === "scripts/privacy-publication-gate.ts") {
      checked++;
      if (args.includes(refused === "body" ? "--paths" : "--check-commits")) return { code: 1, output: "privacy refused" };
    }
    return f.batch.run(cwd, args, env);
  };
  await expect(restartBatch(f, gh, run).land()).rejects.toThrow("publication gate");
  const state = f.batch.read();
  expect(checked).toBe(refused === "body" ? 2 : 1);
  expect(state.gated!.carried).toHaveLength(1);
  expect(state.published).not.toBe(state.tip);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${state.branch}`]).split(/\s/)[0]).toBe(state.published!);
  expect(f.calls.filter(args => args[1] === "edit" || isBatchMerge(args))).toEqual([]);
});

test("the real main scanner publishes a healthy remainder with a stale branch hook", async () => {
  const scans: { code: number; output: string }[] = [];
  const f = landingFixture("attributed", undefined, (fixture) => {
    seedRealTrustedPrivacyFiles(fixture);
    return realBodyPrivacyRunner(scans);
  });
  f.addPr(12, "healthy.txt", "healthy remainder\n");
  git(f.repo, ["checkout", "topic-12"]);
  mkdirSync(join(f.repo, "scripts"), { recursive: true });
  writeFileSync(join(f.repo, "scripts/privacy-publication-gate.ts"), "export const stale = true;\n");
  git(f.repo, ["add", "scripts/privacy-publication-gate.ts"]);
  git(f.repo, ["commit", "--amend", "--no-edit"]);
  const movedHead = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "--force", "origin", `${movedHead}:refs/pull/12/head`, `${movedHead}:refs/heads/topic-12`]);
  f.views.get(12)!.headRefOid = movedHead;
  const rejected = f.addPr(13, "rejected.txt", "rejected change\n");
  f.views.get(13)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "FAILURE" }];
  mkdirSync(join(f.repo, ".githooks"));
  const hook = join(f.repo, ".githooks/pre-push");
  writeFileSync(hook, "#!/bin/sh\nwhile read local_ref local_sha remote_ref remote_sha; do\n  [ \"$remote_ref\" = refs/heads/main ] && exit 0\ndone\n[ \"${LLV_SKIP_HOOKS:-0}\" = 1 ]\n");
  chmodSync(hook, 0o755);
  git(f.repo, ["config", "core.hooksPath", join(f.repo, ".githooks")]);
  git(f.repo, ["checkout", "main"]);

  const built = await f.batch.build(`12@${movedHead},13@${rejected}`);
  // The shared hook must refuse from the actual batch worktree without the
  // trusted-scanner bypass; a dry run leaves the remote untouched.
  const staleHook = await commandRunner(built.work, ["git", "push", "--dry-run", "origin", `${built.tip}:refs/heads/${built.branch}`],
    { ...process.env, LLV_SKIP_HOOKS: "0" });
  expect(staleHook.code).toBe(1);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${built.branch}`])).toBe("");
  await f.batch.gate();
  const landed = await f.batch.land();

  expect(landed.rows.map((row) => row.status)).toEqual(["merged", "culprit"]);
  expect(scans).toHaveLength(2);
  for (const scan of scans) {
    expect(scan.code).toBe(0);
    expect(scan.output).toBe("PRIVACY GATE: PASS\n");
  }
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).toContain("scripts");
});

const workflow = (name: string) => `.github/workflows/${name}.yml`;

test("only active non-privacy runs for the carried head on the member's own branch are cancelled", () => {
  const head = "a".repeat(40), newer = "b".repeat(40), lane = { branch: "pipeline/task-0001", head };
  const run = (id: number, status: string, path: unknown, extra: Partial<WorkflowRun> = {}): WorkflowRun =>
    ({ id, status, path, head_sha: head, head_branch: lane.branch, ...extra });
  expect(laneRunsToCancel([
    run(1, "queued", workflow("bun-runtime")),
    run(2, "in_progress", workflow("platform-tests")),
    run(3, "waiting", `${workflow("macos-app")}@refs/pull/1/merge`),
    run(4, "pending", workflow("docker-image")),
    run(5, "requested", workflow("memory-selection")),
    run(1, "queued", workflow("bun-runtime")),
    // The merge boundary's checks, finished runs, other heads and branches stay.
    run(6, "queued", workflow("privacy-publication")),
    run(7, "in_progress", `${workflow("privacy-tracker-audit")}@refs/heads/main`),
    run(8, "completed", workflow("bun-runtime")),
    run(9, "queued", workflow("bun-runtime"), { head_sha: newer }),
    run(10, "queued", workflow("bun-runtime"), { head_branch: "pipeline/task-0002" }),
    // A run whose workflow or identity cannot be read is kept.
    run(11, "queued", undefined),
    run(12, "queued", "dynamic/pages/pages-build-deployment"),
    run(0, "queued", workflow("bun-runtime")),
    { ...run(13, "queued", workflow("bun-runtime")), id: "13" },
  ], lane)).toEqual([1, 2, 3, 4, 5]);
  expect(laneRunsToCancel([], lane)).toEqual([]);
});

test("publishing the batch cancels its members' lane runs before the batch PR opens", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "good"), b = f.addPr(13, "b.txt", "good");
  const runs = [
    { id: 101, status: "queued", path: workflow("bun-runtime"), head_sha: a, head_branch: "topic-12" },
    { id: 102, status: "in_progress", path: workflow("platform-tests"), head_sha: a, head_branch: "topic-12" },
    { id: 103, status: "queued", path: workflow("privacy-publication"), head_sha: a, head_branch: "topic-12" },
    { id: 104, status: "completed", path: workflow("docker-image"), head_sha: a, head_branch: "topic-12" },
    { id: 105, status: "queued", path: workflow("macos-app"), head_sha: b, head_branch: "topic-13" },
    { id: 106, status: "queued", path: workflow("linux-app"), head_sha: b, head_branch: "topic-13" },
    { id: 107, status: "queued", path: workflow("bun-runtime"), head_sha: a, head_branch: "topic-77" },
  ];
  f.workflowRuns.push(...runs.map(run => ({ ...run })));
  // One run finishes between the read and the cancel; the publication goes on.
  f.refusedCancels.add(106);
  await f.batch.build(`12@${a},13@${b}`);
  const state = await f.batch.land();

  expect(state.rows.map(row => row.status)).toEqual(["merged", "merged"]);
  const cancels = f.calls.filter(args => args[0] === "api" && args[1]?.endsWith("/cancel"));
  expect(cancels.map(args => args[1])).toEqual([101, 102, 105, 106].map(id => `repos/example/fixture/actions/runs/${id}/cancel`));
  const created = f.calls.findIndex(args => args[0] === "pr" && args[1] === "create");
  expect(created).toBeGreaterThan(f.calls.indexOf(cancels.at(-1)!));
  expect(f.workflowRuns.filter(run => run.status !== "completed" || run.conclusion === "cancelled")
    .map(run => [run.id, run.conclusion ?? run.status])).toEqual([[101, "cancelled"], [102, "cancelled"], [103, "queued"], [105, "cancelled"], [106, "queued"], [107, "queued"]]);
  expect(state.laneRunCancellations).toHaveLength(1);
  expect(state.laneRunCancellations![0]!.tip).toBe(state.published!);
  expect(state.laneRunCancellations![0]!.lanes).toEqual([
    { number: 12, head: a, cancelled: [101, 102], notCancelled: [] },
    { number: 13, head: b, cancelled: [105], notCancelled: [106] },
  ]);
  expect(report(state)).toContain(`Lane runs cancelled at publication of ${state.published}:\n- #12@${a}: 2 cancelled\n- #13@${b}: 1 cancelled, 1 not cancelled (106)`);
});

test("lane runs that cannot be read never stop the batch publication", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "good");
  f.workflowRuns.push({ id: 201, status: "queued", path: workflow("bun-runtime"), head_sha: a, head_branch: "topic-12" });
  f.setUnreadableRuns(true);
  await f.batch.build(`12@${a}`);
  const state = await f.batch.land();

  expect(state.rows.map(row => row.status)).toEqual(["merged"]);
  expect(f.calls.some(args => args[1]?.endsWith("/cancel"))).toBeFalse();
  expect(f.workflowRuns[0]!.status).toBe("queued");
  expect(state.laneRunCancellations![0]!.lanes).toEqual([{ number: 12, head: a, cancelled: [], notCancelled: [], unread: true }]);
  expect(report(state)).toContain(`- #12@${a}: runs could not be read`);
});
