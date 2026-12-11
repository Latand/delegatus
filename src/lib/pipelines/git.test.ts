import { fixtureForgeAccount, fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { cpuPriorityFromEnv } from "../runtime/cpuPriority";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { CONTROLLER_ARTIFACT_GIT_PATHS, CONTROLLER_ARTIFACT_PATHSPECS } from "./controllerArtifacts";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";

import { provisioningStripe, tryProvisioningLock, type ProvisioningGrant } from "./provisionCheckoutCustody";
import { readWorktreeProvenance } from "./worktreeProvenance";
import { commitPipelineStage, currentPipelineRemoteBranchHead, isPublicationPreparationInvocation, mapReplayPatchLocation, pipelinePublicationHookEnv, pipelineWorktreeChanges, provisionPipelineWorktree, provisionPipelineWorktreeAsync, realProvisionExec, resolveDeliveryRemote, resolvePipelineBaseAsync, publishPipelineBranch, reconcilePipelinePublication, reconcilePipelineStageHead, resetPipelineStage, resolvePipelineBase, synchronizePipelineRetryHead, verifyProvisioningCheckoutReceipt, type ProvisionCheckoutCustody } from "./git";
import { appendGitConfigOverride } from "@/lib/git/commandConfig";
import { FORGE_APP_REPOSITORIES_FILE } from "@/lib/git/agentForgeCredentials";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import type { Pipeline } from "./types";
import { createPipelineWithDelivery, findPipelineRecord, savePipelines, takeoverPipelineDelivery, withPipelineMutation } from "./store";
import { realExec, type ExecPort } from "@/lib/workflows/provision";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { shortId } from "@/lib/shortIds";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { PUBLICATION_PACK_MARGIN_MS, PUBLICATION_TRANSPORT_HOOK_MS, publicationPushBudgetMs } from "./gateBudget";
import { recoverablePublication } from "./publicationHistory";
import { admissionLockWait } from "../../../scripts/cpu-admission-lock";
import { PUBLICATION_TRANSPORT_MS, installedPrivacyAdmission, publicationCheckBinding, writePublicationCheckReceipt, type PublicationPrivacySlot } from "../git/publicationCheckReceipt";
import { gateAdmissionInterpreter } from "../runtime/gateAdmissionLauncher";
import { PUBLICATION_LAUNCH_PROOF_ENV, publicationLaunchDigest } from "../runtime/cpuAdmission";

test("compiled publication preparation recognizes only the resolved canonical entry invocation", () => {
  const cwd = "/app";
  const prepare = ["/app/scripts/local-gate.ts", "pre-push", "--publication-prepare"];
  expect(isPublicationPreparationInvocation("bun", prepare, cwd)).toBe(true);
  expect(isPublicationPreparationInvocation("bun-container", prepare, cwd)).toBe(true);
  expect(isPublicationPreparationInvocation(process.execPath, prepare, cwd)).toBe(true);
  expect(isPublicationPreparationInvocation("bun", ["scripts/local-gate.ts", "pre-push", "--publication-prepare"], cwd)).toBe(true);
  expect(isPublicationPreparationInvocation("bun", ["install", "--frozen-lockfile"], cwd)).toBe(false);
  expect(isPublicationPreparationInvocation("bun", ["/app/scripts/local-gate.ts", "pre-push"], cwd)).toBe(false);
  expect(isPublicationPreparationInvocation("bun", [...prepare, "unexpected"], cwd)).toBe(false);
});

test("un-pinned publication workers share machine Bun, uv and Go caches after HOME isolation", () => {
  const machine: NodeJS.ProcessEnv = { NODE_ENV: "test", HOME: "/machine/home", XDG_CACHE_HOME: "/machine/cache", GOPATH: "/machine/go" };
  const first = pipelinePublicationHookEnv(machine), second = pipelinePublicationHookEnv(machine);
  expect(first).toMatchObject({ BUN_INSTALL_CACHE_DIR: "/machine/home/.bun/install/cache", UV_CACHE_DIR: "/machine/cache/uv",
    GOMODCACHE: "/machine/go/pkg/mod" });
  expect(second).toEqual(first);
  const explicit = pipelinePublicationHookEnv({ ...machine, BUN_INSTALL_CACHE_DIR: "/shared/bun", UV_CACHE_DIR: "/shared/uv", GOMODCACHE: "/shared/go" });
  expect(explicit).toMatchObject({ BUN_INSTALL_CACHE_DIR: "/shared/bun", UV_CACHE_DIR: "/shared/uv", GOMODCACHE: "/shared/go" });
});

test("canonical hook selection appends after scoped App credential configuration", () => {
  const env: Record<string, string | undefined> = { GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "!fixture-app-credential-helper",
    GIT_CONFIG_KEY_2: "credential.useHttpPath", GIT_CONFIG_VALUE_2: "true" };
  expect(appendGitConfigOverride(env, "core.hooksPath", "/app/.githooks")).toBe(true);
  expect(env).toEqual({ GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "!fixture-app-credential-helper",
    GIT_CONFIG_KEY_2: "credential.useHttpPath", GIT_CONFIG_VALUE_2: "true",
    GIT_CONFIG_KEY_3: "core.hooksPath", GIT_CONFIG_VALUE_3: "/app/.githooks" });
  expect(appendGitConfigOverride({ GIT_CONFIG_COUNT: "65" }, "core.hooksPath", "/app/.githooks")).toBe(false);
});

test("delivery remote resolution distinguishes absence, read failures and relative push aliases", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-remote-"));
  try {
    await git(root, "init", "-q", "-b", "main");
    expect(await resolveDeliveryRemote(root, undefined, realExec)).toMatchObject({ ok: true, remote: "" });
    expect(await resolveDeliveryRemote(root, "https://example.invalid/project.git", realExec, { allowLiteral: true }))
      .toMatchObject({ ok: true, remote: "https://example.invalid/project.git" });
    expect(await resolveDeliveryRemote(root, "https://example.invalid/project.git", realExec))
      .toMatchObject({ ok: true, remote: "" });
    await git(root, "remote", "add", "origin", "../fetch.git");
    await git(root, "remote", "set-url", "--push", "origin", "../push.git");
    expect(await resolveDeliveryRemote(root, undefined, realExec)).toMatchObject({ ok: true, remote: path.resolve(root, "../push.git") });
    for (const code of [128, null]) {
      expect(await resolveDeliveryRemote(root, undefined, () => ({ code, stdout: "", stderr: "read failed" })))
        .toMatchObject({ ok: false, status: 409, error: expect.stringContaining("retry") });
    }
    for (const remote of ["-invalid", "a\nb", "a\0b"]) {
      expect(await resolveDeliveryRemote(root, remote, realExec)).toMatchObject({ ok: false, status: 400 });
      expect(await resolveDeliveryRemote(root, "origin", () => ({ code: 0, stdout: remote, stderr: "" })))
        .toMatchObject({ ok: false, status: 400 });
    }
    for (const remote of [null, 17, {}]) {
      expect(await resolveDeliveryRemote(root, remote as unknown as string, realExec, { allowLiteral: true }))
        .toMatchObject({ ok: false, status: 400 });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a literal delivery remote that this checkout's URL rewrites send to another repository is refused", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-rewrite-"));
  try {
    const checkout = path.join(root, "checkout");
    const other = path.join(root, "other.git");
    await git(root, "init", "-q", "--bare", other);
    await git(root, "init", "-q", "-b", "main", checkout);
    const fork = "https://github.com/contributor/project.git";
    expect(await resolveDeliveryRemote(checkout, fork, realExec, { allowLiteral: true })).toMatchObject({ ok: true, remote: fork });
    /* A rewrite that keeps the repository (https to ssh) is the same delivery. */
    await git(checkout, "config", "url.ssh://github.com/.insteadOf", "https://github.com/");
    expect(await resolveDeliveryRemote(checkout, fork, realExec, { allowLiteral: true })).toMatchObject({ ok: true, remote: fork });
    await git(checkout, "config", "--unset", "url.ssh://github.com/.insteadOf");
    for (const key of ["pushInsteadOf", "insteadOf"]) {
      await git(checkout, "config", `url.${other}.${key}`, fork);
      const refused = await resolveDeliveryRemote(checkout, fork, realExec, { allowLiteral: true });
      expect(refused).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("to another repository") });
      await git(checkout, "config", "--unset", `url.${other}.${key}`);
    }
    /* The probe remote is never written, and a configured remote of its name does not hide a rewrite. */
    await git(checkout, "remote", "add", "delegatus-literal-probe", fork);
    await git(checkout, "config", `url.${other}.pushInsteadOf`, fork);
    expect(await resolveDeliveryRemote(checkout, fork, realExec, { allowLiteral: true })).toMatchObject({ ok: false, status: 400 });
    expect((await git(checkout, "remote")).split("\n")).toEqual(["delegatus-literal-probe"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an unpinned base without origin resolves local main without fetching", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-base-"));
  try {
    await git(root, "init", "-q", "-b", "main");
    await git(root, "config", "user.name", "Fixture");
    await git(root, "config", "user.email", ["noreply", "example.invalid"].join("@"));
    await git(root, "-c", "user.name=Fixture", "-c", "user.email=" + ["noreply", "example.invalid"].join("@"), "commit", "-q", "--allow-empty", "-m", "base");
    const head = await git(root, "rev-parse", "HEAD");
    const calls: string[] = [];
    const result = await resolvePipelineBaseAsync(root, {}, (command, args, cwd, signal, options) => {
      calls.push([command, ...args].join(" "));
      return realProvisionExec(command, args, cwd, signal, options);
    });
    expect(result).toEqual({ ok: true, baseBranch: "main", baseRef: head });
    expect(calls.some(call => call.includes(" fetch "))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function publicationChildReachedCloseBarrier(markerExists: boolean, commandFinished: boolean): boolean {
  return markerExists && !commandFinished;
}

test("lane-close barrier rejects a publication marker from an expired probe", () => {
  expect(publicationChildReachedCloseBarrier(true, true)).toBe(false);
});

test.each(["probe", "push-reply"] as const)("closing a lane during a real publication %s fences its outcome", async (phase) => {
  const box = await publishSandbox();
  const { patchPipeline, defaultPipelinePorts } = await import("./engine");
  const { registerPipelineTick } = await import("./controllerSignal");
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const bin = path.join(box.root, "bin"); fs.mkdirSync(bin);
  const enteredPath = path.join(box.root, "publish-entered");
  const releasedPath = path.join(box.root, "publish-released");
  const gitBinary = Bun.which("git", { PATH: process.env.PATH });
  if (!gitBinary) throw new Error("git is unavailable on the sanitized PATH");
  fs.writeFileSync(path.join(bin, "git"), phase === "probe"
    ? '#!/bin/sh\nif [ "$1" = "ls-remote" ]; then touch "$PUBLISH_ENTERED"; while [ ! -f "$PUBLISH_RELEASED" ]; do sleep 0.01; done; fi\nexec "$PUBLISH_GIT" "$@"\n'
    : '#!/bin/sh\nif [ "$1" = "push" ]; then "$PUBLISH_GIT" "$@" || exit $?; touch "$PUBLISH_ENTERED"; while [ ! -f "$PUBLISH_RELEASED" ]; do sleep 0.01; done; exit 0; fi\nexec "$PUBLISH_GIT" "$@"\n', { mode: 0o700 });
  const restoreTick = registerPipelineTick(async () => {});
  let publicationCommandFinished = false;
  const exec: ExecPort = async (command, args, cwd, env, options) => {
    const resultPromise = realExec(command, args, cwd, command === "git" ? {
      ...env,
      PATH: `${bin}:${env?.PATH ?? process.env.PATH ?? ""}`,
      PUBLISH_ENTERED: enteredPath,
      PUBLISH_RELEASED: releasedPath,
      PUBLISH_GIT: gitBinary,
    } : env, options);
    if (command === "git" && args[0] === (phase === "probe" ? "ls-remote" : "push")) {
      void Promise.resolve(resultPromise).then(() => { publicationCommandFinished = true; }, () => { publicationCommandFinished = true; });
      while (!fs.existsSync(enteredPath) && !publicationCommandFinished) await Bun.sleep(5);
      if (fs.existsSync(enteredPath)) entered.resolve();
    }
    return resultPromise;
  };
  let pending: ReturnType<typeof publishPipelineBranch> | undefined;
  try {
    const head = await box.commit("accepted.txt", "accepted\n");
    pending = publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(await Promise.race([entered.promise.then(() => true), pending.then(() => false)])).toBe(true);
    // The marker alone is insufficient: an expired probe may create it as it
    // exits. The child must still be live when the lane-close barrier begins.
    expect(publicationChildReachedCloseBarrier(fs.existsSync(enteredPath), publicationCommandFinished)).toBe(true);
    const ports = { ...defaultPipelinePorts(), stopStageAgent: async () => ({ outcome: "not-running" as const }), paneAgentAlive: async () => false, stageHostResident: async () => false };
    expect((await patchPipeline(box.subject.id, { action: "close" }, ports)).error).toBeUndefined();
    fs.writeFileSync(releasedPath, "");
    expect(await pending).toMatchObject(phase === "probe" ? { ok: false, error: expect.stringContaining("superseded") }
      : { ok: true, remote: "unreachable", uncertain: true, detail: expect.stringContaining("superseded") });
    expect(findPipelineRecord(box.subject.id)!.state).toBe("closed");
    expect(findPipelineRecord(box.subject.id)!.publishedCommit).not.toBe(head);
    const remote = await realExec("git", ["show-ref", "--verify", `refs/heads/${box.subject.branch}`], box.origin);
    if (phase === "probe") expect(remote.code).not.toBe(0);
    else {
      expect(remote.code).toBe(0);
      expect(remote.stdout).toContain(head);
      expect(findPipelineRecord(box.subject.id)!.delivery!.operation!.state).toBe("running");
      expect(findPipelineRecord(box.subject.id)!.delivery!.journal.at(-1)!.reason).toContain("reconcile");
    }
  } finally {
    fs.writeFileSync(releasedPath, "");
    try { await pending; }
    finally {
      restoreTick(); fs.rmSync(box.root, { recursive: true, force: true });
    }
  }
}, 30_000);

let previousState: string | undefined;
let previousGitConfig: Record<string, string> = {};
let publicationState: string;
beforeEach(() => {
  closeAgentRegistryForTests();
  previousGitConfig = {};
  for (const key of Object.keys(process.env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) {
      previousGitConfig[key] = process.env[key]!;
      delete process.env[key];
    }
  }
  previousState = process.env.LLV_STATE_DIR;
  publicationState = fs.mkdtempSync(path.join(os.tmpdir(), "llv-git-state-"));
  process.env.LLV_STATE_DIR = publicationState;
  seedForgeCommitAccount();
});
afterEach(() => {
  closeAgentRegistryForTests();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  Object.assign(process.env, previousGitConfig);
  fs.rmSync(publicationState, { recursive: true, force: true });
});

function pipeline(): Pipeline {
  const subject: Pipeline = {
    id: "12345678", task: "task", taskIds: [], project: "viewer", repoDir: "/repo", worktreeDir: "/repo-pipeline-12345678",
    branch: "pipeline/task-12345678", baseBranch: "", baseRef: "", lastPassedCommit: "base",
    stages: [{ id: "build", kind: "run", prompt: "build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    runs: [{ stageId: "build", attempts: [] }], cursor: null, state: "running", pausedState: null, stateDetail: null,
    srcPath: null, srcConversationId: null, createdAt: "now", closedAt: null,
  };
  subject.delivery = { target: { repository: "repo-fixture", remote: "origin", branch: `refs/heads/${subject.branch}` },
    disposition: "owner", publish: "enabled", active: true, ownerId: subject.id, epoch: 1, journal: [] };
  if (!findPipelineRecord(subject.id)) savePipelines([subject]);
  return subject;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env: Partial<NodeJS.ProcessEnv> = {};
  for (const key of ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]) env[key] = undefined;
  for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) env[key] = undefined;
  const result = await realExec("git", args, cwd, env);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

async function interruptedCheckoutCustody(repo: string): Promise<ProvisionCheckoutCustody> {
  return { commonDir: await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), addAdmitted: true,
    checkpointAlternative: async () => {}, prepareInterruptedIndexRepair: async () => {}, verify: async () => {} };
}

test("another lane checks out the same repository while the first prepares its hook dependencies", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provision-peer-"));
  const repo = path.join(root, "repo");
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const runs: Promise<unknown>[] = [];
  try {
    fs.mkdirSync(repo);
    await git(repo, "init", "-b", "main");
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "provision-fixture" }));
    await git(repo, "add", "package.json");
    expect((await realExec("git", ["commit", "-m", "Seed fixture"], repo, controllerCommitIdentityEnv())).code).toBe(0);
    const baseRef = await git(repo, "rev-parse", "HEAD");
    const run = async (id: string, stall: boolean) => {
      const lane = { ...pipeline(), id, delivery: undefined, publication: "internal" as const,
        repoDir: repo, worktreeDir: path.join(root, id), baseBranch: "main", branch: "pipeline/" + id, baseRef };
      const grants: ProvisioningGrant[] = [];
      const signal = new AbortController().signal;
      try {
        const checkout = await tryProvisioningLock(root, "checkout", provisioningStripe(lane.worktreeDir), false, signal, grant => grants.push(grant));
        const repository = await tryProvisioningLock(root, "repo", provisioningStripe(repo), false, signal, grant => grants.push(grant));
        if (!checkout || !repository) throw new Error("second checkout could not take its turns");
        return await provisionPipelineWorktreeAsync(lane, async (command, args, cwd, signal, options) => {
          if (stall && command === "git" && args[0] === "check-ignore" && cwd === lane.worktreeDir) {
            entered.resolve();
            await finish.promise;
          }
          return realProvisionExec(command, args, cwd, signal, options);
        }, signal, repository.close);
      } finally { for (const grant of grants) grant.close(); }
    };
    const first = run("aabbcc01", true); runs.push(first);
    await Promise.race([entered.promise, first.then(() => { throw new Error("first lane missed dependency setup"); })]);
    const second = run("aabbcc02", false); runs.push(second);
    const outcome = await second;
    expect(outcome).toMatchObject({ ok: true, sha: baseRef });
    expect(await git(path.join(root, "aabbcc02"), "rev-parse", "HEAD")).toBe(baseRef);
    finish.resolve();
    expect(await first).toMatchObject({ ok: true, sha: baseRef });
  } finally {
    finish.resolve(); await Promise.allSettled(runs);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function isolatedIdentityRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-identity-"));
  const home = path.join(root, "home");
  const xdg = path.join(root, "xdg");
  const repo = path.join(root, "repo");
  for (const directory of [home, xdg, repo]) fs.mkdirSync(directory);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:AUTHOR_|COMMITTER_|CONFIG_|ALTERNATE_OBJECT_DIRECTORIES$|OBJECT_DIRECTORY$|DIR$|WORK_TREE$|IMPLICIT_WORK_TREE$|GRAFT_FILE$|INDEX_FILE$|NO_REPLACE_OBJECTS$|REPLACE_REF_BASE$|PREFIX$|SHALLOW_FILE$|COMMON_DIR$)/.test(key)) delete env[key];
  }
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") });
  const exec: ExecPort = (command, args, cwd, overrides, options) => {
    const result = spawnSync(command, args, { cwd, env: { ...env, ...overrides }, encoding: options?.stdoutEncoding ?? "utf8" });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr || result.error?.message || "" };
  };
  const run = async (...args: string[]) => {
    const result = (await exec("git", args, repo));
    if (result.code !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  (await run("init", "--initial-branch=main"));
  fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(repo, "source.ts"), "export const value = 1;\n");
  // These cases exercise a repository with checked-in privacy checks,
  // independent of its checkout name.
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.writeFileSync(path.join(repo, "scripts/privacy-known-value-fingerprints.json"), "{}");
  (await run("add", "source.ts", "package.json", "scripts"));
  (await run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "initial"));
  return { root, repo, env, exec, run };
}

test.each(["deletion", "modification", "normal"] as const)("passed stage settlement handles %s while leaving ignored files alone", async (change) => {
  const box = await isolatedIdentityRepo();
  try {
    fs.mkdirSync(path.join(box.repo, ".artifacts"));
    const tracked = ".artifacts/brief.md";
    fs.writeFileSync(path.join(box.repo, tracked), "tracked brief\n");
    await box.run("add", tracked);
    await box.run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "tracked brief");
    fs.writeFileSync(path.join(box.repo, ".gitignore"), ".artifacts/\n");
    await box.run("add", ".gitignore");
    await box.run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "ignore artifacts");
    const subject = pipeline();
    subject.repoDir = subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const ignored = path.join(box.repo, ".artifacts/untracked.md");
    fs.writeFileSync(ignored, "ignored draft\n");
    if (change === "deletion") fs.unlinkSync(path.join(box.repo, tracked));
    else if (change === "modification") fs.writeFileSync(path.join(box.repo, tracked), "updated brief\n");
    else fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    // New eligible files still join the settlement commit, with literal names.
    fs.writeFileSync(path.join(box.repo, "new[1].md"), "new output\n");
    const result = await commitPipelineStage(subject, "build", true, box.exec);
    expect(result).toMatchObject({ ok: true });
    const expected = change === "normal" ? "A\tnew[1].md\nM\tsource.ts"
      : `${change === "deletion" ? "D" : "M"}\t${tracked}\nA\tnew[1].md`;
    expect(await box.run("diff", "--name-status", subject.baseRef, "HEAD")).toBe(expected);
    expect(await box.run("ls-files", ".artifacts/untracked.md")).toBe("");
    expect(fs.readFileSync(ignored, "utf8")).toBe("ignored draft\n");
    expect(await box.run("status", "--porcelain")).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["listing", "newly ignored"] as const)("passed stage settlement preserves work on a %s untracked path refusal", async (refusal) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline();
    subject.repoDir = subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "new.md"), "stage output\n");
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      const result = await box.exec(command, args, cwd, env, options);
      if (args[0] === "ls-files" && args.includes("--others")) {
        if (refusal === "listing") return { code: 1, stdout: "", stderr: "index read refused" };
        // The ignore policy changes after discovery; Git must still refuse it.
        fs.writeFileSync(path.join(box.repo, ".git/info/exclude"), "new.md\n");
      }
      return result;
    };
    const result = await commitPipelineStage(subject, "build", true, exec);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("settlement unexpectedly committed");
    expect(result.error).toStartWith("staging the passed stage:");
    expect(result.error).toContain("new.md");
    expect(result.commitRefusal).toBeUndefined();
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.baseRef);
    expect(await box.run("ls-files", "new.md")).toBe("");
    expect(fs.readFileSync(path.join(box.repo, "new.md"), "utf8")).toBe("stage output\n");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("a real stale dirty checkout provisions from the freshly fetched origin/main tip", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-base-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const source = path.join(root, "source");
  try {
    fs.mkdirSync(seed);
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(seed, "init", "--initial-branch=main"));
    (await git(seed, "config", "user.email", "pipeline-test@example.com"));
    (await git(seed, "config", "user.name", "Pipeline Test"));
    (await git(seed, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(seed, "tracked.txt"), "old\n");
    (await git(seed, "add", "tracked.txt"));
    (await git(seed, "commit", "-m", "old base"));
    (await git(seed, "remote", "add", "origin", origin));
    (await git(seed, "push", "-u", "origin", "main"));
    (await git(root, "clone", origin, source));
    const staleHead = (await git(source, "rev-parse", "HEAD"));

    fs.writeFileSync(path.join(seed, "tracked.txt"), "new\n");
    (await git(seed, "commit", "-am", "advance main"));
    (await git(seed, "push", "origin", "main"));
    const currentMain = (await git(seed, "rev-parse", "HEAD"));
    fs.writeFileSync(path.join(source, "dirty.txt"), "preserve me\n");

    const subject = pipeline();
    subject.repoDir = source;
    subject.worktreeDir = path.join(root, "source-pipeline-12345678");
    const resolved = (await resolvePipelineBase(source, {}, realExec));
    expect(resolved).toEqual({ ok: true, baseBranch: "main", baseRef: currentMain });
    if (!resolved.ok) throw new Error(resolved.error);
    subject.baseBranch = resolved.baseBranch;
    subject.baseRef = resolved.baseRef;
    subject.lastPassedCommit = resolved.baseRef;

    expect((await provisionPipelineWorktree(subject, realExec))).toEqual({ ok: true, sha: currentMain, baseBranch: "main" });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(currentMain);
    // The worktree sweep's proof that Delegatus made this checkout.
    expect(readWorktreeProvenance(subject.worktreeDir, { commonDir: path.join(source, ".git") })).toMatchObject({ creator: "pipeline", id: subject.id });
    expect((await git(source, "rev-parse", "HEAD"))).toBe(staleHead);
    expect((await git(source, "status", "--porcelain"))).toBe("?? dirty.txt");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const advanceRemote of [false, true]) {
  test(`a held PR branch provisions on the lane branch and publishes only to the delivery ref (stale local: ${advanceRemote})`, async () => {
    const box = (await isolatedIdentityRepo());
    const { root, repo } = box;
    const origin = path.join(root, "origin.git");
    const builder = path.join(root, "builder with spaces");
    const deliveryBranch = "feature/held-pr";
    try {
      (await git(repo, "config", "user.name", "Fixture"));
      (await git(repo, "config", "user.email", fixtureNoreply));
      (await git(repo, "config", "commit.gpgSign", "false"));
      (await git(root, "init", "--bare", "--initial-branch=main", origin));
      (await git(repo, "remote", "add", "origin", origin));
      (await git(repo, "push", "origin", "main"));
      (await git(repo, "worktree", "add", "-b", deliveryBranch, builder));
      fs.writeFileSync(path.join(builder, "pr.txt"), "existing PR work\n");
      (await git(builder, "add", "pr.txt"));
      (await git(builder, "commit", "-m", "existing PR work"));
      (await git(builder, "push", "origin", deliveryBranch));
      const base = (await git(builder, "rev-parse", "HEAD"));
      const writer = path.join(root, "writer");
      (await git(root, "clone", origin, writer));
      (await git(writer, "config", "user.name", "Fixture"));
      (await git(writer, "config", "user.email", "noreply"));
      (await git(writer, "config", "commit.gpgSign", "false"));
      (await git(writer, "checkout", deliveryBranch));
      if (advanceRemote) {
        (await git(writer, "commit", "--allow-empty", "-m", "newer remote work"));
        (await git(writer, "push", "origin", deliveryBranch));
      }
      const current = (await git(writer, "rev-parse", "HEAD"));
      fs.writeFileSync(path.join(builder, "pr.txt"), "uncommitted builder work\n");
      fs.writeFileSync(path.join(builder, "keep.txt"), "untracked builder work\n");
      const status = (await git(builder, "status", "--porcelain"));
      const subject = { ...pipeline(), repoDir: repo, worktreeDir: path.join(root, "repo-pipeline-12345678"),
        baseBranch: deliveryBranch, baseRef: base, lastPassedCommit: base };
      subject.delivery!.target.branch = `refs/heads/${deliveryBranch}`;
      savePipelines([subject]);

      expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toEqual({ ok: true, sha: current, baseBranch: deliveryBranch });
      expect((await git(subject.worktreeDir, "branch", "--show-current"))).toBe(subject.branch);
      expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: current });
      fs.writeFileSync(path.join(subject.worktreeDir, "stage.txt"), "accepted work\n");
      (await git(subject.worktreeDir, "add", "stage.txt"));
      (await git(subject.worktreeDir, "commit", "-m", "accepted stage"));
      const accepted = (await git(subject.worktreeDir, "rev-parse", "HEAD"));
      expect(await publishPipelineBranch(subject, realExec, { acceptedSha: accepted })).toMatchObject({ ok: true, sha: accepted, remote: "published" });
      expect((await git(repo, "ls-remote", "--heads", "origin", subject.delivery!.target.branch)).split(/\s+/)[0]).toBe(accepted);
      expect((await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${subject.branch}`))).toBe("");
      // The remote can advance after publication's head probe and before push.
      (await git(writer, "fetch", "origin", deliveryBranch));
      (await git(writer, "merge", "--ff-only", "FETCH_HEAD"));
      (await git(writer, "commit", "--allow-empty", "-m", "concurrent remote work"));
      const remoteNext = (await git(writer, "rev-parse", "HEAD"));
      (await git(subject.worktreeDir, "commit", "--allow-empty", "-m", "next accepted stage"));
      const localNext = (await git(subject.worktreeDir, "rev-parse", "HEAD"));
      let raced = false;
      const racing: ExecPort = async (command, args, cwd, env, options) => {
        if (command === "git" && args[0] === "push") {
          raced = true;
          (await git(writer, "push", "origin", deliveryBranch));
        }
        return (await realExec(command, args, cwd, env, options));
      };
      const refused = await publishPipelineBranch(subject, racing, { acceptedSha: localNext });
      expect(raced).toBe(true);
      expect(refused.ok).toBe(false);
      expect((await git(repo, "ls-remote", "--heads", "origin", subject.delivery!.target.branch)).split(/\s+/)[0]).toBe(remoteNext);
      expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(localNext);
      expect((await git(builder, "branch", "--show-current"))).toBe(deliveryBranch);
      expect((await git(builder, "rev-parse", "HEAD"))).toBe(base);
      expect((await git(builder, "status", "--porcelain"))).toBe(status);
      expect(fs.readFileSync(path.join(builder, "pr.txt"), "utf8")).toBe("uncommitted builder work\n");
      expect(fs.readFileSync(path.join(builder, "keep.txt"), "utf8")).toBe("untracked builder work\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

for (const held of [false, true]) {
  test(`a successor preserves a closed lane's unpublished delivery tip and starts at the published head (held: ${held})`, async () => {
    const { root, repo } = (await isolatedIdentityRepo());
    try {
      (await git(repo, "config", "user.name", "Fixture"));
      (await git(repo, "config", "user.email", fixtureNoreply));
      (await git(repo, "config", "commit.gpgSign", "false"));
      const origin = path.join(root, "origin.git");
      (await git(root, "init", "--bare", "--initial-branch=main", origin));
      (await git(repo, "remote", "add", "origin", origin));
      (await git(repo, "push", "origin", "main"));
      const published = (await git(repo, "rev-parse", "HEAD"));
      const deliveryBranch = "feature/successor";
      const closedDir = path.join(root, "repo-pipeline-12345678");
      (await git(repo, "worktree", "add", "-b", deliveryBranch, closedDir));
      (await git(closedDir, "push", "origin", deliveryBranch));
      fs.writeFileSync(path.join(closedDir, "unpublished.txt"), "closed lane work\n");
      (await git(closedDir, "add", "unpublished.txt"));
      (await git(closedDir, "commit", "-m", "unpublished closed lane work"));
      const unpublished = (await git(closedDir, "rev-parse", "HEAD"));
      const predecessor = { ...pipeline(), state: "closed" as const, closedAt: "now",
        repoDir: repo, worktreeDir: closedDir };
      predecessor.delivery!.active = false;
      predecessor.delivery!.publish = "disabled";
      predecessor.delivery!.target.branch = `refs/heads/${deliveryBranch}`;
      savePipelines([predecessor]);
      if (!held) (await git(repo, "worktree", "remove", closedDir));
      const successor = { ...pipeline(), id: "87654321", task: "successor", branch: "pipeline/successor-87654321",
        repoDir: repo, worktreeDir: path.join(root, "repo-pipeline-87654321"), baseBranch: "main", baseRef: published };
      await createPipelineWithDelivery(successor, predecessor.delivery!.target);

      const result = await provisionPipelineWorktreeAsync(successor, realProvisionExec);
      expect(result).toMatchObject({ ok: true, sha: published,
        preservedLocalRef: { sha: unpublished, unpublishedCommits: 1 } });
      if (!result.ok || !result.preservedLocalRef) throw new Error("expected preservation evidence");
      expect(result.preservedLocalRef.ref).toStartWith("refs/backup/provision-unpublished/");
      expect((await git(repo, "rev-parse", result.preservedLocalRef.ref))).toBe(unpublished);
      expect((await git(repo, "rev-parse", deliveryBranch))).toBe(unpublished);
      if (held) expect((await git(closedDir, "rev-parse", "HEAD"))).toBe(unpublished);
      expect((await git(successor.worktreeDir, "rev-parse", "HEAD"))).toBe(published);
      expect(fs.existsSync(path.join(successor.worktreeDir, "unpublished.txt"))).toBe(false);
      (await git(successor.worktreeDir, "commit", "--allow-empty", "-m", "successor work"));
      const accepted = (await git(successor.worktreeDir, "rev-parse", "HEAD"));
      expect(await publishPipelineBranch(successor, realExec, { acceptedSha: accepted })).toMatchObject({ ok: true });
      expect((await realExec("git", ["merge-base", "--is-ancestor", unpublished, accepted], repo)).code).toBe(1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

async function deliveryProvisionFixture() {
  const box = (await isolatedIdentityRepo());
  (await git(box.repo, "config", "user.name", "Fixture"));
  (await git(box.repo, "config", "user.email", "noreply"));
  (await git(box.repo, "config", "commit.gpgSign", "false"));
  const origin = path.join(box.root, "origin.git");
  (await git(box.root, "init", "--bare", "--initial-branch=main", origin));
  (await git(box.repo, "remote", "add", "origin", origin));
  (await git(box.repo, "push", "origin", "main"));
  const subject = { ...pipeline(), repoDir: box.repo, worktreeDir: path.join(box.root, "repo-pipeline-12345678"),
    baseBranch: "main", baseRef: (await git(box.repo, "rev-parse", "HEAD")) };
  subject.delivery!.target.branch = "refs/heads/feature/resume";
  (await git(box.repo, "worktree", "add", "-b", "feature/resume", subject.worktreeDir));
  (await git(subject.worktreeDir, "push", "origin", "feature/resume"));
  (await git(subject.worktreeDir, "commit", "--allow-empty", "-m", "unpublished work"));
  const local = (await git(subject.worktreeDir, "rev-parse", "HEAD"));
  (await git(box.repo, "worktree", "remove", subject.worktreeDir));
  return { ...box, subject, local };
}

test("the same owner and epoch resumes its in-flight local publication after losing the checkout", async () => {
  const { root, repo, subject, local } = (await deliveryProvisionFixture());
  try {
    subject.delivery!.operation = { id: "own-publication", epoch: 1, sha: local, state: "pending" };
    savePipelines([subject]);
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toEqual({ ok: true, sha: local, baseBranch: "main" });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(local);
    expect((await git(repo, "for-each-ref", "--format=%(refname)", "refs/backup/provision-unpublished"))).toBe("");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an explicit baseRef pin wins over both the published delivery head and local leftovers", async () => {
  const box = (await deliveryProvisionFixture());
  try {
    (await git(box.repo, "push", "origin", "feature/resume"));
    const leftover = (await git(box.repo, "commit-tree", `${box.local}^{tree}`, "-p", box.local, "-m", "later unpublished work"));
    (await git(box.repo, "update-ref", "refs/heads/feature/resume", leftover));
    const subject = { ...box.subject, baseRefPinned: true };
    savePipelines([subject]);
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: subject.baseRef,
      preservedLocalRef: { sha: leftover, unpublishedCommits: 1 } });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(subject.baseRef);
    expect((await git(box.repo, "rev-parse", "feature/resume"))).toBe(leftover);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("a superseded publication epoch cannot adopt the former owner's unpublished tip", async () => {
  const { root, repo, subject, local } = (await deliveryProvisionFixture());
  try {
    subject.delivery!.operation = { id: "old-publication", epoch: 1, sha: local, state: "pending" };
    savePipelines([subject]);
    expect((await takeoverPipelineDelivery(subject.id, subject.id, 1, "new epoch", null)).pipeline?.delivery?.epoch).toBe(2);
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: subject.baseRef,
      preservedLocalRef: { sha: local, unpublishedCommits: 1 } });
    expect((await git(repo, "rev-parse", "feature/resume"))).toBe(local);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a pin equal to the local delivery tip stays pinned when the remote has advanced", async () => {
  const { root, repo, subject, local } = (await deliveryProvisionFixture());
  try {
    (await git(repo, "push", "origin", "feature/resume"));
    (await git(repo, "update-ref", "refs/heads/feature/resume", subject.baseRef, local));
    const pinned = { ...subject, baseRefPinned: true };
    savePipelines([pinned]);
    expect(await provisionPipelineWorktreeAsync(pinned, realProvisionExec)).toEqual({ ok: true, sha: subject.baseRef, baseBranch: "main" });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(subject.baseRef);
    expect(await provisionPipelineWorktreeAsync(pinned, realProvisionExec)).toEqual({ ok: true, sha: subject.baseRef, baseBranch: "main" });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(subject.baseRef);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the same owner's in-flight publication resumes on its lane ref after checkout loss", async () => {
  const { root, repo, subject, local } = (await deliveryProvisionFixture());
  try {
    (await git(repo, "branch", subject.branch, local));
    subject.delivery!.operation = { id: "own-lane-publication", epoch: 1, sha: local, state: "pending" };
    savePipelines([subject]);
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toEqual({ ok: true, sha: local, baseBranch: "main" });
    expect((await git(subject.worktreeDir, "branch", "--show-current"))).toBe(subject.branch);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an explicit pin from a separate history remains the provisioning base on retry", async () => {
  const { root, repo, subject } = (await deliveryProvisionFixture());
  try {
    const baseRef = (await git(repo, "commit-tree", `${subject.baseRef}^{tree}`, "-m", "independent pinned base"));
    const pinned = { ...subject, baseRef, baseRefPinned: true };
    savePipelines([pinned]);
    expect(await provisionPipelineWorktreeAsync(pinned, realProvisionExec)).toMatchObject({ ok: true, sha: baseRef });
    expect(await provisionPipelineWorktreeAsync(pinned, realProvisionExec)).toMatchObject({ ok: true, sha: baseRef });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(baseRef);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("backup creation is repeatable after checkout failure and never overwrites an existing backup", async () => {
  const { root, repo, subject, local } = (await deliveryProvisionFixture());
  try {
    savePipelines([subject]);
    const failed = await provisionPipelineWorktreeAsync(subject, async (command, args, cwd, signal, options) =>
      args[0] === "worktree" && args[1] === "add"
        ? { code: 1, stdout: "", stderr: "injected checkout failure" }
        : (await realProvisionExec(command, args, cwd, signal, options)));
    expect(failed).toMatchObject({ ok: false, preservedLocalRef: { sha: local } });
    const retry = await provisionPipelineWorktreeAsync(subject, realProvisionExec);
    expect(retry).toMatchObject({ ok: true, sha: subject.baseRef, preservedLocalRef: failed.preservedLocalRef });
    expect((await git(repo, "rev-parse", retry.preservedLocalRef!.ref))).toBe(local);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an unrelated existing lane ref refuses instead of becoming the PR base", async () => {
  const box = (await isolatedIdentityRepo());
  const { root, repo } = box;
  const origin = path.join(root, "origin.git");
  const builder = path.join(root, "builder");
  const writer = path.join(root, "writer");
  const deliveryBranch = "feature/held-pr";
  try {
    (await git(repo, "config", "user.name", "Fixture"));
    (await git(repo, "config", "user.email", "noreply"));
    (await git(repo, "config", "commit.gpgSign", "false"));
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(repo, "remote", "add", "origin", origin));
    (await git(repo, "push", "origin", "main"));
    (await git(repo, "worktree", "add", "-b", deliveryBranch, builder));
    fs.writeFileSync(path.join(builder, "pr.txt"), "existing PR work\n");
    (await git(builder, "add", "pr.txt"));
    (await git(builder, "commit", "-m", "existing PR work"));
    (await git(builder, "push", "origin", deliveryBranch));
    const base = (await git(builder, "rev-parse", "HEAD"));
    fs.writeFileSync(path.join(builder, "pr.txt"), "uncommitted builder work\n");
    fs.writeFileSync(path.join(builder, "keep.txt"), "untracked builder work\n");
    const builderStatus = (await git(builder, "status", "--porcelain"));

    (await git(root, "clone", origin, writer));
    (await git(writer, "config", "user.name", "Fixture"));
    (await git(writer, "config", "user.email", "noreply"));
    (await git(writer, "config", "commit.gpgSign", "false"));
    (await git(writer, "checkout", deliveryBranch));
    fs.writeFileSync(path.join(writer, "foreign.txt"), "unrelated lane history\n");
    (await git(writer, "add", "foreign.txt"));
    (await git(writer, "commit", "-m", "unrelated lane history"));
    const dormantTip = (await git(writer, "rev-parse", "HEAD"));

    const subject = { ...pipeline(), repoDir: repo, worktreeDir: path.join(root, "lane"),
      baseBranch: deliveryBranch, baseRef: base };
    subject.delivery!.target.branch = `refs/heads/${deliveryBranch}`;
    (await git(repo, "fetch", writer, `${dormantTip}:refs/heads/${subject.branch}`));
    expect((await git(repo, "show", `${subject.branch}:foreign.txt`))).toBe("unrelated lane history");

    const result = await provisionPipelineWorktreeAsync(subject, realProvisionExec);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the unowned lane ref to be refused");
    expect(result.error).toContain(subject.branch);
    expect(result.error).toContain("no registered lane worktree");
    expect((await git(repo, "rev-parse", subject.branch))).toBe(dormantTip);
    expect(fs.existsSync(subject.worktreeDir)).toBe(false);
    expect((await git(builder, "branch", "--show-current"))).toBe(deliveryBranch);
    expect((await git(builder, "rev-parse", "HEAD"))).toBe(base);
    expect((await git(builder, "status", "--porcelain"))).toBe(builderStatus);
    expect(fs.readFileSync(path.join(builder, "pr.txt"), "utf8")).toBe("uncommitted builder work\n");
    expect(fs.readFileSync(path.join(builder, "keep.txt"), "utf8")).toBe("untracked builder work\n");
    expect((await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${deliveryBranch}`)).split(/\s+/)[0]).toBe(base);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a pipeline branch held by another worktree refuses with the branch, holder and recovery action", async () => {
  const { root, repo } = (await isolatedIdentityRepo());
  try {
    const subject = { ...pipeline(), repoDir: repo, worktreeDir: path.join(root, "repo-pipeline-12345678"),
      baseBranch: "main", baseRef: (await git(repo, "rev-parse", "HEAD")) };
    const holder = path.join(root, "holding lane");
    (await git(repo, "worktree", "add", "-b", subject.branch, holder));
    fs.writeFileSync(path.join(holder, "keep.txt"), "preserve\n");
    const result = await provisionPipelineWorktreeAsync(subject, realProvisionExec);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a held pipeline branch refusal");
    expect(result.error).toContain(subject.branch);
    expect(result.error).toContain(holder);
    expect(result.error).toContain("resume its owning lane");
    expect((await git(holder, "branch", "--show-current"))).toBe(subject.branch);
    expect((await git(holder, "rev-parse", "HEAD"))).toBe(subject.baseRef);
    expect(fs.readFileSync(path.join(holder, "keep.txt"), "utf8")).toBe("preserve\n");
    expect(fs.existsSync(subject.worktreeDir)).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("provisioning through a symlinked parent adopts its own checkout on retry", async () => {
  const { root, repo } = (await isolatedIdentityRepo());
  try {
    const alias = path.join(root, "alias");
    fs.symlinkSync(root, alias, "dir");
    const subject = { ...pipeline(), repoDir: path.join(alias, "repo"),
      worktreeDir: path.join(alias, "repo-pipeline-12345678"),
      baseBranch: "main", baseRef: (await git(repo, "rev-parse", "HEAD")) };
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true });
    fs.writeFileSync(path.join(subject.worktreeDir, "keep.txt"), "preserve\n");
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: subject.baseRef });
    expect((await git(subject.worktreeDir, "branch", "--show-current"))).toBe(subject.branch);
    expect(fs.readFileSync(path.join(subject.worktreeDir, "keep.txt"), "utf8")).toBe("preserve\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("new owner checkout starts from an existing delivery head and keeps a divergent remote", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-checkout-"));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const other = path.join(root, "other");
  try {
    fs.mkdirSync(repo);
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(repo, "init", "--initial-branch=main"));
    (await git(repo, "config", "user.name", "Fixture"));
    (await git(repo, "config", "user.email", "noreply@example.com"));
    (await git(repo, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
    (await git(repo, "add", "base.txt"));
    (await git(repo, "commit", "-m", "base"));
    (await git(repo, "remote", "add", "origin", origin));
    (await git(repo, "push", "origin", "main"));
    const base = (await git(repo, "rev-parse", "HEAD"));
    (await git(root, "clone", origin, other));
    (await git(other, "config", "user.name", "Fixture"));
    (await git(other, "config", "user.email", "noreply@example.com"));
    (await git(other, "config", "commit.gpgSign", "false"));
    (await git(other, "checkout", "-b", "feature/shared"));
    fs.writeFileSync(path.join(other, "earlier.txt"), "earlier work\n");
    (await git(other, "add", "earlier.txt"));
    (await git(other, "commit", "-m", "earlier work"));
    (await git(other, "push", "origin", "feature/shared"));
    const earlier = (await git(other, "rev-parse", "HEAD"));

    const subject = pipeline();
    Object.assign(subject, { repoDir: repo, worktreeDir: path.join(root, "repo-pipeline-12345678"), baseBranch: "main", baseRef: base, lastPassedCommit: base });
    subject.delivery!.target = { repository: "repo-fixture", remote: origin, branch: "refs/heads/feature/shared" };
    savePipelines([subject]);
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: earlier });
    expect((await git(subject.worktreeDir, "branch", "--show-current"))).toBe("feature/shared");
    expect(fs.existsSync(path.join(subject.worktreeDir, "earlier.txt"))).toBe(true);
    expect((await realExec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${subject.branch}`], repo)).code).not.toBe(0);

    (await git(repo, "worktree", "remove", subject.worktreeDir));
    fs.writeFileSync(path.join(other, "remote-next.txt"), "next accepted head\n");
    (await git(other, "add", "remote-next.txt"));
    (await git(other, "commit", "-m", "advance delivery"));
    (await git(other, "push", "origin", "feature/shared"));
    const advanced = (await git(other, "rev-parse", "HEAD"));
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toMatchObject({ ok: true, sha: advanced });
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(advanced);

    fs.writeFileSync(path.join(subject.worktreeDir, "local.txt"), "local work\n");
    (await git(subject.worktreeDir, "add", "local.txt"));
    (await git(subject.worktreeDir, "commit", "-m", "local work"));
    const local = (await git(subject.worktreeDir, "rev-parse", "HEAD"));
    fs.writeFileSync(path.join(other, "remote.txt"), "remote work\n");
    (await git(other, "add", "remote.txt"));
    (await git(other, "commit", "-m", "remote work"));
    (await git(other, "push", "origin", "feature/shared"));
    const remote = (await git(other, "rev-parse", "HEAD"));
    const published = await publishPipelineBranch(subject, realExec, { acceptedSha: local });
    expect(published.ok).toBe(false);
    expect(!published.ok && published.error).toContain("fetch and merge the remote commits");
    expect((await git(origin, "rev-parse", "refs/heads/feature/shared"))).toBe(remote);
    expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(local);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("provisioning preserves an ignored declared output when the delivery branch starts tracking it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-ignored-collision-"));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const other = path.join(root, "other");
  const worktree = path.join(root, "lane");
  try {
    fs.mkdirSync(repo);
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(repo, "init", "--initial-branch=main"));
    (await git(repo, "config", "user.name", "Fixture"));
    (await git(repo, "config", "user.email", "noreply"));
    (await git(repo, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(repo, ".gitignore"), "report.md\n");
    (await git(repo, "add", ".gitignore"));
    (await git(repo, "commit", "-m", "base"));
    const base = (await git(repo, "rev-parse", "HEAD"));
    (await git(repo, "remote", "add", "origin", origin));
    (await git(repo, "push", "origin", "main"));
    (await git(repo, "branch", "feature/shared"));
    (await git(repo, "push", "origin", "feature/shared"));
    (await git(repo, "worktree", "add", worktree, "feature/shared"));
    fs.writeFileSync(path.join(worktree, "report.md"), "local declared output\n");
    expect((await git(worktree, "status", "--porcelain"))).toBe("");

    (await git(root, "clone", origin, other));
    (await git(other, "config", "user.name", "Fixture"));
    (await git(other, "config", "user.email", "noreply"));
    (await git(other, "config", "commit.gpgSign", "false"));
    (await git(other, "checkout", "feature/shared"));
    fs.writeFileSync(path.join(other, "report.md"), "remote report\n");
    (await git(other, "add", "-f", "report.md"));
    (await git(other, "commit", "-m", "publish report"));
    (await git(other, "push", "origin", "feature/shared"));

    const subject = pipeline();
    Object.assign(subject, { repoDir: repo, worktreeDir: worktree, baseBranch: "main", baseRef: base, lastPassedCommit: base });
    subject.delivery!.target = { repository: "repo-fixture", remote: origin, branch: "refs/heads/feature/shared" };
    const result = await provisionPipelineWorktreeAsync(subject, realProvisionExec);
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(path.join(worktree, "report.md"), "utf8")).toBe("local declared output\n");
    expect((await git(worktree, "rev-parse", "HEAD"))).toBe(base);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("async provisioning preserves the synchronous base and adoption decisions", async () => {
  const sha = "a".repeat(40);
  for (const input of [{}, { baseBranch: "release" }, { baseBranch: "release", baseRef: sha }, { baseBranch: "../bad" }]) {
    for (const fetchCode of [0, 1, 124, 137]) {
      const commands: string[] = [];
      const exec: ExecPort = (command, args) => {
        commands.push([command, ...args].join(" "));
        return args.includes("fetch") ? { code: fetchCode, stdout: "", stderr: "fetch error" }
          : { code: 0, stdout: sha, stderr: "" };
      };
      const expected = (await resolvePipelineBase("/repo", input, exec));
      const expectedCommands = commands.splice(0);
      if (!input.baseRef && !input.baseBranch?.startsWith("..")) expectedCommands.unshift("git remote get-url origin");
      expect(await resolvePipelineBaseAsync("/repo", input, async (command, args, cwd) => (await exec(command, args, cwd)))).toEqual(expected);
      expect(commands).toEqual(expectedCommands);
    }
  }
  const subject = { ...pipeline(), baseBranch: "main", baseRef: sha };
  for (const addCode of [0, 1]) {
    for (const head of [sha, "b".repeat(40)]) {
      const exec: ExecPort = (_command, args) => args[0] === "worktree" && args[1] === "list"
        ? { code: 0, stdout: `worktree ${subject.worktreeDir}\0HEAD ${head}\0branch refs/heads/${subject.branch}\0\0`, stderr: "" }
        : args[0] === "worktree" ? { code: addCode, stdout: "", stderr: "exists" }
        : { code: 0, stdout: args.includes("--abbrev-ref") ? subject.branch : head, stderr: "" };
      expect(await provisionPipelineWorktreeAsync(subject, async (command, args, cwd) => (await exec(command, args, cwd))))
        .toEqual((await provisionPipelineWorktree(subject, exec)));
    }
  }
});

test("async Git fetch and checkout pin a real advanced remote and adopt only that head", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-async-base-"));
  try {
    const origin = path.join(root, "origin.git");
    const source = path.join(root, "source");
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(root, "clone", origin, source));
    (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "base"));
    (await git(source, "push", "origin", "main"));
    const previous = (await git(source, "rev-parse", "HEAD"));
    (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "advance"));
    (await git(source, "push", "origin", "main"));
    const current = (await git(source, "rev-parse", "HEAD"));
    (await git(source, "checkout", "--detach", previous));
    fs.writeFileSync(path.join(source, "dirty.txt"), "preserve");
    const base = await resolvePipelineBaseAsync(source, {}, realProvisionExec);
    expect(base).toEqual({ ok: true, baseBranch: "main", baseRef: current });
    const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(root, "lane"), baseBranch: "main", baseRef: current };
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toEqual({ ok: true, sha: current, baseBranch: "main" });
    expect(await provisionPipelineWorktreeAsync(subject, realProvisionExec)).toEqual({ ok: true, sha: current, baseBranch: "main" });
    expect((await provisionPipelineWorktreeAsync({ ...subject, baseRef: previous }, realProvisionExec)).ok).toBe(false);
    expect((await git(source, "rev-parse", "HEAD"))).toBe(previous);
    expect(fs.readFileSync(path.join(source, "dirty.txt"), "utf8")).toBe("preserve");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["direct", "provision"] as const)("portable base consumers fetch without timeout utilities and preserve pinned and failed outcomes: %s", async port => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-base-"));
  try {
    const origin = path.join(root, "origin.git"), source = path.join(root, "source"), bin = path.join(root, "bin");
    await git(root, "init", "--bare", "--initial-branch=main", origin);
    await git(root, "clone", origin, source);
    await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "--allow-empty", "-m", "base");
    await git(source, "push", "origin", "main");
    const head = await git(source, "rev-parse", "HEAD");
    fs.mkdirSync(bin);
    // Use the PATH sanitized by the test preload, since Bun.which defaults to the startup PATH.
    fs.symlinkSync(Bun.which("git", { PATH: process.env.PATH })!, path.join(bin, "git"));
    expect(Bun.which("timeout", { PATH: bin })).toBeNull();
    expect(Bun.which("gtimeout", { PATH: bin })).toBeNull();
    const calls: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
    const direct: ExecPort = (command, args, cwd, env, options) => {
      calls.push({ command, args, timeoutMs: options?.timeoutMs });
      return realExec(command, args, cwd, { ...env, PATH: bin }, options);
    };
    const provision: import("./git").ProvisionExecPort = async (command, args, cwd, signal, options) =>
      await direct(command, args, cwd, options?.env, { ...options, signal });
    const resolve = (input: { baseRef?: string }) => port === "direct"
      ? resolvePipelineBase(source, input, direct) : resolvePipelineBaseAsync(source, input, provision);
    calls.length = 0;
    expect(await resolve({})).toEqual({ ok: true, baseBranch: "main", baseRef: head });
    expect(calls.filter(call => call.args[0] === "fetch")).toEqual([{
      command: "git", args: ["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"], timeoutMs: 60_000,
    }]);
    calls.length = 0;
    expect(await resolve({ baseRef: head })).toEqual({ ok: true, baseBranch: "main", baseRef: head });
    expect(calls.some(call => call.args[0] === "fetch")).toBe(false);
    await git(source, "remote", "set-url", "origin", path.join(root, "absent.git"));
    expect(await resolve({})).toMatchObject({ ok: false, error: expect.stringContaining("fetching origin/main:") });
    fs.unlinkSync(path.join(bin, "git"));
    expect(await resolve({})).toMatchObject({ ok: false, error: expect.stringContaining("git") });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("async exec reports launch errors, pre-abort, and a killed timeout without continuing", async () => {
  expect((await realProvisionExec("missing-provision-command", [], publicationState)).code).not.toBe(0);
  const abort = new AbortController();
  abort.abort();
  const marker = path.join(publicationState, "must-not-exist");
  const result = await realProvisionExec("touch", [marker], publicationState, abort.signal);
  expect(result.stderr).toBe("command cancelled");
  expect(fs.existsSync(marker)).toBe(false);
  const calls: string[] = [];
  const base = await resolvePipelineBaseAsync(publicationState, {}, async (command, args, cwd, signal, options) => {
    if (command === "git" && args[0] === "remote") return { code: 0, stdout: "https://example.invalid/repo.git", stderr: "" };
    calls.push(args.join(" "));
    expect(options?.timeoutMs).toBe(60_000);
    return (await realProvisionExec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], cwd, signal, { ...options, timeoutMs: 50 }));
  });
  expect(base).toEqual({ ok: false, error: "fetching origin/main: git fetch timed out after 60s" });
  expect(calls).toHaveLength(1);
});

for (const interruption of ["timeout", "cancellation"] as const) {
  test(`async checkout rejects ${interruption}, and the retry finishes the checkout it began (#2176)`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-interrupted-checkout-"));
    const source = path.join(root, "source");
    const marker = path.join(root, "smudge-started");
    const abort = new AbortController();
    let pending: ReturnType<typeof provisionPipelineWorktreeAsync> | undefined;
    try {
      fs.mkdirSync(source);
      (await git(source, "init", "--initial-branch=main"));
      fs.writeFileSync(path.join(source, ".gitattributes"), "tracked.txt filter=slow\n");
      fs.writeFileSync(path.join(source, "tracked.txt"), "complete file\n");
      (await git(source, "add", "."));
      (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "base"));
      (await git(source, "config", "filter.slow.smudge", `printf ready > '${marker}'; sleep 120; cat`));
      (await git(source, "config", "filter.slow.required", "true"));
      const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(root, "lane"), baseBranch: "main", baseRef: (await git(source, "rev-parse", "HEAD")) };
      pending = provisionPipelineWorktreeAsync(subject, async (command, args, cwd, signal, options) => {
        // Exercise a real killed checkout without making this regression wait
        // sixty seconds. All probes still use the production asynchronous port.
        if (interruption === "timeout" && args[0] === "worktree" && args[1] === "add") {
          return (await realProvisionExec(command, args, cwd, signal, { ...options, timeoutMs: 500 }));
        }
        return (await realProvisionExec(command, args, cwd, signal, options));
      }, abort.signal);
      for (let attempt = 0; attempt < 200 && !fs.existsSync(marker); attempt += 1) await Bun.sleep(10);
      expect(fs.existsSync(marker)).toBe(true);
      if (interruption === "cancellation") abort.abort();
      const result = await pending;
      expect((await git(subject.worktreeDir, "branch", "--show-current"))).toBe(subject.branch);
      expect((await git(subject.worktreeDir, "rev-parse", "HEAD"))).toBe(subject.baseRef);
      expect((await git(source, "worktree", "list", "--porcelain"))).toContain("locked initializing");
      expect(fs.existsSync(path.join(subject.worktreeDir, "tracked.txt"))).toBe(false);
      fs.writeFileSync(path.join(subject.worktreeDir, "keep.txt"), "preserve partial checkout\n");
      expect(result.ok).toBe(false);
      // No Git process is left on the checkout: the retry does what the killed add had left to do.
      (await git(source, "config", "filter.slow.smudge", "cat"));
      (await git(source, "config", "filter.slow.clean", "cat"));
      const retry = await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source));
      expect(retry).toEqual({ ok: true, sha: subject.baseRef, baseBranch: "main" });
      expect(fs.readFileSync(path.join(subject.worktreeDir, "tracked.txt"), "utf8")).toBe("complete file\n");
      expect(fs.readFileSync(path.join(subject.worktreeDir, "keep.txt"), "utf8")).toBe("preserve partial checkout\n");
      expect((await git(source, "worktree", "list", "--porcelain"))).not.toContain("locked");
    } finally {
      abort.abort();
      await pending;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);
}

test("interrupted checkout recovery preserves whitespace paths and symlinks across target states", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-interrupted-checkout-paths-"));
  const source = path.join(root, "source");
  const marker = path.join(root, "smudge-started");
  try {
    fs.mkdirSync(source);
    (await git(source, "init", "--initial-branch=main"));
    fs.writeFileSync(path.join(source, ".gitattributes"), "zzslow filter=slow\n");
    fs.writeFileSync(path.join(source, "my file.txt"), "space path content\n");
    fs.writeFileSync(path.join(source, "my\tfile.txt"), "tab path content\n");
    fs.writeFileSync(path.join(source, "00-target"), "existing target\n");
    fs.symlinkSync("00-target", path.join(source, "link-existing"));
    fs.symlinkSync("zzz-target", path.join(source, "link-missing"));
    fs.writeFileSync(path.join(source, "zzslow"), "slow checkout trigger\n");
    fs.writeFileSync(path.join(source, "zzz-target"), "late target\n");
    (await git(source, "add", "."));
    (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "base"));
    (await git(source, "config", "filter.slow.smudge", `printf ready > '${marker}'; sleep 120; cat`));
    (await git(source, "config", "filter.slow.required", "true"));
    const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(root, "lane"), baseBranch: "main", baseRef: (await git(source, "rev-parse", "HEAD")) };
    const interrupted = await provisionPipelineWorktreeAsync(subject, async (command, args, cwd, signal, options) => {
      if (args[0] === "worktree" && args[1] === "add") return (await realProvisionExec(command, args, cwd, signal, { ...options, timeoutMs: 500 }));
      return (await realProvisionExec(command, args, cwd, signal, options));
    });
    expect(interrupted.ok).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(path.join(subject.worktreeDir, "zzz-target"))).toBe(false);
    expect(fs.lstatSync(path.join(subject.worktreeDir, "link-missing")).isSymbolicLink()).toBe(true);
    (await git(source, "config", "filter.slow.smudge", "cat"));
    (await git(source, "config", "filter.slow.clean", "cat"));

    const retry = await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source));

    expect(retry).toEqual({ ok: true, sha: subject.baseRef, baseBranch: "main" });
    expect(fs.readFileSync(path.join(subject.worktreeDir, "my file.txt"), "utf8")).toBe("space path content\n");
    expect(fs.readFileSync(path.join(subject.worktreeDir, "my\tfile.txt"), "utf8")).toBe("tab path content\n");
    expect(fs.readlinkSync(path.join(subject.worktreeDir, "link-existing"))).toBe("00-target");
    expect(fs.readlinkSync(path.join(subject.worktreeDir, "link-missing"))).toBe("zzz-target");
    expect(fs.readFileSync(path.join(subject.worktreeDir, "link-missing"), "utf8")).toBe("late target\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 10_000);

test("interrupted checkout recovery rejects and preserves a changed tracked symlink", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-interrupted-checkout-symlink-"));
  const source = path.join(root, "source");
  const marker = path.join(root, "smudge-started");
  try {
    fs.mkdirSync(source);
    (await git(source, "init", "--initial-branch=main"));
    fs.writeFileSync(path.join(source, ".gitattributes"), "zzslow filter=slow\n");
    fs.writeFileSync(path.join(source, "target"), "target\n");
    fs.symlinkSync("target", path.join(source, "link"));
    fs.writeFileSync(path.join(source, "zzslow"), "slow checkout trigger\n");
    (await git(source, "add", "."));
    (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "base"));
    (await git(source, "config", "filter.slow.smudge", `printf ready > '${marker}'; sleep 120; cat`));
    (await git(source, "config", "filter.slow.required", "true"));
    const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(root, "lane"), baseBranch: "main", baseRef: (await git(source, "rev-parse", "HEAD")) };
    const interrupted = await provisionPipelineWorktreeAsync(subject, async (command, args, cwd, signal, options) => {
      if (args[0] === "worktree" && args[1] === "add") return (await realProvisionExec(command, args, cwd, signal, { ...options, timeoutMs: 500 }));
      return (await realProvisionExec(command, args, cwd, signal, options));
    });
    expect(interrupted.ok).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(path.join(subject.worktreeDir, "link"));
    fs.symlinkSync("changed-target", path.join(subject.worktreeDir, "link"));
    (await git(source, "config", "filter.slow.smudge", "cat"));
    (await git(source, "config", "filter.slow.clean", "cat"));

    const retry = await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source));

    expect(retry).toMatchObject({ ok: false, error: "the interrupted pipeline checkout contains a modified tracked path (link); preserve it, move it aside, then retry-stage" });
    expect(fs.readlinkSync(path.join(subject.worktreeDir, "link"))).toBe("changed-target");
    expect((await git(source, "worktree", "list", "--porcelain"))).toContain("locked initializing");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 10_000);

test("async adoption preserves untracked files and edits made after its safety scan", async () => {
  const source = path.join(publicationState, "source");
  fs.mkdirSync(source);
  (await git(source, "init", "--initial-branch=main"));
  fs.writeFileSync(path.join(source, "tracked.txt"), "complete file\n");
  (await git(source, "add", "."));
  (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "base"));
  const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(publicationState, "lane"), baseBranch: "main", baseRef: (await git(source, "rev-parse", "HEAD")) };
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source))).ok).toBe(true);
  fs.writeFileSync(path.join(subject.worktreeDir, "keep.txt"), "preserve\n");
  (await git(source, "worktree", "lock", "--reason", "initializing", subject.worktreeDir));
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source))).ok).toBe(true);
  expect((await git(source, "worktree", "list", "--porcelain"))).not.toContain("locked");
  (await git(source, "worktree", "lock", "--reason", "initializing", subject.worktreeDir));
  const tracked = path.join(subject.worktreeDir, "tracked.txt");
  const changedAfterScan = "concurrent operator edit\n";
  let injected = false;
  const racingExec: import("./git").ProvisionExecPort = async (command, args, cwd, signal, options) => {
    const result = await realProvisionExec(command, args, cwd, signal, options);
    if (!injected && command === "git" && args[0] === "rev-parse" && args.includes("--git-dir")) {
      injected = true;
      fs.writeFileSync(tracked, changedAfterScan);
    }
    return result;
  };
  const recovered = await provisionPipelineWorktreeAsync(subject, racingExec, undefined, undefined, await interruptedCheckoutCustody(source));
  expect(injected).toBe(true);
  expect(recovered.ok).toBe(false);
  expect(fs.readFileSync(tracked, "utf8")).toBe(changedAfterScan);
  expect((await git(source, "worktree", "list", "--porcelain"))).toContain("locked initializing");
  fs.writeFileSync(tracked, "complete file\n");
  (await git(source, "worktree", "unlock", subject.worktreeDir));
  (await git(source, "worktree", "lock", "--reason", "preserve checkout", subject.worktreeDir));
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source))).ok).toBe(true);
  fs.unlinkSync(path.join(subject.worktreeDir, "tracked.txt"));
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec)).ok).toBe(false);
  expect(fs.readFileSync(path.join(subject.worktreeDir, "keep.txt"), "utf8")).toBe("preserve\n");
});

test("checkout receipt refuses staged changes even when the tracked worktree matches HEAD", async () => {
  const origin = path.join(publicationState, "staged-index-origin.git");
  const source = path.join(publicationState, "staged-index-source");
  await git(publicationState, "init", "--bare", "--initial-branch=main", origin);
  await git(publicationState, "clone", origin, source);
  await git(source, "config", "user.name", "Fixture");
  await git(source, "config", "user.email", "noreply@example.invalid");
  fs.writeFileSync(path.join(source, "tracked.txt"), "base bytes\n");
  await git(source, "add", ".");
  await git(source, "commit", "-m", "base");
  await git(source, "push", "origin", "main");
  const head = await git(source, "rev-parse", "HEAD");
  const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(publicationState, "staged-index-lane"), baseBranch: "main", baseRef: head };
  subject.delivery!.target.remote = origin;
  await provisionPipelineWorktreeAsync(subject, realProvisionExec);
  await git(subject.worktreeDir, "config", "user.name", "Fixture");
  await git(subject.worktreeDir, "config", "user.email", "noreply@example.invalid");
  fs.writeFileSync(path.join(subject.worktreeDir, "tracked.txt"), "staged bytes\n");
  await git(subject.worktreeDir, "add", "tracked.txt");
  fs.writeFileSync(path.join(subject.worktreeDir, "tracked.txt"), "base bytes\n");
  const commonDir = await git(source, "rev-parse", "--path-format=absolute", "--git-common-dir");
  let adds = 0;
  const exec: import("./git").ProvisionExecPort = async (command, args, cwd, signal, options) => {
    if (args[0] === "worktree" && args[1] === "add") adds++;
    return realProvisionExec(command, args, cwd, signal, options);
  };
  expect(await verifyProvisioningCheckoutReceipt(subject, {
    branch: subject.branch, deliveryBranch: subject.branch, start: head, expectedHead: head, reuseBranch: true,
  }, commonDir, exec, new AbortController().signal)).toBe(false);
  expect(fs.readFileSync(path.join(subject.worktreeDir, "tracked.txt"), "utf8")).toBe("base bytes\n");
  expect(await git(subject.worktreeDir, "show", ":tracked.txt")).toBe("staged bytes");
  expect(adds).toBe(0);
});

test.skipIf(process.platform === "win32")("an initialization a live Git process still holds is left alone and reported as held (#2176)", async () => {
  const source = path.join(publicationState, "source");
  fs.mkdirSync(source);
  (await git(source, "init", "--initial-branch=main"));
  fs.writeFileSync(path.join(source, "tracked.txt"), "complete file\n");
  (await git(source, "add", "."));
  (await git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "base"));
  const subject = { ...pipeline(), repoDir: source, worktreeDir: path.join(publicationState, "lane"), baseBranch: "main", baseRef: (await git(source, "rev-parse", "HEAD")) };
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source))).ok).toBe(true);
  (await git(source, "worktree", "lock", "--reason", "initializing", subject.worktreeDir));
  fs.unlinkSync(path.join(subject.worktreeDir, "tracked.txt"));
  // A Git process still working inside the checkout, as a slow add's checkout would be.
  const owner = Bun.spawn(["git", "-C", subject.worktreeDir, "-c", "alias.hold=!sleep 5", "hold"], { stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(200);
    const held = await provisionPipelineWorktreeAsync(subject, realProvisionExec);
    expect(held).toEqual({ ok: false, error: `the pipeline worktree is still being initialized by git process ${owner.pid}` });
    expect((await git(source, "worktree", "list", "--porcelain"))).toContain("locked initializing");
    expect(fs.existsSync(path.join(subject.worktreeDir, "tracked.txt"))).toBe(false);
  } finally { owner.kill("SIGKILL"); await owner.exited; }
  expect((await provisionPipelineWorktreeAsync(subject, realProvisionExec, undefined, undefined, await interruptedCheckoutCustody(source))).ok).toBe(true);
  expect(fs.readFileSync(path.join(subject.worktreeDir, "tracked.txt"), "utf8")).toBe("complete file\n");
});

test("default base fetches and resolves origin/main without inspecting a dirty stale checkout", async () => {
  const calls: string[] = [];
  const expectedBase = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "rev-parse") return { code: 0, stdout: `${expectedBase}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  expect((await resolvePipelineBase("/repo", {}, exec))).toEqual({ ok: true, baseBranch: "main", baseRef: expectedBase });
  expect(calls).toEqual([
    "git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main",
    "git rev-parse --verify --end-of-options origin/main^{commit}",
  ]);
});

test("a base fetch the network never answers is killed at its bound and reported as a timeout (#1692)", async () => {
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    return command === "git" && args[0] === "fetch" ? { code: null, stdout: "", stderr: "", signal: "SIGKILL" } : { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
  };

  expect((await resolvePipelineBase("/repo", {}, exec))).toEqual({ ok: false, error: "fetching origin/main: git fetch timed out after 60s" });
  expect(calls).toEqual(["git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main"]);
});

test("an explicit base resolves to an exact SHA without fetching", async () => {
  const calls: string[] = [];
  const expectedBase = "1234567890abcdef1234567890abcdef12345678";
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    return { code: 0, stdout: `${expectedBase}\n`, stderr: "" };
  };

  expect((await resolvePipelineBase("/repo", { baseBranch: "release", baseRef: "release-candidate" }, exec)))
    .toEqual({ ok: true, baseBranch: "release", baseRef: expectedBase });
  expect(calls).toEqual(["git rev-parse --verify --end-of-options release-candidate^{commit}"]);
});

test("an unavailable origin fails base resolution before worktree provisioning", async () => {
  const exec: ExecPort = () => ({ code: 128, stdout: "", stderr: "could not read from remote" });

  expect((await resolvePipelineBase("/repo", {}, exec))).toEqual({
    ok: false,
    error: "fetching origin/main: could not read from remote",
  });
});

test("an unsafe base branch is rejected before git receives it", async () => {
  let calls = 0;
  const exec: ExecPort = () => {
    calls += 1;
    return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
  };

  expect((await resolvePipelineBase("/repo", { baseBranch: "../escaped" }, exec))).toEqual({
    ok: false,
    error: "the pipeline base branch is invalid",
  });
  expect(calls).toBe(0);
});

test("worktree provision uses the persisted exact base without reading a detached source HEAD", async () => {
  const calls: string[] = [];
  const expectedBase = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
  const subject = pipeline();
  subject.baseBranch = "main";
  subject.baseRef = expectedBase;
  subject.lastPassedCommit = expectedBase;
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "HEAD\n", stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${expectedBase}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  expect((await provisionPipelineWorktree(subject, exec))).toEqual({ ok: true, sha: expectedBase, baseBranch: "main" });
  expect(calls).toContain(`git worktree add -b pipeline/task-12345678 /repo-pipeline-12345678 ${expectedBase}`);
  expect(calls).not.toContain("git rev-parse --abbrev-ref HEAD");
});

test("worktree provision recovers an existing branch only at the persisted exact base", async () => {
  const expectedBase = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
  const subject = pipeline();
  subject.baseBranch = "main";
  subject.baseRef = expectedBase;
  subject.lastPassedCommit = expectedBase;
  const exec: ExecPort = (_command, args) => {
    if (args[0] === "worktree") return { code: 128, stdout: "", stderr: "already exists" };
    if (args[1] === "--abbrev-ref") return { code: 0, stdout: `${subject.branch}\n`, stderr: "" };
    return { code: 0, stdout: `${expectedBase}\n`, stderr: "" };
  };

  expect((await provisionPipelineWorktree(subject, exec))).toEqual({ ok: true, sha: expectedBase, baseBranch: "main" });

  const wrongHead: ExecPort = (_command, args) => {
    if (args[0] === "worktree") return { code: 128, stdout: "", stderr: "already exists" };
    if (args[1] === "--abbrev-ref") return { code: 0, stdout: `${subject.branch}\n`, stderr: "" };
    return { code: 0, stdout: `${"f".repeat(40)}\n`, stderr: "" };
  };
  expect((await provisionPipelineWorktree(subject, wrongHead))).toEqual({
    ok: false,
    error: "the pipeline worktree does not match its persisted base",
  });
});
test("pass commits a dirty stage and retry resets plus cleans", async () => {
  const box = await isolatedIdentityRepo();
  const calls: string[] = [];
  const exec: ExecPort = (command, args, cwd, env) => {
    calls.push(`${command} ${args.join(" ")}`);
    return box.exec(command, args, cwd, env);
  };
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    expect(await commitPipelineStage(subject, "build", true, exec)).toMatchObject({ ok: true });
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 2;");
    expect(await resetPipelineStage(subject, exec)).toEqual({ ok: true, sha: subject.lastPassedCommit });
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 1;");
    expect(calls).toContain(`git reset --quiet HEAD -- ${CONTROLLER_ARTIFACT_GIT_PATHS.join(" ")}`);
    expect(calls).toContain(`git add -u -- . ${CONTROLLER_ARTIFACT_PATHSPECS.join(" ")}`);
    expect(calls).toContain(`git reset --hard ${subject.lastPassedCommit}`);
    expect(calls).toContain("git clean -fd");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([false, true])("controller settlement refuses a stale main snapshot and a later stage can commit fresh work (stage edit: %s)", async (stageEdit) => {
  const box = await isolatedIdentityRepo();
  try {
    await box.run("config", "user.name", "Fixture");
    await box.run("config", "user.email", ["noreply", "example.invalid"].join("@"));
    const subject = pipeline();
    subject.worktreeDir = box.repo; subject.baseBranch = "main";
    subject.baseRef = await box.run("rev-parse", "HEAD");
    const snapshot = await box.run("write-tree");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts"); await box.run("commit", "-m", "new main content");
    const integrated = await box.run("rev-parse", "HEAD");
    await box.run("update-ref", "refs/remotes/origin/main", integrated);
    await box.run("checkout", "-b", subject.branch);
    let accepted = integrated;
    if (stageEdit) {
      fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 3;\n");
      await box.run("add", "source.ts"); await box.run("commit", "-m", "accepted stage edit");
      accepted = await box.run("rev-parse", "HEAD");
    }
    // The later attempt already accepted the newer main integration. Restoring
    // the saved index/worktree must not make those old versions its output.
    subject.lastPassedCommit = accepted;
    await box.run("restore", `--source=${snapshot}`, "--staged", "--worktree", "--", "source.ts");
    fs.writeFileSync(path.join(box.repo, "report.md"), "later stage work\n");

    const result = await commitPipelineStage(subject, "fix", true, box.exec);

    expect(result).toMatchObject({ ok: false, commitRefusal: { paths: ["source.ts"] } });
    expect(!result.ok && result.error).toContain("stale");
    expect(await box.run("rev-parse", "HEAD")).toBe(accepted);
    expect(fs.readFileSync(path.join(box.repo, "source.ts"), "utf8")).toBe("export const value = 1;\n");
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("later stage work\n");
    // Releasing that old snapshot leaves no lasting claim on the next stage.
    await box.run("restore", "--source=HEAD", "--staged", "--worktree", "--", "source.ts");
    expect(await commitPipelineStage(subject, "later", true, box.exec)).toMatchObject({ ok: true });
    expect(await box.run("show", "HEAD:source.ts")).toBe(`export const value = ${stageEdit ? 3 : 2};`);
    expect(await box.run("show", "--name-only", "--format=", "HEAD")).toBe("report.md");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("controller settlement validates the pinned tree when the shared index temporarily changes", async () => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.baseBranch = "main";
    subject.baseRef = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "new main content"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const accepted = await box.run("rev-parse", "HEAD"); subject.lastPassedCommit = accepted;
    await box.run("update-ref", "refs/remotes/origin/main", accepted);
    await box.run("restore", `--source=${subject.baseRef}`, "--staged", "--worktree", "--", "source.ts");
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    let swapped = false;
    const exec: ExecPort = async (command, args, cwd, env) => {
      const result = await box.exec(command, args, cwd, env);
      if (args[0] === "write-tree" && !swapped) {
        swapped = true;
        await box.run("restore", "--source=HEAD", "--staged", "--", "source.ts");
      } else if (args[0] === "diff" && args.includes("--raw")) {
        await box.run("restore", `--source=${subject.baseRef}`, "--staged", "--", "source.ts");
      }
      return result;
    };
    expect(await commitPipelineStage(subject, "build", true, exec))
      .toMatchObject({ ok: false, commitRefusal: { paths: ["source.ts"] } });
    expect(await box.run("rev-parse", "HEAD")).toBe(accepted);
    expect(await box.run("show", ":source.ts")).toBe("export const value = 1;");
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("stage output\n");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["index", "head"])("stage index custody defers a concurrent %s change and revalidates on retry", async (change) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.baseBranch = "main";
    subject.baseRef = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "new main content"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const accepted = await box.run("rev-parse", "HEAD");
    await box.run("update-ref", "refs/remotes/origin/main", accepted);
    await box.run("checkout", "-b", subject.branch);
    subject.lastPassedCommit = accepted;
    fs.writeFileSync(path.join(box.repo, "report.md"), "initial stage output\n");
    let moved = accepted;
    const racingExec: ExecPort = async (command, args, cwd, env) => {
      const result = await box.exec(command, args, cwd, env);
      if (args.includes("--diff-merges=first-parent")) {
        if (change === "head") {
          expect((await box.exec("git", ["commit", "-m", "concurrent stage output"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
          moved = await box.run("rev-parse", "HEAD");
        }
        fs.writeFileSync(path.join(box.repo, "report.md"), "newer stage output\n");
        await box.run("add", "report.md");
      }
      return result;
    };

    expect(await commitPipelineStage(subject, "fix", true, racingExec)).toMatchObject({ ok: false, deferred: true });
    expect(await box.run("rev-parse", "HEAD")).toBe(moved);
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("newer stage output\n");
    expect(await commitPipelineStage(subject, "later", true, box.exec)).toMatchObject({ ok: true });
    expect(await box.run("show", "HEAD:report.md")).toBe("newer stage output");
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 2;");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["index", "head"])("controller settlement fences a %s change after the final tree read", async (change) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.baseBranch = "main";
    subject.baseRef = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "new main content"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const accepted = await box.run("rev-parse", "HEAD");
    await box.run("update-ref", "refs/remotes/origin/main", accepted);
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    let reads = 0; let moved = accepted;
    const racingExec: ExecPort = async (command, args, cwd, env) => {
      const result = await box.exec(command, args, cwd, env);
      if (args[0] === "write-tree" && ++reads === 2) {
        if (change === "index") await box.run("restore", `--source=${subject.baseRef}`, "--staged", "--worktree", "--", "source.ts");
        else {
          expect((await box.exec("git", ["commit", "-m", "concurrent writer"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
          moved = await box.run("rev-parse", "HEAD");
        }
      }
      return result;
    };
    expect(await commitPipelineStage(subject, "build", true, racingExec)).toMatchObject({ ok: false, deferred: true });
    expect(await box.run("rev-parse", "HEAD")).toBe(moved);
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 2;");
    if (change === "index") expect(await box.run("show", ":source.ts")).toBe("export const value = 1;");
    expect(fs.existsSync(path.join(box.repo, ".git", "index.lock"))).toBe(false);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("declared output settlement refuses a stale report and accepts its repaired successor", async () => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.baseBranch = "main";
    fs.writeFileSync(path.join(box.repo, "report.md"), "old report\n");
    await box.run("add", "report.md");
    expect((await box.exec("git", ["commit", "-m", "base report"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    subject.baseRef = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "report.md"), "new main report\n");
    await box.run("add", "report.md");
    expect((await box.exec("git", ["commit", "-m", "updated main report"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const accepted = await box.run("rev-parse", "HEAD"); subject.lastPassedCommit = accepted;
    await box.run("update-ref", "refs/remotes/origin/main", accepted);
    await box.run("restore", `--source=${subject.baseRef}`, "--staged", "--worktree", "--", "report.md");
    const receipt = path.join(box.root, "receipt.json");
    expect(await commitPipelineStage(subject, "audit", false, box.exec, ["report.md"], accepted, receipt))
      .toMatchObject({ ok: false, commitRefusal: { paths: ["report.md"] } });
    expect(await box.run("rev-parse", "HEAD")).toBe(accepted);
    expect(await box.run("show", ":report.md")).toBe("old report");
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("old report\n");
    expect(fs.existsSync(receipt)).toBe(false);
    fs.writeFileSync(path.join(box.repo, "report.md"), "repaired report\n");
    expect(await commitPipelineStage(subject, "audit", false, box.exec, ["report.md"], accepted, receipt)).toMatchObject({ ok: true });
    expect(await box.run("show", "HEAD:report.md")).toBe("repaired report");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("declared output custody refuses an undeclared path staged after its initial path read", async () => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    let injected = false;
    const exec: ExecPort = async (command, args, cwd, env) => {
      const result = await box.exec(command, args, cwd, env);
      if (args[0] === "reset" && !injected) {
        injected = true;
        fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 4;\n");
        await box.run("add", "source.ts");
      }
      return result;
    };
    expect(await commitPipelineStage(subject, "audit", false, exec, ["report.md"], subject.lastPassedCommit, path.join(box.root, "receipt.json")))
      .toMatchObject({ ok: false });
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.lastPassedCommit);
    expect(await box.run("show", ":source.ts")).toBe("export const value = 4;");
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("stage output\n");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("controller death during a commit hook leaves no stale index claim", async () => {
  const box = await isolatedIdentityRepo();
  let child: ReturnType<typeof spawn> | undefined;
  const released = path.join(box.repo, ".git", "released");
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    const hooks = path.join(box.repo, ".git", "hooks");
    await box.run("config", "core.hooksPath", hooks);
    const entered = path.join(box.repo, ".git", "entered");
    const finished = path.join(box.repo, ".git", "finished");
    fs.writeFileSync(path.join(hooks, "pre-commit"), '#!/bin/sh\nexport GIT_DIR="$(git rev-parse --absolute-git-dir)"\ntouch "$GIT_DIR/entered"\ni=0\nwhile [ ! -f "$GIT_DIR/released" ] && [ "$i" -lt 200 ]; do sleep 0.01; i=$((i+1)); done\ntouch "$GIT_DIR/finished"\nexit 1\n', { mode: 0o755 });
    const script = `import { commitPipelineStage } from ${JSON.stringify(path.resolve("src/lib/pipelines/git.ts"))};
      import { realExec } from ${JSON.stringify(path.resolve("src/lib/workflows/provision.ts"))};
      await commitPipelineStage(${JSON.stringify(subject)}, "build", true, realExec);`;
    child = spawn(process.execPath, ["--eval", script], { cwd: process.cwd(), env: box.env, stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    const deadline = Date.now() + 3_000;
    while (!fs.existsSync(entered) && Date.now() < deadline) await Bun.sleep(10);
    expect(fs.existsSync(entered)).toBe(true);
    child.kill("SIGKILL");
    await Promise.race([exited, Bun.sleep(2_000).then(() => { throw new Error("fixture controller did not exit"); })]);
    fs.writeFileSync(released, "");
    while (!fs.existsSync(finished) && Date.now() < deadline) await Bun.sleep(10);
    expect(fs.existsSync(finished)).toBe(true);
    expect(fs.existsSync(path.join(box.repo, ".git", "index.lock"))).toBe(false);
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(await commitPipelineStage(subject, "later", true, box.exec)).toMatchObject({ ok: true });
    expect(await box.run("show", "HEAD:report.md")).toBe("stage output");
  } finally {
    fs.writeFileSync(released, "");
    if (child) await stopFixtureProcess(child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test.each([true, false])("controller commit retains foreign index custody acquired after validation (read-write: %s)", async (allowCommit) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    const lock = path.join(box.repo, ".git", "index.lock");
    let reads = 0;
    let commitIntents = 0;
    const control = { beforeCommit: () => { commitIntents++; } };
    const exec: ExecPort = async (command, args, cwd, env) => {
      const result = await box.exec(command, args, cwd, env);
      if (args[0] === "write-tree" && ++reads === 2) fs.writeFileSync(lock, "foreign writer custody\n", { flag: "wx" });
      return result;
    };
    expect(await commitPipelineStage(subject, "audit", allowCommit, exec, ["report.md"], subject.lastPassedCommit, undefined, control))
      .toMatchObject({ ok: false, deferred: true });
    expect(commitIntents).toBe(0);
    expect(fs.readFileSync(lock, "utf8")).toBe("foreign writer custody\n");
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.lastPassedCommit);
    fs.unlinkSync(lock); // Only this fixture's writer releases its custody.
    expect(await commitPipelineStage(subject, "audit", allowCommit, box.exec, ["report.md"], subject.lastPassedCommit, undefined, control))
      .toMatchObject({ ok: true });
    expect(commitIntents).toBe(1);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([true, false])("controller commit fences hook tree changes and runs every commit hook (read-write: %s)", async (allowCommit) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.baseBranch = "main";
    subject.baseRef = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "new main content"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    await box.run("update-ref", "refs/remotes/origin/main", subject.lastPassedCommit);
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    const hooks = path.join(box.repo, ".git", "hooks");
    const marker = path.join(box.repo, "hook-order");
    await box.run("config", "core.hooksPath", hooks);
    for (const hook of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]) {
      fs.writeFileSync(path.join(hooks, hook), `#!/bin/sh\necho ${hook} >> hook-order\n`
        + (hook === "pre-commit" ? `git restore --source=${subject.baseRef} --staged --worktree -- source.ts\n` : ""), { mode: 0o755 });
    }
    expect(await commitPipelineStage(subject, "audit", allowCommit, box.exec, ["report.md"], subject.lastPassedCommit))
      .toMatchObject({ ok: false, deferred: true });
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.lastPassedCommit);
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 2;");
    expect(await box.run("show", ":source.ts")).toBe("export const value = 1;");
    expect(fs.readFileSync(marker, "utf8")).toBe("pre-commit\nprepare-commit-msg\ncommit-msg\npost-commit\n");
    expect(fs.existsSync(path.join(box.repo, ".git", "index.lock"))).toBe(false);
    await box.run("restore", "--source=HEAD", "--staged", "--worktree", "--", "source.ts");
    fs.unlinkSync(marker);
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho pre-commit >> hook-order\n", { mode: 0o755 });
    // The markers are hook evidence, rather than declared stage output.
    fs.appendFileSync(path.join(box.repo, ".git", "info", "exclude"), "\nhook-order\n");
    expect(await commitPipelineStage(subject, "audit", allowCommit, box.exec, ["report.md"], subject.lastPassedCommit))
      .toMatchObject({ ok: true });
    expect(fs.readFileSync(marker, "utf8")).toBe("pre-commit\nprepare-commit-msg\ncommit-msg\npost-commit\n");
    expect(await box.run("show", "HEAD:source.ts")).toBe("export const value = 2;");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("controller commit refuses a branch movement while its immutable commit object is written", async () => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const concurrent = await box.exec("git", ["commit-tree", await box.run("rev-parse", "HEAD^{tree}"),
      "-p", subject.lastPassedCommit, "-m", "concurrent writer"], box.repo, controllerCommitIdentityEnv());
    expect(concurrent.code).toBe(0);
    const moved = concurrent.stdout.trim();
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    const exec: ExecPort = async (command, args, cwd, env) => {
      if (args[0] === "commit-tree" || args[0] === "commit") await box.run("update-ref", "refs/heads/main", moved, subject.lastPassedCommit);
      return box.exec(command, args, cwd, env);
    };
    expect(await commitPipelineStage(subject, "build", true, exec)).toMatchObject({ ok: false, deferred: true });
    expect(await box.run("rev-parse", "HEAD")).toBe(moved);
    expect(await box.run("show", ":report.md")).toBe("stage output");
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe("stage output\n");
    expect(fs.existsSync(path.join(box.repo, ".git", "index.lock"))).toBe(false);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("controller settlement refuses a branch switch inside a commit hook", async () => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.baseRef = subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    await box.run("branch", "other");
    fs.writeFileSync(path.join(box.repo, "report.md"), "stage output\n");
    const hooks = path.join(box.repo, ".git", "hooks");
    await box.run("config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), '#!/bin/sh\nexport GIT_DIR="$(git rev-parse --absolute-git-dir)"\ngit symbolic-ref HEAD refs/heads/other\n', { mode: 0o755 });
    expect(await commitPipelineStage(subject, "build", true, box.exec)).toMatchObject({ ok: false, deferred: true });
    expect(await box.run("rev-parse", "refs/heads/main")).toBe(subject.lastPassedCommit);
    expect(await box.run("rev-parse", "refs/heads/other")).toBe(subject.lastPassedCommit);
    expect(await box.run("show", ":report.md")).toBe("stage output");
    expect(fs.existsSync(path.join(box.repo, ".git", "index.lock"))).toBe(false);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["missing", "malformed", "nonce", "tree", "newer-changes"] as const)("owned output recovery refuses %s proof and preserves the checkout", async (change) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo;
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "report.md"), "owned output\n");
    const receiptFile = path.join(box.root, "stage-commit.json");
    const committed = await commitPipelineStage(subject, "audit", false, box.exec, ["report.md"], subject.lastPassedCommit, receiptFile);
    expect(committed.ok).toBe(true);
    if (change === "missing") fs.unlinkSync(receiptFile);
    if (change === "malformed") fs.writeFileSync(receiptFile, "{torn receipt");
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid"];
    if (change === "nonce") await box.run(...identity, "commit", "--amend", "-m", "unowned replacement");
    if (change === "tree") {
      fs.writeFileSync(path.join(box.repo, "report.md"), "different output\n");
      await box.run("add", "report.md"); await box.run(...identity, "commit", "--amend", "--no-edit");
    }
    if (change === "newer-changes") fs.writeFileSync(path.join(box.repo, "report.md"), "newer output\n");
    const head = await box.run("rev-parse", "HEAD");
    const content = fs.readFileSync(path.join(box.repo, "report.md"), "utf8");
    expect(await commitPipelineStage(subject, "audit", false, box.exec, ["report.md"], subject.lastPassedCommit, receiptFile)).toMatchObject({ ok: false });
    expect(await box.run("rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(box.repo, "report.md"), "utf8")).toBe(content);
    if (change === "malformed") expect(fs.readFileSync(receiptFile, "utf8")).toBe("{torn receipt");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("artifact protection uses the supplied asynchronous executor and refuses cancellation", async () => {
  const box = await isolatedIdentityRepo();
  const subject = pipeline(); subject.worktreeDir = box.repo;
  subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const exec: ExecPort = async (command, args, cwd, env, options) => {
    if (args.includes("--show-toplevel")) {
      entered(); await held;
      expect(options?.timeoutMs).toBe(10_000);
      return { code: null, stdout: "", stderr: "command cancelled" };
    }
    return await box.exec(command, args, cwd, env);
  };
  const work = commitPipelineStage(subject, "audit", false, exec);
  try {
    expect(await Promise.race([checking.then(() => "checking"), work.then(() => "completed")])).toBe("checking");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    release(); expect(await work).toMatchObject({ ok: false, error: expect.stringContaining("controller artifact") });
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.lastPassedCommit);
  } finally { release(); await work; fs.rmSync(box.root, { recursive: true, force: true }); }
});

async function allowMarkdownArtifacts(box: Awaited<ReturnType<typeof isolatedIdentityRepo>>) {
  fs.writeFileSync(path.join(box.repo, ".gitignore"), "!*/\n!*.md\n");
  fs.mkdirSync(path.join(box.repo, ".artifacts", "pipeline-stage-inputs"), { recursive: true });
  fs.writeFileSync(path.join(box.repo, ".artifacts", "pipeline-stage-inputs", ".gitignore"), "!*.md\n");
  (await box.run("add", ".gitignore", ".artifacts/pipeline-stage-inputs/.gitignore"));
  (await box.run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "allow markdown files"));
}

async function stagePrivateHandoffs(box: Awaited<ReturnType<typeof isolatedIdentityRepo>>) {
  const handoffs = path.join(box.repo, ".artifacts", "pipeline-stage-inputs");
  const output = path.join(handoffs, "previous-output-digest.md");
  const specification = path.join(handoffs, "specification-digest.md");
  fs.writeFileSync(output, "previous stage output\n".repeat(2000));
  fs.writeFileSync(specification, "private stage specification\n".repeat(2000));
  (await box.run("add", "-A"));
  expect((await box.run("diff", "--cached", "--name-only"))).toContain(".artifacts/pipeline-stage-inputs/previous-output-digest.md");
  return { output, specification };
}

test("read-write settlement removes pre-staged controller artifacts from the commit and keeps stage work", async () => {
  const box = await isolatedIdentityRepo();
  try {
    (await allowMarkdownArtifacts(box));
    const handoffs = (await stagePrivateHandoffs(box));
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    (await box.run("add", "-A"));

    const subject = pipeline();
    subject.worktreeDir = box.repo;
    expect((await commitPipelineStage(subject, "build", true, box.exec)).ok).toBe(true);

    expect((await box.run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).split("\n")).toEqual(["source.ts"]);
    expect((await box.run("diff", "--cached", "--name-only"))).toBe("");
    expect(fs.readFileSync(handoffs.output, "utf8")).toBe("previous stage output\n".repeat(2000));
    expect(fs.readFileSync(handoffs.specification, "utf8")).toBe("private stage specification\n".repeat(2000));
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test.each([
  { label: "read-write changes", allowCommit: true, output: false, changed: true },
  { label: "read-write no change", allowCommit: true, output: false, changed: false },
  { label: "read-only no outputs", allowCommit: false, output: false, changed: false },
  { label: "read-only unchanged output", allowCommit: false, output: true, changed: false },
  { label: "read-only changed output", allowCommit: false, output: true, changed: true },
].flatMap((mode) => [true, false].map((staged) => ({ ...mode, staged }))))("$label settlement protects nested structured handoffs (staged=$staged) before stage and ordinary worker commits", async ({ allowCommit, output, changed, staged }) => {
  const box = await isolatedIdentityRepo();
  try {
    (await box.run("config", "user.name", "Fixture"));
    (await box.run("config", "user.email", "noreply@example.invalid"));
    if (output) {
      fs.mkdirSync(path.join(box.repo, "reports"));
      fs.writeFileSync(path.join(box.repo, "reports/audit.md"), "baseline audit\n");
      (await box.run("add", "reports/audit.md"));
      (await box.run("commit", "-m", "baseline audit"));
    }
    const cwd = path.join(box.repo, "package");
    fs.mkdirSync(cwd);
    const { composeStructuredFirstMessage } = await import("@/lib/runtime/structuredFirstMessage");
    const input = "PRIVATE_NESTED_SETTLEMENT_SENTINEL\n" + "Full context\n".repeat(3_000);
    const delivered = (await composeStructuredFirstMessage(input, cwd));
    const file = delivered.match(/Full structured first message file: (.+)\n/)?.[1];
    if (staged) (await box.run("add", "-f", path.relative(box.repo, file!)));
    else fs.unlinkSync(path.join(path.dirname(file!), ".gitignore"));
    const head = (await box.run("rev-parse", "HEAD"));
    const work = output ? "reports/audit.md" : "source.ts";
    if (changed) fs.writeFileSync(path.join(box.repo, work), "worker result\n");
    const subject = pipeline();
    subject.worktreeDir = box.repo;
    const result = (await commitPipelineStage(subject, "build", allowCommit, box.exec, output ? [work] : [], head));
    expect(result).toMatchObject({ ok: true });
    expect((await box.run("diff", "--cached", "--name-only"))).toBe("");
    expect((await box.run("ls-files", "--", "package/.artifacts/pipeline-stage-inputs"))).toBe("");
    expect(fs.readFileSync(file!, "utf8")).toBe(input);
    if (changed) expect((await box.run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"))).toBe(work);
    else expect((await box.run("rev-parse", "HEAD"))).toBe(head);
    fs.writeFileSync(path.join(box.repo, "source.ts"), "ordinary worker result\n");
    (await box.run("add", "-A"));
    (await box.run("commit", "-m", "ordinary worker change"));
    expect((await box.run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"))).toBe("source.ts");
    expect((await box.run("show", "--format=", "HEAD"))).not.toContain("PRIVATE_NESTED_SETTLEMENT_SENTINEL");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test.each([
  { label: "read-write", allowCommit: true, declaredOutputs: [] as string[] },
  { label: "read-only without outputs", allowCommit: false, declaredOutputs: [] as string[] },
  { label: "read-only with an unchanged declared output", allowCommit: false, declaredOutputs: ["reports/audit.md"] },
])("a successful no-change $label settlement unstages private handoffs before ordinary worker commits", async ({ allowCommit, declaredOutputs }) => {
  const box = await isolatedIdentityRepo();
  try {
    (await allowMarkdownArtifacts(box));
    if (declaredOutputs.length > 0) {
      fs.mkdirSync(path.join(box.repo, "reports"), { recursive: true });
      fs.writeFileSync(path.join(box.repo, "reports/audit.md"), "unchanged audit\n");
      (await box.run("add", "reports/audit.md"));
      (await box.run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "add audit output"));
    }
    (await stagePrivateHandoffs(box));

    const subject = pipeline();
    subject.worktreeDir = box.repo;
    const head = (await box.run("rev-parse", "HEAD"));
    expect((await commitPipelineStage(subject, "build", allowCommit, box.exec, declaredOutputs, head))).toEqual({ ok: true, sha: head });
    expect((await box.run("diff", "--cached", "--name-only"))).toBe("");

    fs.writeFileSync(path.join(box.repo, ".artifacts", "pipeline-stage-inputs", ".gitignore"), "*\n");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    (await box.run("add", "-A"));
    (await box.run("-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "ordinary worker commit"));
    const committed = (await box.run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).split("\n");
    expect(committed).toContain("source.ts");
    expect(committed).not.toContain(".artifacts/pipeline-stage-inputs/previous-output-digest.md");
    expect(committed).not.toContain(".artifacts/pipeline-stage-inputs/specification-digest.md");
    expect((await box.run("diff", "--cached", "--name-only"))).toBe("");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("read-only settlement commits its declared output without pre-staged controller artifacts", async () => {
  const box = await isolatedIdentityRepo();
  try {
    (await allowMarkdownArtifacts(box));
    const handoffs = (await stagePrivateHandoffs(box));
    fs.mkdirSync(path.join(box.repo, "reports"));
    fs.writeFileSync(path.join(box.repo, "reports", "audit.md"), "audited\n");
    (await box.run("add", "-A"));

    const subject = pipeline();
    subject.worktreeDir = box.repo;
    subject.lastPassedCommit = (await box.run("rev-parse", "HEAD"));
    expect((await commitPipelineStage(subject, "audit", false, box.exec, ["reports/audit.md"])).ok).toBe(true);

    expect((await box.run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).split("\n")).toEqual(["reports/audit.md"]);
    expect((await box.run("diff", "--cached", "--name-only"))).toBe("");
    expect(fs.readFileSync(handoffs.output, "utf8")).toBe("previous stage output\n".repeat(2000));
    expect(fs.readFileSync(handoffs.specification, "utf8")).toBe("private stage specification\n".repeat(2000));
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("read-only declared output commits with no host Git identity and leaves config untouched", async () => {
  const box = (await isolatedIdentityRepo());
  try {
    const subject = pipeline();
    subject.worktreeDir = box.repo;
    subject.lastPassedCommit = (await box.run("rev-parse", "HEAD"));
    expect((await box.exec("git", ["var", "GIT_AUTHOR_IDENT"], box.repo)).code).not.toBe(0);
    expect((await box.exec("git", ["var", "GIT_COMMITTER_IDENT"], box.repo)).code).not.toBe(0);
    fs.mkdirSync(path.join(box.repo, "reports"));
    fs.writeFileSync(path.join(box.repo, "reports", "audit.md"), "audited\n");

    const result = (await commitPipelineStage(subject, "audit", false, box.exec, ["reports/audit.md"]));
    expect(result.ok).toBe(true);
    expect((await box.run("show", "--name-only", "--format=", "HEAD"))).toBe("reports/audit.md");
    expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
      [fixtureForgeAccount.login, fixtureNoreply, fixtureForgeAccount.login, fixtureNoreply].join("\n"),
    );
    expect((await box.exec("git", ["config", "--local", "--get", "user.name"], box.repo)).code).not.toBe(0);
    expect((await box.exec("git", ["config", "--local", "--get", "user.email"], box.repo)).code).not.toBe(0);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test.each([false, true])("read-only output uses owner noreply despite personal Git config (role-specific: %s) and passes publication", async (roleSpecific) => {
  const box = (await isolatedIdentityRepo());
  try {

    const email = ["configured", "example.invalid"].join("@");
    (await box.run("config", "--local", "user.name", "Configured Test"));
    (await box.run("config", "--local", "user.email", email));
    if (roleSpecific) {
      for (const role of ["author", "committer"]) {
        (await box.run("config", "--local", `${role}.name`, `Configured ${role}`));
        (await box.run("config", "--local", `${role}.email`, [role, "example.invalid"].join("@")));
      }
    }
    const configBefore = (await box.run("config", "--local", "--list"));
    const subject = pipeline();
    subject.worktreeDir = box.repo;
    subject.lastPassedCommit = (await box.run("rev-parse", "HEAD"));
    fs.mkdirSync(path.join(box.repo, "reports"));
    fs.writeFileSync(path.join(box.repo, "reports", "audit.md"), "audited\n");

    expect((await commitPipelineStage(subject, "audit", false, box.exec, ["reports/audit.md"])).ok).toBe(true);
    expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
      ["Configured Test", fixtureNoreply, "Configured Test", fixtureNoreply].join("\n"),
    );
    expect((await box.run("config", "--local", "--get", "user.email"))).toBe(email);
    expect((await box.run("config", "--local", "--get", "user.name"))).toBe("Configured Test");
    expect((await box.run("config", "--local", "--list"))).toBe(configBefore);
    const publication = (await box.exec(process.execPath, [
      path.resolve("scripts/privacy-publication-gate.ts"), "--repository", box.repo,
      "--base", subject.lastPassedCommit, "--check-commits",
    ], box.repo));
    expect(publication.stdout + publication.stderr).toContain("PRIVACY GATE: PASS");
    expect(publication.code).toBe(0);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("controller stage commit overrides inherited identities and leaves agent commits untouched", async () => {
  const box = (await isolatedIdentityRepo());
  try {
    const authorEmail = ["author", "example.invalid"].join("@");
    const committerEmail = ["committer", "example.invalid"].join("@");
    Object.assign(box.env, {
      GIT_AUTHOR_NAME: "Environment Author", GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: "Environment Committer", GIT_COMMITTER_EMAIL: committerEmail,
    });
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    const subject = pipeline();
    subject.worktreeDir = box.repo;

    expect((await commitPipelineStage(subject, "build", true, box.exec)).ok).toBe(true);
    expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
      [fixtureForgeAccount.login, fixtureNoreply, fixtureForgeAccount.login, fixtureNoreply].join("\n"),
    );
    (await box.run("commit", "--allow-empty", "-m", "agent work"));
    expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
      ["Environment Author", authorEmail, "Environment Committer", committerEmail].join("\n"),
    );
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("read-only stage records a declared report without granting source commits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-read-only-output-"));
  try {
    (await git(root, "init", "--initial-branch=main"));
    (await git(root, "config", "user.email", "pipeline-test"));
    (await git(root, "config", "user.name", "Pipeline Test"));
    (await git(root, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(root, "source.ts"), "export const value = 1;\n");
    (await git(root, "add", "source.ts"));
    (await git(root, "commit", "-m", "initial"));

    const subject = pipeline();
    subject.worktreeDir = root;
    subject.lastPassedCommit = (await git(root, "rev-parse", "HEAD"));
    fs.mkdirSync(path.join(root, "reports"));
    fs.writeFileSync(path.join(root, "reports", "audit.md"), "audited\n");

    expect(fs.readFileSync(path.join(root, "reports", "audit.md"), "utf8")).toBe("audited\n");
    const result = (await commitPipelineStage(subject, "audit", false, realExec, ["reports/audit.md"]));
    expect(result.ok).toBeTrue();
    expect((await git(root, "show", "--name-only", "--format=", "HEAD"))).toBe("reports/audit.md");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { label: "read-write", allowCommit: true },
  { label: "read-only", allowCommit: false },
])("$label settlement leaves an ignored declared report untracked", async ({ allowCommit }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-ignored-output-"));
  try {
    (await git(root, "init", "--initial-branch=main"));
    (await git(root, "config", "user.email", "pipeline-test"));
    (await git(root, "config", "user.name", "Pipeline Test"));
    (await git(root, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(root, ".gitignore"), "reports/\n");
    fs.writeFileSync(path.join(root, "source.ts"), "export const value = 1;\n");
    (await git(root, "add", ".gitignore", "source.ts"));
    (await git(root, "commit", "-m", "initial"));

    const subject = pipeline();
    subject.worktreeDir = root;
    subject.lastPassedCommit = (await git(root, "rev-parse", "HEAD"));
    const head = subject.lastPassedCommit;
    fs.mkdirSync(path.join(root, "reports"));
    fs.writeFileSync(path.join(root, "reports", "audit.md"), "audited\n");

    expect((await git(root, "status", "--porcelain"))).toBe("");
    const result = (await commitPipelineStage(subject, "audit", allowCommit, realExec, ["reports/audit.md"]));
    expect(result).toEqual({ ok: true, sha: head });
    expect((await git(root, "ls-files", "--", "reports/audit.md"))).toBe("");
    expect((await git(root, "rev-parse", "HEAD"))).toBe(head);
    expect(fs.readFileSync(path.join(root, "reports", "audit.md"), "utf8")).toBe("audited\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { label: "read-write", allowCommit: true, mutateAfterListing: 1 },
  { label: "read-only", allowCommit: false, mutateAfterListing: 2 },
])("$label settlement refuses an output that becomes ignored after discovery", async ({ allowCommit, mutateAfterListing }) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline();
    subject.worktreeDir = box.repo;
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const output = path.join(box.repo, "new.md");
    fs.writeFileSync(output, "stage output\n");
    let listings = 0;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      const result = await box.exec(command, args, cwd, env, options);
      if (command === "git" && args[0] === "ls-files" && args.includes("--others")) {
        listings += 1;
        if (listings === mutateAfterListing) fs.appendFileSync(path.join(box.repo, ".git", "info", "exclude"), "\n/new.md\n");
      }
      return result;
    };

    const result = await commitPipelineStage(subject, "audit", allowCommit, exec, ["new.md"]);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("new.md") });
    expect(await box.run("rev-parse", "HEAD")).toBe(subject.lastPassedCommit);
    expect(await box.run("ls-files", "--", "new.md")).toBe("");
    expect(await box.run("ls-files", "--others", "--exclude-standard", "--", "new.md")).toBe("");
    expect(fs.readFileSync(output, "utf8")).toBe("stage output\n");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("a declared output directory leaves ignored descendants alone", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-output-directory-"));
  try {
    (await git(root, "init", "--initial-branch=main"));
    (await git(root, "config", "user.email", "pipeline-test"));
    (await git(root, "config", "user.name", "Pipeline Test"));
    (await git(root, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(root, ".gitignore"), "reports/private/\n");
    (await git(root, "add", ".gitignore"));
    (await git(root, "commit", "-m", "initial"));
    const subject = pipeline();
    subject.worktreeDir = root;
    subject.lastPassedCommit = (await git(root, "rev-parse", "HEAD"));
    fs.mkdirSync(path.join(root, "reports", "private"), { recursive: true });
    fs.writeFileSync(path.join(root, "reports", "audit.md"), "audited\n");
    fs.writeFileSync(path.join(root, "reports", "private", "sentinel.txt"), "leave alone\n");

    expect((await commitPipelineStage(subject, "audit", false, realExec, ["reports"]))).toMatchObject({ ok: true });
    expect((await git(root, "show", "--name-only", "--format=", "HEAD"))).toBe("reports/audit.md");
    expect(fs.readFileSync(path.join(root, "reports", "private", "sentinel.txt"), "utf8")).toBe("leave alone\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("read-only stage refuses source edits beside a declared report", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-read-only-source-"));
  try {
    (await git(root, "init", "--initial-branch=main"));
    (await git(root, "config", "user.email", "pipeline-test"));
    (await git(root, "config", "user.name", "Pipeline Test"));
    (await git(root, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(root, "source.ts"), "export const value = 1;\n");
    (await git(root, "add", "source.ts"));
    (await git(root, "commit", "-m", "initial"));

    const subject = pipeline();
    subject.worktreeDir = root;
    subject.lastPassedCommit = (await git(root, "rev-parse", "HEAD"));
    fs.mkdirSync(path.join(root, "reports"));
    fs.writeFileSync(path.join(root, "reports", "audit.md"), "audited\n");
    fs.writeFileSync(path.join(root, "source.ts"), "export const value = 2;\n");

    expect((await commitPipelineStage(subject, "audit", false, realExec, ["reports/audit.md"]))).toEqual({
      ok: false,
      error: "read-only stage audit modified undeclared worktree paths",
    });
    expect((await git(root, "rev-parse", "HEAD"))).toBe(subject.lastPassedCommit);
    expect((await git(root, "status", "--porcelain"))).toContain("source.ts");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("read-only stage refuses an agent-created commit even when it contains only a declared report", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-read-only-commit-"));
  try {
    (await git(root, "init", "--initial-branch=main"));
    (await git(root, "config", "user.email", "pipeline-test"));
    (await git(root, "config", "user.name", "Pipeline Test"));
    (await git(root, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(root, "source.ts"), "export const value = 1;\n");
    (await git(root, "add", "source.ts"));
    (await git(root, "commit", "-m", "initial"));

    const subject = pipeline();
    subject.worktreeDir = root;
    subject.lastPassedCommit = (await git(root, "rev-parse", "HEAD"));
    fs.mkdirSync(path.join(root, "reports"));
    fs.writeFileSync(path.join(root, "reports", "audit.md"), "audited\n");
    (await git(root, "add", "reports/audit.md"));
    (await git(root, "commit", "-m", "agent commit"));

    expect((await commitPipelineStage(subject, "audit", false, realExec, ["reports/audit.md"]))).toEqual({
      ok: false,
      error: "read-only stage audit created a commit",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("review retry preserves a local additive repair that is ahead of origin (#522)", async () => {
  const subject = pipeline();
  const remoteHead = "a".repeat(40);
  const localRepair = "b".repeat(40);
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "branch") return { code: 0, stdout: `${subject.branch}\n`, stderr: "" };
    if (args[0] === "ls-remote") return { code: 0, stdout: `${remoteHead}\trefs/heads/${subject.branch}\n`, stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { code: 0, stdout: `${localRepair}\n`, stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${remoteHead}\n`, stderr: "" };
    if (args[0] === "merge-base" && args[2] === remoteHead) return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "merge-base") return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  expect((await synchronizePipelineRetryHead(subject, exec))).toEqual({ ok: true, sha: localRepair });
  expect(calls.some((call) => call.startsWith("git merge --ff-only"))).toBe(false);
  expect(calls.some((call) => call.includes("reset --hard"))).toBe(false);
});

test("issue 533: manual review retry never resets clean remote 8232d71 to stale a88ddee", async () => {
  const subject = pipeline();
  const synchronizedHead = "8232d71c8f1fb62f972d5f68163f15c244e0f358";
  subject.lastPassedCommit = "a88ddeeef4c2f173be867c775994997e22ab2c5b";
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "branch") return { code: 0, stdout: `${subject.branch}\n`, stderr: "" };
    if (args[0] === "ls-remote") return { code: 0, stdout: `${synchronizedHead}\trefs/heads/${subject.branch}\n`, stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${synchronizedHead}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  expect((await synchronizePipelineRetryHead(subject, exec))).toEqual({ ok: true, sha: synchronizedHead });
  expect(calls.some((call) => call.includes("reset --hard"))).toBe(false);
  expect(calls.some((call) => call.startsWith("git merge "))).toBe(false);
});

test("review retry preserves an ignored declared output when the remote repair starts tracking it", async () => {
  const box = (await publishSandbox());
  const other = path.join(box.root, "other");
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, ".gitignore"), "report.md\n");
    (await git(box.subject.worktreeDir, "add", ".gitignore"));
    (await git(box.subject.worktreeDir, "commit", "-m", "ignore report"));
    const local = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: local })).toMatchObject({ ok: true });
    fs.writeFileSync(path.join(box.subject.worktreeDir, "report.md"), "local declared output\n");
    expect((await git(box.subject.worktreeDir, "status", "--porcelain"))).toBe("");

    (await git(box.root, "clone", box.origin, other));
    (await git(other, "config", "user.name", "Fixture"));
    (await git(other, "config", "user.email", "noreply"));
    (await git(other, "config", "commit.gpgSign", "false"));
    (await git(other, "checkout", box.subject.branch));
    fs.writeFileSync(path.join(other, "report.md"), "remote repair\n");
    (await git(other, "add", "-f", "report.md"));
    (await git(other, "commit", "-m", "publish repair"));
    (await git(other, "push", "origin", box.subject.branch));

    const result = (await synchronizePipelineRetryHead(box.subject, realExec));
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "report.md"), "utf8")).toBe("local declared output\n");
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(local);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("a real dirty worktree reports its uncommitted paths and keeps every one of them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-close-"));
  const repo = path.join(root, "repo");
  try {
    fs.mkdirSync(repo);
    (await git(repo, "init", "--initial-branch=main"));
    (await git(repo, "config", "user.email", "pipeline-test@example.com"));
    (await git(repo, "config", "user.name", "Pipeline Test"));
    (await git(repo, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    fs.writeFileSync(path.join(repo, "renamed.txt"), "moved\n");
    (await git(repo, "add", "-A"));
    (await git(repo, "commit", "-m", "base"));

    fs.writeFileSync(path.join(repo, "tracked.txt"), "stage work in progress\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "never discard me\n");
    (await git(repo, "mv", "renamed.txt", "moved.txt"));

    const subject = pipeline();
    subject.worktreeDir = repo;
    const changes = (await pipelineWorktreeChanges(subject, realExec));

    expect(changes).toEqual({ ok: true, paths: ["moved.txt", "tracked.txt", "untracked.txt"], truncated: false });
    /* Reading the worktree must never mutate it: the close preserves the work. */
    expect(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8")).toBe("never discard me\n");
    expect(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8")).toBe("stage work in progress\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktree change reporting truncates long lists and surfaces an unreadable worktree", async () => {
  const many: ExecPort = () => ({
    code: 0,
    stdout: Array.from({ length: 22 }, (_, index) => `?? file-${index}.txt`).join("\n"),
    stderr: "",
  });
  const reported = (await pipelineWorktreeChanges(pipeline(), many, 20));
  expect(reported).toMatchObject({ ok: true, truncated: true });
  expect(reported.ok && reported.paths).toHaveLength(20);

  const missing: ExecPort = () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
  expect((await pipelineWorktreeChanges(pipeline(), missing))).toEqual({
    ok: false,
    error: "checking the pipeline worktree: fatal: not a git repository",
  });
});

/* --- publishPipelineBranch (#729): the orchestrator owns publication ------- */

interface PublishSandbox {
  root: string;
  origin: string;
  repo: string;
  subject: Pipeline;
  commit: (name: string, body: string) => Promise<string>;
  originHead: () => Promise<string>;
}

async function publishSandbox(withOrigin = true): Promise<PublishSandbox> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-publish-"));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  (await git(repo, "init", "--initial-branch=main"));
  const identity = controllerCommitIdentityEnv();
  (await git(repo, "config", "user.email", identity.GIT_AUTHOR_EMAIL!));
  (await git(repo, "config", "user.name", identity.GIT_AUTHOR_NAME!));
  (await git(repo, "config", "commit.gpgSign", "false"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  (await git(repo, "add", "base.txt"));
  (await git(repo, "commit", "-m", "base"));
  if (withOrigin) {
    (await git(root, "init", "--bare", "--initial-branch=main", origin));
    (await git(repo, "remote", "add", "origin", origin));
    (await git(repo, "push", "-u", "origin", "main"));
  }

  const subject = pipeline();
  subject.repoDir = repo;
  subject.worktreeDir = path.join(root, "repo-pipeline-12345678");
  subject.baseBranch = "main";
  subject.baseRef = (await git(repo, "rev-parse", "HEAD"));
  subject.lastPassedCommit = subject.baseRef;
  const provisioned = (await provisionPipelineWorktree(subject, realExec));
  if (!provisioned.ok) throw new Error(provisioned.error);
  subject.delivery!.target.remote = withOrigin ? origin : "";
  savePipelines([subject]);

  return {
    root,
    origin,
    repo,
    subject,
    commit: async (name, body) => {
      fs.writeFileSync(path.join(subject.worktreeDir, name), body);
      (await git(subject.worktreeDir, "add", "-A"));
      (await git(subject.worktreeDir, "commit", "-m", `stage ${name}`));
      return (await git(subject.worktreeDir, "rev-parse", "HEAD"));
    },
    originHead: async () => {
      const listed = (await git(subject.worktreeDir, "ls-remote", "--heads", "origin", `refs/heads/${subject.branch}`));
      return listed.split(/\s+/)[0] ?? "";
    },
  };
}

test.each(["author", "committer", "name", "quoted mailbox", "forge single parent", "policy added by lane"] as const)(
  "publication refuses an inadmissible %s identity before a push", async kind => {
    const box = await publishSandbox();
    try {
      const personal = ["person", "example.invalid"].join("@");
      const commit = async (identity: Partial<NodeJS.ProcessEnv>) => {
        const cwd = box.subject.worktreeDir;
        expect(await realExec("git", ["commit", "--allow-empty", "-m", "new work"], cwd,
          { ...controllerCommitIdentityEnv(), ...identity })).toMatchObject({ code: 0 });
        return git(cwd, "rev-parse", "HEAD");
      };
      if (kind === "policy added by lane") {
        const cwd = box.subject.worktreeDir;
        fs.mkdirSync(path.join(cwd, "scripts"));
        fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
        fs.writeFileSync(path.join(cwd, "scripts/privacy-known-value-fingerprints.json"), "{}");
        await git(cwd, "add", "package.json", "scripts");
      }
      const identity: Partial<NodeJS.ProcessEnv> = kind === "name" ? { GIT_AUTHOR_NAME: `Person (${personal})` }
        : kind === "committer" ? { GIT_COMMITTER_EMAIL: personal }
        : kind === "forge single parent" ? { GIT_COMMITTER_EMAIL: ["noreply", "github.com"].join("@") }
        : kind === "quoted mailbox" ? { GIT_AUTHOR_EMAIL: ['"fixture"', "users.noreply.github.com"].join("@") }
        : { GIT_AUTHOR_EMAIL: personal };
      const sha = await commit(identity);
      const field = kind === "forge single parent" || kind === "committer" ? "committer" : "author";
      const result = await publishPipelineBranch(box.subject, realExec, { acceptedSha: sha });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`${shortId(sha)} ${field} identity`) });
      expect(JSON.stringify(result)).not.toContain(personal);
      expect(await box.originHead()).toBe("");
    } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
  });

test("publication excludes the remote base and lane tips and admits a forge committer on a merge", async () => {
  const box = await publishSandbox();
  try {
    const branch = box.subject.delivery!.target.branch;
    const cwd = box.subject.worktreeDir;
    const personal = ["person", "example.invalid"].join("@");
    for (const [repo, ref] of [[box.repo, "refs/heads/main"], [cwd, branch]]) {
      expect(await realExec("git", ["commit", "--allow-empty", "-m", "already published"], repo,
        { ...controllerCommitIdentityEnv(), GIT_AUTHOR_EMAIL: personal, GIT_COMMITTER_EMAIL: personal })).toMatchObject({ code: 0 });
      await git(repo, "push", "origin", `HEAD:${ref}`);
    }
    const upperCaseHost = fixtureNoreply.split("@").map((part, index) => index === 1 ? part.toUpperCase() : part).join("@");
    const upstream = await git(box.repo, "rev-parse", "HEAD");
    expect(await realExec("git", ["merge", "--no-ff", "-m", "merge upstream", upstream], cwd, {
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: upperCaseHost,
      GIT_COMMITTER_NAME: "Forge", GIT_COMMITTER_EMAIL: ["noreply", "github.com"].join("@"),
    })).toMatchObject({ code: 0 });
    const sha = await git(cwd, "rev-parse", "HEAD");
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: sha })).toMatchObject({ ok: true, remote: "published", sha });
    expect(await box.originHead()).toBe(sha);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

async function seedSuccessorPublication(box: PublishSandbox, invalid?: "author" | "committer", base = "integration/release") {
  const { subject, origin } = box;
  const cwd = subject.worktreeDir;
  const branch = "topic/existing";
  const repository = "fixture-owner/fixture-repository";
  const remote = `ssh://git@${["github", "com"].join(".")}/${repository}.git`;
  const tree = await git(cwd, "rev-parse", "HEAD^{tree}");
  const identity = controllerCommitIdentityEnv();
  const personal = ["person", "example.invalid"].join("@");
  const historical = { GIT_AUTHOR_EMAIL: personal, GIT_COMMITTER_EMAIL: personal };
  const commit = async (name: string, parents: string[], override?: Partial<NodeJS.ProcessEnv>) => {
    const result = await realExec("git", ["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", name], cwd, {
      ...identity, ...override, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  const root = await commit("common history", []);
  const destination = await commit("published topic", [root], historical);
  const integration = await commit("published integration", [root], historical);
  const liveBase = await commit("live integration advance", [integration], historical);
  const merge = await commit("reconcile integration", [destination, liveBase]);
  const offending = invalid ? await commit("new lane ancestor", [merge],
    invalid === "author" ? { GIT_AUTHOR_EMAIL: personal } : { GIT_COMMITTER_EMAIL: personal }) : undefined;
  const accepted = offending ? await commit("compliant accepted tip", [offending]) : merge;
  const newer = await commit("later local work", [accepted]);
  const diverged = await commit("concurrent topic work", [destination]);
  const topicRef = `refs/heads/${branch}`;
  const baseRef = `refs/heads/${base}`;
  await git(cwd, "push", "--atomic", origin, `${destination}:${topicRef}`, `${liveBase}:${baseRef}`,
    ...(invalid ? [`${accepted}:refs/heads/unrelated`] : []));
  await git(cwd, "update-ref", `refs/heads/${subject.branch}`, accepted);
  subject.baseBranch = branch;
  subject.baseRef = destination;
  subject.lastPassedCommit = accepted;
  subject.delivery!.target = { repository: projectIdentityFromRemote(remote, cwd)!.project, remote, branch: topicRef, pr: 17 };
  const pr = { number: 17, state: "open", head: { ref: branch, sha: destination, repo: { full_name: repository } },
    base: { ref: base, sha: integration, repo: { full_name: repository } } };
  return { pr, remote, root, destination, integration, liveBase, accepted, offending, newer, diverged, topicRef, baseRef, personal };
}

test.each([
  ["normal linked lane", null],
  ["new author", "author identity"],
  ["new committer", "committer identity"],
  ["unlinked overlap", "author identity"],
  ["unavailable PR", "delivery pull request lookup failed"],
  ["wrong base repository", "pull request base repository does not match"],
  ["missing base repository", "pull request base repository does not match"],
  ["missing base branch", "pull request base branch is invalid"],
  ["base branch glob", "pull request base branch is invalid"],
  ["deleted base ref", "live pull request base tip could not be verified"],
  ["ambiguous base ref", "live pull request base tip could not be verified"],
  ["ambiguous destination ref", "the remote did not return exact branch tips"],
  ["base read timed out", "live pull request evidence is temporarily unavailable"],
  ["base transport failed", "live pull request evidence is temporarily unavailable"],
  ["final base read timed out", "live pull request evidence is temporarily unavailable"],
  ["other PR head", "pull request head does not match"],
  ["stale PR head", "pull request head does not match"],
  ["rewritten push remote", "delivery remote no longer matches"],
  ["destination moved during lookup", "publication destination changed during pull request verification"],
  ["destination moved after attribution", "pull request head does not match"],
  ["base moved after attribution", "live pull request base changed after attribution checks"],
  ["PR retargeted after attribution", "live pull request base changed after attribution checks"],
  ["PR retargeted during initial Git read", "live pull request base changed during verification"],
  ["HEAD moved after attribution", "the accepted revision changed after publication checks"],
  ["destination diverged", "the local and remote pipeline branches diverged"],
] as const)("successor publication verifies its actual PR base and destination (%s)", async (mode, diagnostic) => {
  const box = await publishSandbox();
  try {
    const invalid = mode === "new author" ? "author" : mode === "new committer" ? "committer" : undefined;
    const { pr, remote, root, destination, integration, liveBase, accepted, offending, newer, diverged, topicRef, baseRef, personal } =
      await seedSuccessorPublication(box, invalid);
    let expectedRemote = diagnostic ? destination : accepted;
    if (mode === "normal linked lane") {
      box.subject.baseBranch = pr.base.ref;
      box.subject.baseRef = integration;
    }
    if (mode === "unlinked overlap") delete box.subject.delivery!.target.pr;
    if (mode === "wrong base repository") pr.base.repo.full_name = "fixture-owner/other-repository";
    if (mode === "missing base repository") pr.base.repo.full_name = "";
    if (mode === "missing base branch") pr.base.ref = "";
    if (mode === "base branch glob") pr.base.ref = "integration/*";
    if (mode === "deleted base ref") await git(box.origin, "update-ref", "-d", baseRef);
    if (mode === "other PR head") pr.head.ref = "topic/other";
    if (mode === "stale PR head") pr.head.sha = root;
    if (mode === "destination diverged") {
      await git(box.subject.worktreeDir, "push", box.origin, `${diverged}:${topicRef}`);
      expectedRemote = diverged;
    }
    if (mode === "rewritten push remote") {
      await git(box.repo, "config", "url.https://github.com/fixture-owner/other-repository.git.pushInsteadOf", remote);
    }
    if (mode === "PR retargeted after attribution" || mode === "PR retargeted during initial Git read") {
      await git(box.origin, "update-ref", "refs/heads/integration/other", mode === "PR retargeted after attribution" ? liveBase : integration);
    }
    savePipelines([box.subject]);

    let prReads = 0;
    let baseReads = 0;
    let pushes = 0;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "gh") {
        expect(args).toEqual(["api", "repos/fixture-owner/fixture-repository/pulls/17", "--hostname", "github.com", "--method", "GET"]);
        prReads++;
        if (mode === "unavailable PR") return { code: 1, stdout: "", stderr: personal };
        if (mode === "destination moved during lookup") {
          await git(box.origin, "update-ref", topicRef, root, destination);
          expectedRemote = root;
        }
        return { code: 0, stdout: JSON.stringify(pr), stderr: "" };
      }
      if (command === "git" && args[0] === "push") {
        pushes++;
        expect(args).toEqual(["push", remote, `${accepted}:${topicRef}`]);
      }
      const baseRead = command === "git" && args[0] === "ls-remote" && args[1] === "--heads" && args[2] === "--";
      if (mode === "ambiguous destination ref" && command === "git" && args[0] === "ls-remote" && args.includes(topicRef)) {
        return { code: 0, stdout: `${destination}\t${topicRef}\n${root}\t${topicRef}\n`, stderr: "" };
      }
      if (baseRead) {
        baseReads++;
        if (mode === "ambiguous base ref") return { code: 0, stdout: `${destination}\t${topicRef}\n${liveBase}\t${baseRef}\n${integration}\t${baseRef}\n`, stderr: "" };
        if (mode === "base read timed out" || mode === "final base read timed out" && baseReads === 2) {
          return { code: null, signal: "SIGKILL", stdout: "", stderr: `command timed out after 5000ms: ${personal}` };
        }
        if (mode === "base transport failed") return { code: 128, stdout: "", stderr: `connection reset: ${personal}` };
      }
      // Route only transport to the synthetic bare repository. Git itself
      // still resolves the configured fetch and push URLs for the fence.
      const transport = command === "git" && ["ls-remote", "fetch", "push"].includes(args[0]!) && !args.includes("--get-url");
      const transportArgs = baseRead ? [...args.slice(0, 3), box.origin, ...args.slice(4)]
        : transport ? args.map(arg => arg === remote ? box.origin : arg) : args;
      const result = await realExec(command, transportArgs, cwd, env, options);
      if (baseRead && mode === "PR retargeted during initial Git read") pr.base.ref = "integration/other";
      if (baseRead && baseReads === 2 && mode === "HEAD moved after attribution") {
        await git(box.subject.worktreeDir, "update-ref", `refs/heads/${box.subject.branch}`, newer, accepted);
      }
      if (command === "git" && args[0] === "log") {
        if (mode === "base moved after attribution") await git(box.origin, "update-ref", baseRef, integration, liveBase);
        if (mode === "PR retargeted after attribution") pr.base.ref = "integration/other";
        if (mode === "destination moved after attribution") {
          await git(box.origin, "update-ref", topicRef, root, destination);
          pr.head.sha = root;
          expectedRemote = root;
        }
      }
      return result;
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: accepted });
    if (diagnostic) {
      if (mode === "base read timed out" || mode === "base transport failed" || mode === "final base read timed out") {
        expect(result).toMatchObject({ ok: true, sha: accepted, remote: "unreachable", detail: diagnostic });
        expect(findPipelineRecord(box.subject.id)?.delivery?.operation).toMatchObject({ state: "settled", result });
      } else {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining(offending ? `${shortId(offending)} ${diagnostic}` : diagnostic) });
      }
      expect(JSON.stringify(result)).not.toContain(personal);
    } else {
      expect(result).toMatchObject({ ok: true, remote: "published", sha: accepted });
      expect(prReads).toBe(mode === "normal linked lane" ? 0 : 4);
    }
    if (mode === "unlinked overlap" || mode === "rewritten push remote") expect(prReads).toBe(0);
    expect(pushes).toBe(diagnostic ? 0 : 1);
    expect(await git(box.origin, "rev-parse", topicRef)).toBe(expectedRemote);
    expect(await git(box.subject.worktreeDir, "rev-parse", "HEAD")).toBe(mode === "HEAD moved after attribution" ? newer : accepted);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([
  ["legacy success", false],
  ["receipt success", true],
  ["App-only PR receipt success", true],
  ["App PR read refused before transport", false],
  ["App PR read refused at transport", false],
  ["valid underscore base", false],
  ["base rewound during receipt gate", true],
  ["PR retargeted inside final Git read", false],
  ["PR base repository changed inside final Git read", false],
  ["base rewound during final forge confirmation", false],
  ["fetch rewrites after URL probe", false],
  ["HEAD moved during final PR read (legacy)", false],
  ["HEAD moved during final PR read (receipt)", true],
  ["destination rewound before discovery", false],
  ["destination deleted before discovery", false],
  ["destination repository changed before discovery", false],
  ["temporary loss of base read at transport", false],
] as const)("native successor transport fences the comparison (%s)", async (mode, receipt) => {
  const box = await publishSandbox();
  const previousEnv = { ...process.env };
  try {
    const { pr, remote, root, destination, integration, liveBase, accepted, newer, topicRef, baseRef, personal } =
      await seedSuccessorPublication(box, undefined, mode === "valid underscore base" ? "_integration" : undefined);
    const cwd = box.subject.worktreeDir;
    const hooks = path.join(box.root, "hooks");
    const bin = path.join(box.root, "bin");
    fs.mkdirSync(hooks);
    fs.mkdirSync(bin);
    const searchPath = (process.env.PATH ?? "").split(path.delimiter)
      .filter(dir => dir && dir !== process.env.LLV_AGENT_GIT_GUARD_DIR).join(path.delimiter);
    const nativeGit = Bun.which("git", { PATH: searchPath });
    if (!nativeGit) throw new Error("native Git executable is unavailable for the transport fixture");
    await git(box.repo, "config", "core.hooksPath", hooks);
    const writeExecutable = (file: string, content: string) => fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${content}\n`, { mode: 0o755 });
    const prFile = path.join(box.root, "pr.json");
    fs.writeFileSync(prFile, JSON.stringify(pr));
    const retargets = mode.endsWith("inside final Git read");
    const changedPrFile = path.join(box.root, "changed-pr.json");
    const otherRef = "refs/heads/integration/other";
    if (retargets) {
      await git(box.origin, "update-ref", otherRef, integration);
      const base = mode === "PR retargeted inside final Git read"
        ? { ...pr.base, ref: "integration/other" }
        : { ...pr.base, repo: { full_name: "fixture-owner/other-repository" } };
      fs.writeFileSync(changedPrFile, JSON.stringify({ ...pr, base }));
      expect(await git(cwd, "rev-list", accepted, "--not", destination, integration)).toContain(liveBase);
    }
    const declared = mode.startsWith("App");
    if (declared) {
      fs.writeFileSync(path.join(publicationState, FORGE_APP_REPOSITORIES_FILE), JSON.stringify([pr.base.repo.full_name]));
      writeExecutable(path.join(bin, "bun"), [
        'if [[ "${2:-}" == token ]]; then',
        '  test -f "$1" && test "$3" == --repository && test "$4" == "$FIXTURE_REPOSITORY" && test "$5" == --json',
        '  test "$LLV_AGENT_FORGE_AUDIT_FILE" == "$FIXTURE_STATE/forge-app-tokens.ndjson"',
        '  printf "%s\\n" \'{"token":"fixture-installation","expiresAt":"2099-01-01T00:00:00Z"}\'',
        'else',
        '  exec "$FIXTURE_BUN" "$@"',
        'fi',
      ].join("\n"));
    }
    writeExecutable(path.join(bin, "gh"), [
      'if [[ "$FIXTURE_MODE" == App* ]]; then',
      '  if [[ "${GH_TOKEN:-}" != fixture-installation || -n "${GITHUB_TOKEN:-}" || "${GH_CONFIG_DIR:-}" != */gh-config ]]; then',
      '    printf "%s\\n" ordinary >> "$FIXTURE_READS"; echo "HTTP 404: $FIXTURE_PRIVATE_VALUE" >&2; exit 1',
      '  fi',
      '  printf "%s\\n" app >> "$FIXTURE_READS"',
      '  if [[ "$FIXTURE_MODE" == "App PR read refused before transport" ||',
      '        ( "$FIXTURE_MODE" == "App PR read refused at transport" && -f "$FIXTURE_TRANSPORT_PROBED" ) ]]; then',
      '    echo "HTTP 404: $FIXTURE_PRIVATE_VALUE" >&2; exit 1',
      '  fi',
      'else',
      '  printf "%s\\n" pr >> "$FIXTURE_READS"',
      'fi',
      'if [[ -f "$FIXTURE_OPENED" ]]; then',
      '  case "$FIXTURE_MODE" in',
      '    "base rewound during final forge confirmation")',
      '      if [[ -f "$FIXTURE_TRANSPORT_PROBED" ]]; then "$FIXTURE_GIT" --git-dir="$FIXTURE_ORIGIN" update-ref "$FIXTURE_BASE_REF" "$FIXTURE_INTEGRATION" "$FIXTURE_LIVE_BASE"; fi ;;',
      '    "HEAD moved during final PR read"*)',
      '      if [[ -f "$FIXTURE_TRANSPORT_PROBED" ]]; then "$FIXTURE_GIT" update-ref HEAD "$FIXTURE_NEWER" "$FIXTURE_ACCEPTED"; fi ;;',
      '    "fetch rewrites after URL probe")',
      '      if [[ ! -f "$FIXTURE_REWRITTEN" ]]; then',
      '        "$FIXTURE_GIT" config --local "url.$FIXTURE_MIRROR_URL.insteadOf" "$FIXTURE_REMOTE"',
      '        "$FIXTURE_GIT" --git-dir="$FIXTURE_ORIGIN" update-ref "$FIXTURE_BASE_REF" "$FIXTURE_INTEGRATION" "$FIXTURE_LIVE_BASE"',
      '        touch "$FIXTURE_REWRITTEN"',
      '      fi ;;',
      '  esac',
      'fi',
      'cat "$FIXTURE_PR"',
    ].join("\n"));
    const mirror = path.join(box.root, "mirror.git");
    const mirrorUrl = remote.replace("fixture-repository", "fixture-mirror");
    const opened = path.join(box.root, "receive-opened");
    const rewritten = path.join(box.root, "fetch-rewritten");
    const finalFetch = path.join(box.root, "final-fetch");
    if (mode === "fetch rewrites after URL probe") {
      await git(box.repo, "clone", "--bare", box.origin, mirror);
    }
    const ssh = path.join(bin, "fixture-ssh");
    writeExecutable(ssh, [
      'case "${!#}" in',
      '  git-upload-pack*)',
      '    if [[ -f "$FIXTURE_READ_FAILURE" ]]; then echo "connection reset" >&2; exit 1; fi',
      '    if [[ "${!#}" == *fixture-mirror.git* ]]; then endpoint="$FIXTURE_MIRROR"; else endpoint="$FIXTURE_ORIGIN"; fi',
      '    if [[ -f "$FIXTURE_REWRITTEN" ]]; then printf "%s\\n" "$endpoint" >> "$FIXTURE_FINAL_FETCH"; fi',
      '    if [[ -f "$FIXTURE_OPENED" ]]; then',
      '      if [[ -f "$FIXTURE_CHANGED_PR" ]]; then cp "$FIXTURE_CHANGED_PR" "$FIXTURE_PR"; fi',
      '      touch "$FIXTURE_TRANSPORT_PROBED"',
      '    fi',
      '    exec git-upload-pack "$endpoint" ;;',
      '  git-receive-pack*) touch "$FIXTURE_OPENED"; exec git-receive-pack "$FIXTURE_ORIGIN" ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join("\n"));
    const receiveLog = path.join(box.root, "received");
    fs.mkdirSync(path.join(box.origin, "hooks"), { recursive: true });
    writeExecutable(path.join(box.origin, "hooks", "pre-receive"), 'cat >> "$FIXTURE_RECEIVED"');
    const checked = path.join(box.root, "checked");
    const reads = path.join(box.root, "pr-reads");
    const readFailure = path.join(box.root, "read-failure");
    if (receipt) {
      const exclude = path.join(box.root, "exclude");
      fs.writeFileSync(exclude, "/scripts/\n");
      await git(box.repo, "config", "core.excludesFile", exclude);
      fs.mkdirSync(path.join(cwd, "scripts"));
      fs.writeFileSync(path.join(cwd, "scripts/local-gate-capabilities.json"), JSON.stringify({
        publicationPrepare: 3, publicationCheckpoints: 1, publicationQueueRegistration: 1,
      }));
      const receiptModule = path.join(import.meta.dir, "../git/publicationCheckReceipt.ts");
      fs.writeFileSync(path.join(cwd, "scripts/local-gate.ts"), `
        import fs from "node:fs";
        import { spawnSync } from "node:child_process";
        import { consumePublicationCheckReceipt, publicationCheckBinding, writePublicationCheckReceipt } from ${JSON.stringify(receiptModule)};
        const env = process.env;
        const file = env.LLV_GATE_PUBLICATION_RECEIPT;
        if (process.argv[3] === "--publication-prepare") {
          writePublicationCheckReceipt(file, publicationCheckBinding(env), "a".repeat(64));
        } else {
          consumePublicationCheckReceipt(file, publicationCheckBinding(env));
          if (env.LLV_GATE_PUBLICATION_OBSERVED !== [env.LLV_GATE_PUSH_HEAD, env.LLV_GATE_PUBLICATION_REF, env.LLV_GATE_PUBLICATION_REMOTE_HEAD].join(" ")) process.exit(1);
          fs.writeFileSync(env.FIXTURE_CHECKED, "checked");
          if (env.FIXTURE_MODE === "base rewound during receipt gate") {
            const moved = spawnSync("git", ["--git-dir", env.FIXTURE_ORIGIN, "update-ref", env.FIXTURE_BASE_REF, env.FIXTURE_INTEGRATION, env.FIXTURE_LIVE_BASE]);
            if (moved.status !== 0) process.exit(1);
          }
        }
      `);
      fs.copyFileSync(path.join(import.meta.dir, "../../../.githooks/pre-push"), path.join(hooks, "pre-push"));
      fs.chmodSync(path.join(hooks, "pre-push"), 0o755);
    } else {
      writeExecutable(path.join(hooks, "pre-push"), [
        'cat > "$FIXTURE_CHECKED"',
        'if [[ "$FIXTURE_MODE" == "temporary loss of base read at transport" ]]; then touch "$FIXTURE_READ_FAILURE"; fi',
      ].join("\n"));
    }
    savePipelines([box.subject]);

    const fixtureEnv = {
      PATH: `${bin}${path.delimiter}${searchPath}`, GIT_SSH: ssh, GIT_SSH_COMMAND: undefined, GIT_SSH_VARIANT: "ssh",
      FIXTURE_MODE: mode, FIXTURE_ORIGIN: box.origin, FIXTURE_PR: prFile, FIXTURE_RECEIVED: receiveLog, FIXTURE_CHECKED: checked,
      FIXTURE_BASE_REF: baseRef, FIXTURE_INTEGRATION: integration, FIXTURE_LIVE_BASE: liveBase,
      FIXTURE_READS: reads, FIXTURE_READ_FAILURE: readFailure,
      FIXTURE_OPENED: opened, FIXTURE_REWRITTEN: rewritten, FIXTURE_GIT: nativeGit,
      FIXTURE_FINAL_FETCH: finalFetch,
      FIXTURE_REMOTE: remote, FIXTURE_MIRROR_URL: mirrorUrl, FIXTURE_MIRROR: mirror,
      FIXTURE_NEWER: newer, FIXTURE_ACCEPTED: accepted,
      FIXTURE_CHANGED_PR: changedPrFile, FIXTURE_TRANSPORT_PROBED: path.join(box.root, "transport-probed"),
      FIXTURE_BUN: process.execPath, FIXTURE_REPOSITORY: pr.base.repo.full_name, FIXTURE_STATE: publicationState,
      FIXTURE_PRIVATE_VALUE: personal,
    };
    if (declared) {
      Object.assign(process.env, {
        PATH: fixtureEnv.PATH, FIXTURE_BUN: fixtureEnv.FIXTURE_BUN,
        FIXTURE_REPOSITORY: fixtureEnv.FIXTURE_REPOSITORY, FIXTURE_STATE: publicationState,
        GH_TOKEN: "ordinary-fixture", GITHUB_TOKEN: "ordinary-fixture",
      });
    }
    let pushes = 0;
    const standalone = process.env.LLV_PACKAGE_COMPARISON_ROOT;
    const exec: ExecPort = async (command, args, dir, env, options) => {
      if (command === "git" && args[0] === "push") {
        pushes++;
        expect(args).toEqual(["push", remote, `${accepted}:${topicRef}`]);
        expect(!!env?.LLV_GATE_PUBLICATION_RECEIPT).toBe(receipt);
        if (standalone) {
          const selected = await realExec("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"], dir, env);
          expect(selected.stdout.trim()).toBe(path.join(standalone, "dist/gate/publication-comparison-hooks/pre-push"));
        }
        if (mode === "destination rewound before discovery") await git(box.origin, "update-ref", topicRef, root, destination);
        if (mode === "destination deleted before discovery") await git(box.origin, "update-ref", "-d", topicRef, destination);
        if (mode === "destination repository changed before discovery") {
          const rewritten = remote.replace("fixture-repository", "other-repository");
          const overrides = { ...env };
          expect(appendGitConfigOverride(overrides, `url.${rewritten}.pushInsteadOf`, remote)).toBe(true);
          env = overrides;
        }
      }
      if (declared && env) {
        // Deliver through the synthetic SSH endpoint. Keep the real hook and
        // its credential context, but route the App's Git push URL locally.
        for (const [key, value] of Object.entries(env)) {
          if (/^GIT_CONFIG_KEY_\d+$/.test(key) && value?.endsWith(".pushInsteadOf")) {
            env = { ...env, [key.replace("_KEY_", "_VALUE_")]: "fixture-unused-push-alias" };
          }
        }
      }
      const result = await realExec(command, args, dir, { ...env, ...fixtureEnv }, options);
      if (declared && command === "git" && args[0] === "push") {
        const output = result.stdout + result.stderr;
        expect(output).not.toContain(personal);
        expect(output).not.toContain("fixture-installation");
        expect(output).not.toContain("ordinary-fixture");
      }
      return result;
    };
    const sourceRoot = process.cwd();
    let result;
    try {
      if (standalone) process.chdir(standalone);
      result = await publishPipelineBranch(box.subject, exec, { acceptedSha: accepted });
    } finally { if (standalone) process.chdir(sourceRoot); }
    if (mode === "App PR read refused before transport") {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("delivery pull request lookup failed") });
      expect(pushes).toBe(0);
      expect(fs.readFileSync(reads, "utf8")).toBe("app\n");
      expect(fs.existsSync(receiveLog)).toBe(false);
      expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      expect(JSON.stringify(result)).not.toContain(personal);
      return;
    }
    expect(pushes, JSON.stringify(result)).toBe(1);
    const headMoved = mode.startsWith("HEAD moved during final PR read");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(headMoved ? newer : accepted);
    if (mode === "fetch rewrites after URL probe") {
      expect(fs.existsSync(rewritten), JSON.stringify(result)).toBe(true);
      expect(await git(cwd, "ls-remote", "--get-url", remote)).toBe(mirrorUrl);
      expect(await git(mirror, "rev-parse", baseRef)).toBe(liveBase);
      expect(await git(mirror, "rev-parse", topicRef)).toBe(destination);
      expect(await git(box.origin, "rev-parse", baseRef)).toBe(integration);
      expect(fs.readFileSync(finalFetch, "utf8").split("\n")[0]).toBe(box.origin);
    }
    if (mode === "legacy success" || mode === "receipt success" || mode === "valid underscore base" || mode === "App-only PR receipt success") {
      expect(result).toMatchObject({ ok: true, sha: accepted, remote: "published" });
      expect(await git(box.origin, "rev-parse", topicRef)).toBe(accepted);
      expect(fs.readFileSync(receiveLog, "utf8")).toBe(`${destination} ${accepted} ${topicRef}\n`);
    } else {
      expect(fs.existsSync(receiveLog)).toBe(false);
      if (retargets) {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining(mode === "PR retargeted inside final Git read"
          ? "live pull request base changed during verification" : "pull request base repository does not match") });
        expect(fs.readFileSync(prFile, "utf8")).toBe(fs.readFileSync(changedPrFile, "utf8"));
        expect(await git(box.origin, "rev-parse", baseRef)).toBe(liveBase);
        expect(await git(box.origin, "rev-parse", otherRef)).toBe(integration);
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      } else if (mode === "App PR read refused at transport") {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("delivery pull request lookup failed") });
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
        expect(JSON.stringify(result)).not.toContain(personal);
      } else if (mode === "base rewound during receipt gate" || mode === "fetch rewrites after URL probe") {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("live pull request base changed after attribution checks") });
        expect(await git(box.origin, "rev-parse", baseRef)).toBe(integration);
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      } else if (mode === "base rewound during final forge confirmation") {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("live pull request base changed during verification") });
        expect(await git(box.origin, "rev-parse", baseRef)).toBe(integration);
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      } else if (headMoved) {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("the accepted revision changed during publication transport") });
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      } else if (mode === "temporary loss of base read at transport") {
        expect(result).toMatchObject({ ok: true, sha: accepted, remote: "unreachable", detail: "live pull request evidence is temporarily unavailable" });
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
      } else if (mode === "destination repository changed before discovery") {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("actual publication transport does not match") });
        expect(await git(box.origin, "rev-parse", topicRef)).toBe(destination);
        expect(fs.existsSync(checked)).toBe(true);
        expect(fs.readFileSync(reads, "utf8")).toBe("pr\n".repeat(4));
        return;
      } else {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("publication destination changed") });
        expect(fs.existsSync(checked)).toBe(false);
        if (mode === "destination rewound before discovery") expect(await git(box.origin, "rev-parse", topicRef)).toBe(root);
        else expect((await realExec("git", ["show-ref", "--verify", "--quiet", topicRef], box.origin)).code).toBe(1);
        return;
      }
    }
    expect(fs.existsSync(checked)).toBe(true);
    const lostGitRead = mode === "temporary loss of base read at transport";
    expect(fs.readFileSync(reads, "utf8")).toBe((declared ? "app\n" : "pr\n").repeat(lostGitRead ? 5 : 6));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}, 20_000);

test.each(["stale fork base", "missing fork base"] as const)("fork publication proves inherited identity history from the verified PR base (%s)", async forkState => {
  const box = await publishSandbox();
  try {
    const personal = ["person", "example.invalid"].join("@");
    const upstreamCommit = await realExec("git", ["commit", "--allow-empty", "-m", "upstream history"], box.repo, {
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: personal, GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: personal,
    });
    expect(upstreamCommit.code, upstreamCommit.stderr).toBe(0);
    const upstreamBase = await git(box.repo, "rev-parse", "HEAD");
    await git(box.subject.worktreeDir, "merge", "--ff-only", upstreamBase);
    box.subject.baseRef = upstreamBase;
    box.subject.delivery!.target.repository = "verified-owner/fork";
    box.subject.delivery!.target.prRepository = "verified-owner/upstream";
    savePipelines([box.subject]);
    if (forkState === "missing fork base") await git(box.origin, "update-ref", "-d", "refs/heads/main");
    const accepted = await box.commit("lane.txt", "safe lane content\n");
    const upstreamUrl = "https://github.com/verified-owner/upstream.git";
    let readVerifiedBase = false;
    const routed: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "git" && args[0] === "ls-remote" && args[2] === upstreamUrl) {
        readVerifiedBase = true;
        return { code: 0, stdout: `${upstreamBase}\trefs/heads/main\n`, stderr: "" };
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, routed, { acceptedSha: accepted });
    expect(readVerifiedBase).toBe(true);
    expect(result).toMatchObject({ ok: true, remote: "published", sha: accepted });
    expect(await box.originHead()).toBe(accepted);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([false, true])("publication without a GitHub account refuses even a safe commit (privacy policy: %s)", async privacy => {
  const box = await publishSandbox();
  try {
    if (privacy) {
      const cwd = box.subject.worktreeDir;
      fs.mkdirSync(path.join(cwd, "scripts"));
      fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
      fs.writeFileSync(path.join(cwd, "scripts/privacy-known-value-fingerprints.json"), "{}");
    }
    const sha = await box.commit("change.txt", "accepted work\n");
    fs.unlinkSync(path.join(publicationState, "forge-commit-account.json"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: sha })).toMatchObject({
      ok: false, error: expect.stringContaining("gh auth login --hostname github.com"),
    });
    expect(await box.originHead()).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["pure", "assertion", "privacy", "started", "cleanup"] as const)("admission recovery classifies both streams before redaction: %s", async kind => {
  const box = await publishSandbox();
  try {
    const head = await box.commit("change.txt", "accepted work\n");
    let now = 0;
    const lines = ["pre-push: privacy", "pre-push: CPU admission for publication checks"];
    const wait = admissionLockWait(undefined, line => lines.push(line), {
      now: () => now, sleep: async ms => { now += ms; },
    });
    try { await wait(() => { throw Object.assign(new Error("queue busy"), { code: "SQLITE_BUSY" }); }); }
    catch (error) { lines.push(`gate-slot: ${(error as Error).message}`); }
    // An incomplete armored value makes the redactor discard the other stream.
    // Classification must still see decisive evidence there without storing it.
    lines.push(["-----BEGIN", "PRIVATE KEY-----"].join(" "), "fixture redaction body");
    const refusal = { pure: "", assertion: "(fail) named assertion", privacy: "PRIVACY GATE: FAIL",
      started: "pre-push: types", cleanup: "owned runner: budget cleanup failed: fixture refusal" }[kind];
    let pushes = 0;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      const inner = command === "systemd-run" ? args.slice(args.indexOf("--") + 1) : [command, ...args];
      if (inner[0] === "git" && inner[1] === "push") {
        pushes++;
        return { code: 1, stdout: lines.join("\n"), stderr: refusal };
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(pushes).toBe(1);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected publication refusal");
    expect(result.failure?.retryableDeadline).toBe(kind === "pure");
    expect(result.failure?.admissionDeadline).toBe(kind === "pure" ? true : undefined);
    expect(recoverablePublication(result)).toBe(kind === "pure");
    expect(result.failure?.outputTail).not.toContain("fixture redaction body");
    expect(await box.originHead()).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

test.each([1, 3] as const)("capability %i uses its own publication path and lands one push", async capability => {
  const box = await publishSandbox();
  const execPath = process.execPath;
  const { CI, LLV_GATE_LOCK_DIR, LLV_CPU_WAIT_ROOTS } = process.env;
  const ledger = path.join(box.root, "privacy-wait");
  const acquireSlot = capability === 3 ? installedPrivacyAdmission() : undefined;
  let owner: PublicationPrivacySlot | undefined;
  let watcher: fs.FSWatcher | undefined;
  let observedWait = false;
  const inheritedReceipt = process.env.LLV_GATE_PUBLICATION_RECEIPT;
  const inheritedBun = process.env.LLV_GATE_BUN;
  const containerRuntime = "/usr/local/bin/bun-container";
  try {
    delete process.env.CI;
    process.env.LLV_GATE_LOCK_DIR = path.join(box.root, "locks");
    fs.mkdirSync(ledger);
    const scripts = path.join(box.subject.worktreeDir, "scripts");
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, "local-gate.ts"), "// publication gate fixture\n");
    fs.writeFileSync(path.join(scripts, "local-gate-capabilities.json"), JSON.stringify({ publicationPrepare: capability, publicationCheckpoints: 1, publicationCpuAdmission: 1, publicationQueueResume: 1, publicationQueueRegistration: 1, publicationPrivacyAdmission: capability === 3 ? 1 : 0 }));
    fs.writeFileSync(path.join(box.subject.worktreeDir, "package.json"), "{}\n");
    fs.writeFileSync(path.join(box.subject.worktreeDir, "bun.lock"), "{}\n");
    const head = await box.commit("change.txt", "accepted work\n");
    expect(fs.existsSync(path.join(box.subject.worktreeDir, "node_modules"))).toBeFalse();
    const runtime = capability === 3 ? containerRuntime : "bun";
    const installs: string[] = [];
    const preparations: string[] = [];
    const pushes: number[] = [];
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (args[0] === "install") {
        installs.push(command);
        expect(cwd).toBe(box.subject.worktreeDir);
        expect(args).toEqual(["install", "--frozen-lockfile", "--backend=copyfile"]);
        expect(options?.inheritFd).toEqual(expect.any(Number));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "scripts/local-gate.ts" && args[2] === "--publication-prepare") {
        expect(installs).toEqual([runtime]);
        preparations.push(command);
        if (capability === 3 && process.platform === "linux") {
          expect(gateAdmissionInterpreter(env?.LLV_GATE_BUN)).toBeNull();
          expect(fs.readFileSync(env!.LLV_GATE_BUN!, "utf8")).toContain(`exec '${containerRuntime}'`);
        }
        if (acquireSlot) {
          owner = await acquireSlot();
          process.env.LLV_CPU_WAIT_ROOTS = JSON.stringify([ledger]);
          watcher = fs.watch(ledger, () => {
            if (!owner || !fs.readdirSync(ledger).some(file => file.endsWith(".json"))) return;
            observedWait = true;
            owner.release();
            owner = undefined;
          });
        }
        writePublicationCheckReceipt(env!.LLV_GATE_PUBLICATION_RECEIPT!, publicationCheckBinding(env!), "a".repeat(64), {}, 1, 123_456);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (command === "git" && args[0] === "push") {
        expect(observedWait).toBe(Boolean(acquireSlot));
        expect(env?.LLV_GATE_PUBLICATION_PRIVACY_ADMITTED).toBe(acquireSlot ? "1" : undefined);
        pushes.push(options?.timeoutMs ?? 0);
      }
      return realExec(command, args, cwd, env, options);
    };
    process.execPath = containerRuntime;
    delete process.env.LLV_GATE_BUN;
    process.env.LLV_GATE_PUBLICATION_RECEIPT = path.join(box.root, "inherited.json");
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(result).toMatchObject({ ok: true, sha: head, remote: "published", phaseTimings: { checksMs: 1, peakRssBytes: 123_456 } });
    expect(findPipelineRecord(box.subject.id)?.delivery?.journal.at(-1)?.reason).toContain("peak RSS=123456B");
    expect(preparations).toEqual([runtime]);
    expect(pushes).toEqual([(capability === 3 ? PUBLICATION_TRANSPORT_HOOK_MS : PUBLICATION_TRANSPORT_MS) + PUBLICATION_PACK_MARGIN_MS]);
    expect(await box.originHead()).toBe(head);
  } finally {
    watcher?.close();
    owner?.release();
    for (const [name, value] of Object.entries({ CI, LLV_GATE_LOCK_DIR, LLV_CPU_WAIT_ROOTS })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (inheritedReceipt === undefined) delete process.env.LLV_GATE_PUBLICATION_RECEIPT;
    else process.env.LLV_GATE_PUBLICATION_RECEIPT = inheritedReceipt;
    if (inheritedBun === undefined) delete process.env.LLV_GATE_BUN;
    else process.env.LLV_GATE_BUN = inheritedBun;
    process.execPath = execPath;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform !== "linux")("the Viewer records the publication preparer it launches while it runs and removes the record after", async () => {
  const box = await publishSandbox();
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-publication-launch-"));
  const inheritedLock = process.env.LLV_GATE_LOCK_DIR;
  const queueRows = () => {
    const db = new Database(path.join(lockDir, "admission.sqlite"), { readonly: true });
    try { return db.query<{ identity: string; operation: string; proof: string }, []>("SELECT identity, operation, proof FROM publication_launch_proofs").all(); }
    finally { db.close(); }
  };
  try {
    process.env.LLV_GATE_LOCK_DIR = lockDir;
    const scripts = path.join(box.subject.worktreeDir, "scripts");
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, "local-gate.ts"), "// publication gate fixture\n");
    fs.writeFileSync(path.join(scripts, "local-gate-capabilities.json"), JSON.stringify({ publicationPrepare: 1, publicationCheckpoints: 1 }));
    const head = await box.commit("change.txt", "accepted work\n");
    const barrier = path.join(lockDir, "release");
    const observed: { pid?: number; rows?: { identity: string; operation: string; proof: string }[]; operation?: string; proof?: string } = {};
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (args[0] === "scripts/local-gate.ts" && args[2] === "--publication-prepare") {
        // A stand-in preparer that lives until the record has been read.
        const running = realExec(process.execPath, ["-e", `while (!require("node:fs").existsSync(${JSON.stringify(barrier)})) await Bun.sleep(10);`], cwd, env, {
          ...options, onSpawn: pid => { observed.pid = pid; options?.onSpawn?.(pid); } });
        const until = Date.now() + 10_000;
        while (Date.now() < until) {
          try { if (queueRows().length) break; } catch { /* the table appears with the first record */ }
          await Bun.sleep(10);
        }
        observed.rows = queueRows();
        observed.operation = env?.LLV_GATE_PUBLICATION_ID;
        observed.proof = env?.[PUBLICATION_LAUNCH_PROOF_ENV];
        fs.writeFileSync(barrier, "release");
        const result = await running;
        expect(result.code, result.stderr).toBe(0);
        writePublicationCheckReceipt(env!.LLV_GATE_PUBLICATION_RECEIPT!, publicationCheckBinding(env!), "a".repeat(64), {}, 1, 1);
        return { code: 0, stdout: "", stderr: "" };
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(result).toMatchObject({ ok: true, sha: head });
    expect(observed.operation).toEqual(expect.any(String));
    // The secret reached the preparer's environment; the queue holds only its digest.
    expect(observed.proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(observed.rows).toEqual([{ identity: expect.stringContaining(`"pid":${observed.pid},`), operation: observed.operation!, proof: publicationLaunchDigest(observed.proof!) }]);
    expect(JSON.parse(observed.rows![0]!.identity).startIdentity).toStartWith(`${observed.pid}:`);
    expect(queueRows()).toEqual([]);
  } finally {
    if (inheritedLock === undefined) delete process.env.LLV_GATE_LOCK_DIR;
    else process.env.LLV_GATE_LOCK_DIR = inheritedLock;
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform !== "linux")("capability 3 scopes a cold shared dependency install under in-image Bun", async () => {
  const { setCpuPortsForTests } = await import("@/lib/runtime/cpuPlacement");
  const box = await publishSandbox();
  const execPath = process.execPath;
  const cpu = process.env.LLV_AGENT_CPU;
  const runtime = "/usr/local/bin/bun-container";
  try {
    const worktree = box.subject.worktreeDir;
    fs.mkdirSync(path.join(worktree, "scripts"));
    fs.writeFileSync(path.join(worktree, "scripts/local-gate.ts"), "// image gate fixture\n");
    fs.writeFileSync(path.join(worktree, "scripts/local-gate-capabilities.json"), '{"publicationPrepare":3}\n');
    fs.writeFileSync(path.join(worktree, "package.json"), '{"name":"delegatus-cli"}\n');
    fs.writeFileSync(path.join(worktree, "bun.lock"), "{}\n");
    const head = await box.commit(".gitignore", "node_modules\n");
    expect(fs.existsSync(path.join(worktree, "node_modules"))).toBeFalse();
    process.execPath = runtime;
    process.env.LLV_AGENT_CPU = "auto";
    setCpuPortsForTests({ probe: () => ({ kind: "available", systemdVersion: 255 }), workSlice: "test-agents-work.slice", runner: () => "", cpus: 24 });
    const installs: string[][] = [];
    const later: string[] = [];
    const exec: ExecPort = (command, args, cwd, env, options) => {
      const inner = command === "systemd-run" ? args.slice(args.indexOf("--") + 1) : [command, ...args];
      if (inner[1] === "install") {
        installs.push(inner);
        expect(command).toBe("systemd-run");
        expect(args).toContain("--slice=test-agents-work.slice");
        expect(path.basename(cwd)).toMatch(/^building-[a-f0-9]{64}$/);
        expect(options?.inheritFd).toEqual(expect.any(Number));
        expect(options?.additionalInheritedFds).toEqual([expect.any(Number), expect.any(Number)]);
        return { code: 1, stdout: "", stderr: "error: lockfile had changes" };
      }
      if (inner[1] === "scripts/local-gate.ts" || inner[1] === "push") later.push(inner[1]);
      return realExec(command, args, cwd, env, options);
    };
    expect(await publishPipelineBranch(box.subject, exec, { acceptedSha: head })).toMatchObject({
      ok: false, failure: { step: "preparing publication dependencies", code: 1, outputTail: expect.stringContaining("frozen lockfile does not match the manifest") },
    });
    expect(installs).toEqual([[runtime, "install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile", "--config=stage-install.toml"]]);
    expect(later).toEqual([]);
    expect(await box.originHead()).toBe("");
  } finally {
    setCpuPortsForTests(null);
    if (cpu === undefined) delete process.env.LLV_AGENT_CPU; else process.env.LLV_AGENT_CPU = cpu;
    process.execPath = execPath;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}, 60_000);

test.each([true, false])("retired publication capability 2 refuses before any transport (gate script present=%s)", async guarded => {
  const box = await publishSandbox();
  try {
    const original = await box.commit("change.txt", "previously published\n");
    await git(box.subject.worktreeDir, "push", "origin", `HEAD:refs/heads/${box.subject.branch}`);
    const scripts = path.join(box.subject.worktreeDir, "scripts");
    fs.mkdirSync(scripts);
    if (guarded) fs.writeFileSync(path.join(scripts, "local-gate.ts"), "// retired gate fixture\n");
    const head = await box.commit("scripts/local-gate-capabilities.json", '{"publicationPrepare":2}\n');
    const unexpected: string[] = [];
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (command !== "git" || ["ls-remote", "fetch", "push"].includes(args[0]!)) unexpected.push([command, ...args].join(" "));
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(result).toEqual({ ok: false, error: "publication capability 2 is retired; update the checkout to current main" });
    if (result.ok) throw new Error("expected terminal refusal");
    expect(recoverablePublication(result)).toBeFalse();
    expect(unexpected).toEqual([]);
    expect(await box.originHead()).toBe(original);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

test("prepared publication memory deferral retries without opening push transport", async () => {
  const box = await publishSandbox();
  try {
    fs.mkdirSync(path.join(box.subject.worktreeDir, "scripts"));
    fs.writeFileSync(path.join(box.subject.worktreeDir, "scripts/local-gate.ts"), "// memory deferral fixture\n");
    const head = await box.commit("scripts/local-gate-capabilities.json", '{"publicationPrepare":3}\n');
    const pushes: string[][] = [];
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (args.includes("--publication-prepare")) {
        return { code: 75, stdout: "PRIVACY GATE: PASS\n", stderr: "pre-push: publication memory admission deferred before checks started\nadmitted checks exited 75\n" };
      }
      if (args[0] === "push") pushes.push(args);
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(result).toMatchObject({ ok: false, outcome: "not-landed", failure: { code: 75, retryableDeadline: true, memoryAdmissionDeferred: true } });
    if (result.ok) throw new Error("expected memory deferral");
    expect(result.error.split("\n")[0]).toBe("publication memory admission deferred before checks started");
    expect(recoverablePublication(result)).toBeTrue();
    expect(pushes).toEqual([]);
    expect(await box.originHead()).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

test.each(["pure", "assertion", "cleanup"] as const)("publication timeout recovery preserves decisive hook evidence: %s", async kind => {
  const box = await publishSandbox();
  try {
    const head = await box.commit("change.txt", "accepted work\n");
    const hooks = path.join(box.root, "hooks"); fs.mkdirSync(hooks);
    const refusal = kind === "assertion" ? "(fail) named assertion" : kind === "cleanup" ? "owned runner: budget cleanup failed: fixture refusal" : "";
    fs.writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh\ncat <<'EVIDENCE'\n${refusal}\nowned runner: deadline expired\npre-push: no verdict within the push budget of 10 s: "types" was still running\nEVIDENCE\nexit 75\n`, { mode: 0o700 });
    await git(box.subject.worktreeDir, "config", "core.hooksPath", hooks);
    const result = await publishPipelineBranch(box.subject, realExec, { acceptedSha: head });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected publication refusal");
    expect(result.failure?.retryableDeadline).toBe(kind === "pure");
    expect(result.outcome).toBe(kind === "pure" ? "not-landed" : undefined);
    expect(recoverablePublication(result)).toBe(kind === "pure");
    expect(await box.originHead()).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

for (const scenario of [
  { name: "ordinary repository", adapter: false, file: "src/lib/pipelines/engine.ts", refused: false, unreadable: null, ms: 900_000 },
  { name: "ordinary gate change", adapter: true, file: "docs/change.md", refused: false, unreadable: null, ms: 900_000 },
  { name: "engine gate change", adapter: true, file: "src/lib/pipelines/engine.ts", refused: false, unreadable: null, ms: 1_500_000 },
  { name: "engine gate refusal", adapter: true, file: "src/lib/pipelines/engine.ts", refused: true, unreadable: null, ms: 1_500_000 },
  { name: "runtime gate change", adapter: true, file: "Dockerfile", refused: false, unreadable: null, ms: 1_800_000 },
  { name: "truncated gate scope", adapter: true, file: "docs/change.md", refused: true, unreadable: "truncated", ms: 1_800_000 },
  { name: "unreadable gate scope", adapter: true, file: "docs/change.md", refused: true, unreadable: 'refused', ms: 1_800_000 },
  { name: "two deadlines on the accepted head", adapter: true, file: "docs/change.md", refused: false, unreadable: null, ms: 2_700_000, previous: "deadline" },
  { name: "a deadline on another head", adapter: true, file: "docs/change.md", refused: false, unreadable: null, ms: 900_000, previous: "older head" },
  { name: "an assertion refusal on the accepted head", adapter: true, file: "docs/change.md", refused: false, unreadable: null, ms: 900_000, previous: "refusal" },
  { name: "a deadline in a repository without the comparator", adapter: false, file: "docs/change.md", refused: false, unreadable: null, ms: 900_000, previous: "deadline" },
] as const) test("publication hands matching budgets to Git and the real hook: " + scenario.name, async () => {
  const box = await publishSandbox();
  try {
    if (scenario.adapter) {
      fs.mkdirSync(path.join(box.subject.worktreeDir, "scripts"));
      fs.writeFileSync(path.join(box.subject.worktreeDir, "scripts/local-gate-tests.ts"), "// comparator marker\n");
    }
    fs.mkdirSync(path.dirname(path.join(box.subject.worktreeDir, scenario.file)), { recursive: true });
    const head = await box.commit(scenario.file, "accepted work\n");
    const previous = "previous" in scenario ? scenario.previous : undefined;
    if (previous) {
      const sha = previous === "older head" ? await git(box.subject.worktreeDir, "rev-parse", "HEAD^") : head;
      box.subject.publicationRecovery = { [sha]: { sha, failures: 2, totalAttempts: 2,
        history: [1, 2].map(epoch => ({
          operationId: `prior-${epoch}`, epoch, at: "2026-01-01T00:00:00.000Z", retryAt: "2026-01-01T00:01:00.000Z",
          cause: previous === "refusal" ? "check-failure" : "infrastructure-deadline",
          detail: previous === "refusal" ? "a named assertion failed" : "a check reached its execution deadline without a verdict",
        })),
      } };
      savePipelines([box.subject]);
    }
    const hooks = path.join(box.root, "hooks"); fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), '#!/bin/sh\nprintf "# hook deadline %s\\n" "$LLV_GATE_PUSH_DEADLINE"\nprintf "# check context %s %s %s\\n" "$LLV_GATE_LANE_ID" "$LLV_GATE_STAGE_ID" "$LLV_GATE_PUSH_HEAD"\n'
      + (scenario.refused ? 'echo "fixture gate refusal" >&2\nexit 1\n' : 'exit 0\n'), { mode: 0o700 });
    await git(box.subject.worktreeDir, "config", "core.hooksPath", hooks);
    let observed: { ms?: number; deadline?: string; state?: string; output: string } | undefined;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (scenario.unreadable && command === "git" && args[0] === "diff" && args.includes("--no-renames")) {
        return scenario.unreadable === "truncated"
          ? { code: 0, stdout: "src/lib/pipelines/engine", stderr: "" }
          : { code: 1, stdout: "", stderr: "fixture scope unavailable" };
      }
      const inner = command === "systemd-run" ? args.slice(args.indexOf("--") + 1) : [command, ...args];
      const result = await realExec(command, args, cwd, env, options);
      if (inner[0] === "git" && inner[1] === "push") observed = {
        ms: options?.timeoutMs, deadline: env?.LLV_GATE_PUSH_DEADLINE, state: env?.LLV_GATE_STATE_DIR, output: result.stdout + result.stderr,
      };
      return result;
    };
    const started = Date.now();
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(observed?.ms).toBe(scenario.ms);
    expect(observed?.deadline).toMatch(/^\d+$/);
    expect(Number(observed?.deadline)).toBeGreaterThanOrEqual(started + scenario.ms - PUBLICATION_PACK_MARGIN_MS);
    expect(Number(observed?.deadline)).toBeLessThanOrEqual(Date.now() + scenario.ms - PUBLICATION_PACK_MARGIN_MS);
    expect(observed?.state).toBe(process.env.LLV_STATE_DIR!);
    expect(observed?.output).toContain("# hook deadline " + observed?.deadline);
    expect(observed?.output).toContain(`# check context ${box.subject.id} ${box.subject.cursor?.stageId ?? ""} ${head}`);
    expect(result.ok).toBe(!scenario.refused);
    expect(await box.originHead()).toBe(scenario.refused ? "" : head);
    if (scenario.refused) expect(JSON.stringify(result)).toContain("fixture gate refusal");
    if (!scenario.unreadable && scenario.adapter) expect(observed?.ms).toBe(publicationPushBudgetMs([scenario.file], previous === "deadline"));
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

test.each([
  { refused: false, capabilities: { publicationPrepare: 0, publicationCheckpoints: 0 } },
  { refused: true, capabilities: { publicationPrepare: 0, publicationCheckpoints: 0 } },
  { refused: false, capabilities: { publicationPrepare: 3, publicationCheckpoints: 1, publicationQueueResume: 1 } },
])("a historical candidate uses canonical preparation ($capabilities, refusal=$refused)", async ({ refused, capabilities }) => {
  const box = await publishSandbox();
  try {
    const scripts = path.join(box.subject.worktreeDir, "scripts"); fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, "local-gate.ts"), "// historical publication gate\n");
    fs.writeFileSync(path.join(scripts, "local-gate-tests.ts"), "// historical deferred-write comparator\n");
    fs.writeFileSync(path.join(scripts, "local-gate-capabilities.json"), JSON.stringify(capabilities));
    const head = await box.commit("change.txt", "accepted work\n");
    let prepared = 0, pushed = 0, observed: Partial<NodeJS.ProcessEnv> | undefined;
    const hooks = path.join(box.root, "hooks"); fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), '#!/bin/sh\n[ "$LLV_GATE_CANONICAL_TOOLS" = 1 ] || exit 91\n[ "$LLV_SKIP_HOOKS" != 1 ] || exit 92\n', { mode: 0o700 });
    await git(box.subject.worktreeDir, "config", "core.hooksPath", hooks);
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "bun" && args[0]?.endsWith("/scripts/local-gate.ts") && args[1] === "pre-push" && args[2] === "--publication-prepare") {
        prepared++;
        expect(args[0]).not.toBe("scripts/local-gate.ts");
        expect(env?.LLV_GATE_CANONICAL_TOOLS).toBe("1");
        if (refused) return { code: 1, stdout: "(fail) a.test.ts: named assertion", stderr: "" };
        const binding = publicationCheckBinding(env ?? {});
        writePublicationCheckReceipt(env!.LLV_GATE_PUBLICATION_RECEIPT!, binding, crypto.createHash("sha256").update("fixture inputs").digest("hex"));
        return { code: 0, stdout: "canonical gate passed", stderr: "" };
      }
      if (command === "git" && args[0] === "push") {
        pushed++; observed = env;
        return realExec("git", args, cwd, { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks }, options);
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(result.ok).toBe(!refused);
    expect(prepared).toBe(1);
    expect(pushed).toBe(refused ? 0 : 1);
    if (refused) {
      expect(JSON.stringify(result)).toContain("named assertion");
      expect(await box.originHead()).toBe("");
    } else {
      expect(observed?.LLV_SKIP_HOOKS).toBeUndefined();
      expect(await box.originHead()).toBe(head);
    }
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("an unchanged historical candidate retries through the canonical checkpoint gate", async () => {
  const box = await publishSandbox();
  try {
    const scripts = path.join(box.subject.worktreeDir, "scripts"); fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, "local-gate.ts"), "// historical publication gate\n");
    fs.writeFileSync(path.join(scripts, "local-gate-tests.ts"), "// historical deferred-write comparator\n");
    fs.writeFileSync(path.join(scripts, "local-gate-capabilities.json"), '{"publicationPrepare":0,"publicationCheckpoints":0}\n');
    const head = await box.commit("change.txt", "accepted work\n");
    const tree = await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}");
    const checkpoint = path.join(box.root, "completed-file.checkpoint");
    const hooks = path.join(box.root, "hooks"); fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), '#!/bin/sh\n[ "$LLV_GATE_CANONICAL_TOOLS" = 1 ] || exit 91\n[ "$LLV_SKIP_HOOKS" != 1 ] || exit 92\n', { mode: 0o700 });
    await git(box.subject.worktreeDir, "config", "core.hooksPath", hooks);
    let preparations = 0, pushes = 0, reused = false;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "bun" && args[0]?.endsWith("/scripts/local-gate.ts") && args[1] === "pre-push" && args[2] === "--publication-prepare") {
        preparations++;
        expect(args[0]).not.toBe("scripts/local-gate.ts");
        expect(env?.LLV_GATE_CANONICAL_TOOLS).toBe("1");
        expect(env?.LLV_GATE_PUSH_HEAD).toBe(head);
        if (preparations === 1) {
          fs.writeFileSync(checkpoint, JSON.stringify({ head, tree, base: await git(box.subject.worktreeDir, "merge-base", "HEAD", "origin/main"), file: "a.test.ts", passed: true }));
          return { code: 75, stdout: "touched-tests: no verdict: head comparison budget exhausted\n", stderr: "" };
        }
        const record = JSON.parse(fs.readFileSync(checkpoint, "utf8")) as { head: string; tree: string; base: string; file: string; passed: boolean };
        reused = record.head === head && record.tree === tree && record.base === await git(box.subject.worktreeDir, "merge-base", "HEAD", "origin/main")
          && record.file === "a.test.ts" && record.passed;
        expect(reused).toBe(true);
        const binding = publicationCheckBinding(env ?? {});
        writePublicationCheckReceipt(env!.LLV_GATE_PUBLICATION_RECEIPT!, binding, crypto.createHash("sha256").update("same canonical checks").digest("hex"));
        return { code: 0, stdout: "touched-tests: reused complete green head file a.test.ts\n", stderr: "" };
      }
      if (command === "git" && args[0] === "push") {
        pushes++;
        return realExec("git", args, cwd, { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks }, options);
      }
      return realExec(command, args, cwd, env, options);
    };
    const first = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(first).toMatchObject({ ok: false, failure: { retryableDeadline: true } });
    expect(pushes).toBe(0);
    box.subject.publicationRecovery = { [head]: { sha: head, failures: 1, totalAttempts: 1, history: [{
      operationId: "first-deadline", epoch: 1, at: "2026-01-01T00:00:00.000Z", retryAt: "2026-01-01T00:01:00.000Z",
      cause: "infrastructure-deadline", detail: "a check reached its execution deadline without a verdict",
    }] } };
    savePipelines([box.subject]);
    const retry = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(retry).toMatchObject({ ok: true, sha: head, remote: "published" });
    expect([preparations, pushes, reused]).toEqual([2, 1, true]);
    expect(await box.originHead()).toBe(head);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

for (const phase of ["merge-base", "diff"] as const) test("publication rechecks the accepted head after budget " + phase, async () => {
  const box = await publishSandbox();
  try {
    fs.mkdirSync(path.join(box.subject.worktreeDir, "scripts"));
    fs.writeFileSync(path.join(box.subject.worktreeDir, "scripts/local-gate-tests.ts"), "// comparator marker\n");
    const head = await box.commit("accepted.txt", "accepted work\n");
    let changed = false, pushes = 0;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      const inner = command === "systemd-run" ? args.slice(args.indexOf("--") + 1) : [command, ...args];
      if (inner[0] === "git" && inner[1] === "push") pushes++;
      const result = await realExec(command, args, cwd, env, options);
      if (!changed && command === "git" && args[0] === phase
        && (phase === "merge-base" ? args[1] === head && args[2] === "refs/remotes/origin/main" : args.includes("--no-renames"))) {
        changed = true;
        await box.commit("moved.txt", "a later revision\n");
      }
      return result;
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });
    expect(changed).toBe(true);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("changed while planning") });
    expect(pushes).toBe(0);
    expect(await box.originHead()).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

async function rebasedStageSandbox(prepare?: (box: PublishSandbox) => void | Promise<void>, acceptedBody = "accepted work\n") {
  const box = (await publishSandbox());
  await prepare?.(box);
  const accepted = (await box.commit("accepted.txt", acceptedBody));
  box.subject.lastPassedCommit = accepted;
  savePipelines([box.subject]);
  fs.writeFileSync(path.join(box.repo, "main.txt"), "new main\n");
  (await git(box.repo, "add", "main.txt"));
  (await git(box.repo, "commit", "-m", "advance main"));
  (await git(box.repo, "push", "origin", "main"));
  (await git(box.subject.worktreeDir, "rebase", "origin/main"));
  const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
  return { ...box, accepted, head };
}

async function sameHunkRebaseSandbox(initialPrefixLines = 0, rebasedPrefixLines = 1) {
  const box = (await publishSandbox());
  const repeatedComments = Array.from({ length: 4 }, () => "    # same context");
  const spacerComments = Array.from({ length: 8 }, () => "    # same context");
  const policy = (first: number, second: number) => [
    "def policy(admin):",
    ...repeatedComments,
    `    value = ${first}`,
    ...spacerComments,
    `    value = ${second}`,
    ...repeatedComments,
    "    return value",
    "",
  ].join("\n");
  const withPrefix = (first: number, second: number, lines: number) => [
    ...Array.from({ length: lines }, (_, index) => `# prefix ${index + 1}`),
    policy(first, second),
  ].filter(Boolean).join("\n");
  fs.writeFileSync(path.join(box.repo, "policy.py"), withPrefix(1, 1, initialPrefixLines));
  (await git(box.repo, "add", "policy.py"));
  (await git(box.repo, "commit", "-m", "add policy functions"));
  (await git(box.repo, "push", "origin", "main"));
  (await git(box.subject.worktreeDir, "fetch", "origin"));
  (await git(box.subject.worktreeDir, "rebase", "origin/main"));

  fs.writeFileSync(path.join(box.subject.worktreeDir, "policy.py"), policy(1, 2));
  (await git(box.subject.worktreeDir, "add", "policy.py"));
  (await git(box.subject.worktreeDir, "commit", "-m", "change first policy"));
  const accepted = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
  box.subject.lastPassedCommit = accepted;
  savePipelines([box.subject]);

  fs.writeFileSync(path.join(box.repo, "policy.py"), withPrefix(1, 1, rebasedPrefixLines));
  (await git(box.repo, "add", "policy.py"));
  (await git(box.repo, "commit", "-m", "advance main above policy"));
  (await git(box.repo, "push", "origin", "main"));
  (await git(box.subject.worktreeDir, "fetch", "origin"));
  (await git(box.subject.worktreeDir, "rebase", "origin/main"));
  const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
  return { ...box, accepted, head, policy: (first: number, second: number) => withPrefix(first, second, rebasedPrefixLines) };
}

async function siblingHunkRebaseSandbox(targetPath: string, siblingPath: string) {
  const box = (await publishSandbox());
  const comments = Array.from({ length: 4 }, () => "    # same context");
  const spacer = Array.from({ length: 8 }, () => "    # same context");
  const policy = (first: number, second: number) => [
    "def policy(admin):",
    ...comments,
    `    value = ${first}`,
    ...spacer,
    `    value = ${second}`,
    ...comments,
    "    return value",
    "",
  ].join("\n");
  const target = (first: number, second: number, prefixLines = 0) => [
    ...Array.from({ length: prefixLines }, (_, index) => `# prefix ${index + 1}`),
    policy(first, second),
  ].join("\n");
  const sibling = (lines: number) => Array.from({ length: lines }, (_, index) => `sibling ${index + 1}`).join("\n") + "\n";
  fs.mkdirSync(path.dirname(path.join(box.repo, targetPath)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(box.repo, siblingPath)), { recursive: true });
  fs.writeFileSync(path.join(box.repo, targetPath), target(1, 1));
  fs.writeFileSync(path.join(box.repo, siblingPath), sibling(10));
  (await git(box.repo, "add", targetPath, siblingPath));
  (await git(box.repo, "commit", "-m", "add policy files"));
  (await git(box.repo, "push", "origin", "main"));
  (await git(box.subject.worktreeDir, "fetch", "origin"));
  (await git(box.subject.worktreeDir, "rebase", "origin/main"));

  fs.writeFileSync(path.join(box.subject.worktreeDir, targetPath), target(1, 2));
  (await git(box.subject.worktreeDir, "add", targetPath));
  (await git(box.subject.worktreeDir, "commit", "-m", "change second policy"));
  const accepted = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
  box.subject.lastPassedCommit = accepted;
  savePipelines([box.subject]);

  fs.writeFileSync(path.join(box.repo, targetPath), target(1, 1, 11));
  fs.writeFileSync(path.join(box.repo, siblingPath), sibling(1));
  (await git(box.repo, "add", targetPath, siblingPath));
  (await git(box.repo, "commit", "-m", "advance target and sibling"));
  (await git(box.repo, "push", "origin", "main"));
  (await git(box.subject.worktreeDir, "fetch", "origin"));
  (await git(box.subject.worktreeDir, "rebase", "origin/main"));
  const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
  return { ...box, accepted, head, target: (first: number, second: number) => target(first, second, 11) };
}

for (const when of ["before", "during-budget"] as const) test("an unreadable role memory refuses publication before the push, quoting no lesson: " + when, async () => {
  const box = (await publishSandbox());
  try {
    fs.mkdirSync(path.join(box.subject.worktreeDir, "scripts"));
    fs.writeFileSync(path.join(box.subject.worktreeDir, "scripts/local-gate-tests.ts"), "// comparator marker\n");
    const head = (await box.commit("accepted.txt", "accepted\n"));
    const rule = "When a change adds a branch for empty or missing input, write the test for that branch in the same commit.";
    /* Stored by another process and then damaged, so this one first opens it damaged. */
    const request = { pipelineId: "p-unreadable", stageId: "fix", attempt: 1 };
    const stored = spawnSync(process.execPath, ["-e", `const store = await import(${JSON.stringify(path.resolve(import.meta.dir, "../memory/roleStore.ts"))});
store.recordLessonRequest({ ...${JSON.stringify(request)}, project: "viewer", roleId: "builder", conversationId: "conversation_unreadable", at: "2026-10-07T12:00:00.000Z" });
store.leaveLessons({ request: ${JSON.stringify(request)}, source: { ...${JSON.stringify(request)}, project: "viewer", roleId: "builder", fixRound: true, conversationId: "conversation_unreadable" },
  lessons: [{ scope: "role", rule: ${JSON.stringify(rule)}, why: "Review failed on an untested empty-input path." }], none: null });`], { env: { ...process.env, LLV_STATE_DIR: publicationState }, encoding: "utf8" });
    expect(stored.stderr).toBe("");
    expect(stored.status).toBe(0);
    let damaged = false;
    const damage = () => {
      const database = new Database(path.join(publicationState, "state.sqlite"));
      try {
        database.query("UPDATE state_rows SET value_json = ? WHERE collection = 'role_memory' AND row_key LIKE 'r:%'")
          .run(JSON.stringify({ kind: "rule", id: 7, rule }));
        // Bun's run().changes also counts the privacy revision trigger.
        expect(database.query<{ count: number }, []>("SELECT changes() AS count").get()).toEqual({ count: 1 });
      } finally { database.close(); }
      damaged = true;
    };
    if (when === "before") damage();
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      const result = await realExec(command, args, cwd, env, options);
      if (!damaged && command === "git" && args[0] === "diff" && args.includes("--no-renames")) damage();
      return result;
    };
    const result = await publishPipelineBranch(box.subject, exec, { acceptedSha: head });

    expect(damaged).toBe(true);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("role memory could not be read");
    expect(JSON.stringify(result)).not.toContain("empty or missing input");
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
}, 60_000);

test.each(["update", "revert"])("stage reconciliation retains accepted history followed by a builder %s", async (operation) => {
  const box = (await rebasedStageSandbox());
  try {
    if (operation === "revert") (await git(box.subject.worktreeDir, "revert", "--no-edit", box.head));
    else (await box.commit("accepted.txt", "updated builder behavior\n"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    expect((await git(box.subject.worktreeDir, "cherry", head, box.accepted))).toBe(`- ${box.accepted}`);
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${head} ${box.accepted}`);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation rejects an amended replay moved to an identical hunk in the same function", async () => {
  const box = (await sameHunkRebaseSandbox(0, 11));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "policy.py"), box.policy(2, 1));
    (await git(box.subject.worktreeDir, "add", "policy.py"));
    (await git(box.subject.worktreeDir, "commit", "--amend", "--no-edit"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const main = (await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0];
    const cherry = (await git(box.subject.worktreeDir, "cherry", head, box.accepted));
    expect(cherry).toBe(`- ${box.accepted}`);

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(box.accepted));
    expect(box.subject.lastPassedCommit).toBe(box.accepted);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0]).toBe(main);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation retains nested multi-file replay paths", async () => {
  const box = (await publishSandbox());
  try {
    fs.mkdirSync(path.join(box.subject.worktreeDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(box.subject.worktreeDir, "src", "one.py"), "one = 1\n");
    fs.writeFileSync(path.join(box.subject.worktreeDir, "src", "two.py"), "two = 1\n");
    (await git(box.subject.worktreeDir, "add", "src/one.py", "src/two.py"));
    (await git(box.subject.worktreeDir, "commit", "-m", "accepted nested policy files"));
    const accepted = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    box.subject.lastPassedCommit = accepted;
    savePipelines([box.subject]);

    fs.writeFileSync(path.join(box.repo, "main.txt"), "new main\n");
    (await git(box.repo, "add", "main.txt"));
    (await git(box.repo, "commit", "-m", "advance main"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "rebase", "origin/main"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", `${result.sha}^{tree}`)))
      .toBe((await git(box.subject.worktreeDir, "rev-parse", `${head}^{tree}`)));
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation skips unrelated large main-only patches and still publishes the preserved tree", async () => {
  const box = (await publishSandbox());
  try {
    const accepted = (await box.commit("accepted.txt", "accepted work\n"));
    box.subject.lastPassedCommit = accepted;
    savePipelines([box.subject]);

    fs.writeFileSync(path.join(box.repo, "asset.bin"), crypto.randomBytes(1_200_000));
    (await git(box.repo, "add", "asset.bin"));
    (await git(box.repo, "commit", "-m", "add large unrelated main asset"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "fetch", "origin"));
    (await git(box.subject.worktreeDir, "rebase", "origin/main"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    expect((await git(box.subject.worktreeDir, "cherry", head, accepted))).toBe(`- ${accepted}`);

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", `${result.sha}^{tree}`))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${head} ${accepted}`);
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: result.sha })).toMatchObject({
      ok: true, sha: result.sha, remote: "published",
    });
    expect((await box.originHead())).toBe(result.sha);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation reads a large relevant binary replay without truncation", async () => {
  const box = (await publishSandbox());
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "accepted.bin"), crypto.randomBytes(1_200_000));
    (await git(box.subject.worktreeDir, "add", "accepted.bin"));
    (await git(box.subject.worktreeDir, "commit", "-m", "accept a large binary asset"));
    const accepted = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    box.subject.lastPassedCommit = accepted;
    savePipelines([box.subject]);

    fs.writeFileSync(path.join(box.repo, "main.txt"), "new main work\n");
    (await git(box.repo, "add", "main.txt"));
    (await git(box.repo, "commit", "-m", "advance main beside the binary replay"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "fetch", "origin"));
    (await git(box.subject.worktreeDir, "rebase", "origin/main"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", `${result.sha}^{tree}`))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${head} ${accepted}`);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation rejects a same-function hunk relocation despite sibling file deltas", async () => {
  const box = (await siblingHunkRebaseSandbox("src/policy.py", "src/other.py"));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "src/policy.py"), box.target(2, 1));
    (await git(box.subject.worktreeDir, "add", "src/policy.py"));
    (await git(box.subject.worktreeDir, "commit", "--amend", "--no-edit"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const main = (await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0];

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(box.accepted));
    expect(box.subject.lastPassedCommit).toBe(box.accepted);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0]).toBe(main);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation treats bracketed tracked filenames literally when mapping replay hunks", async () => {
  const box = (await siblingHunkRebaseSandbox("policy[12].py", "policy1.py"));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "policy[12].py"), box.target(2, 1));
    (await git(box.subject.worktreeDir, "add", "policy[12].py"));
    (await git(box.subject.worktreeDir, "commit", "--amend", "--no-edit"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const main = (await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0];

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(box.accepted));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await git(box.subject.worktreeDir, "ls-remote", "--heads", "origin", "refs/heads/main")).split(/\s+/)[0]).toBe(main);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([
  ["one-line insertion with omitted new count", "@@ -0,0 +1 @@\n", 13, 12],
  ["multi-line insertion", "@@ -0,0 +1,11 @@\n", 23, 12],
  ["one-line deletion with omitted old count", "@@ -3 +2,0 @@\n", 2, 3],
  ["multi-line deletion", "@@ -12,11 +12,0 @@\n", 12, 23],
])("replay location mapping handles %s", async (_case, diffHunk, replayStart, expectedAcceptedStart) => {
  const subject = pipeline();
  const accepted = "a".repeat(40);
  const replay = "b".repeat(40);
  const mappingExec: ExecPort = (_command, args) => {
    if (args[0] === "rev-parse") {
      return { code: 0, stdout: args[1] === `${accepted}^` ? "c".repeat(40) : "d".repeat(40), stderr: "" };
    }
    return { code: 0, stdout: diffHunk, stderr: "" };
  };

  expect((await mapReplayPatchLocation(subject, accepted, replay, { path: "policy.py", start: replayStart }, mappingExec)))
    .toBe(expectedAcceptedStart);
});

test.each([
  ["single-line insertion with omitted counts", 0, 1],
  ["multi-line insertion", 0, 11],
])("stage reconciliation maps a location-preserving replay after %s and later builder edits", async (_case, initialPrefixLines, rebasedPrefixLines) => {
  const box = (await sameHunkRebaseSandbox(initialPrefixLines, rebasedPrefixLines));
  try {
    const builderHead = (await box.commit("builder.txt", "later builder work\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    expect((await git(box.subject.worktreeDir, "cherry", builderHead, box.accepted))).toBe(`- ${box.accepted}`);

    const result = (await reconcilePipelineStageHead(box.subject, builderHead, realExec));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${builderHead} ${box.accepted}`);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation accepts squashed content and uses the owner noreply identity", async () => {
  const box = (await rebasedStageSandbox());
  try {
    (await box.commit("build.txt", "new builder work\n"));
    (await git(box.subject.worktreeDir, "reset", "--soft", "origin/main"));
    (await git(box.subject.worktreeDir, "commit", "-m", "squashed builder work"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${head} ${box.accepted}`);
    const name = await git(box.subject.worktreeDir, "config", "user.name");
    expect((await git(box.subject.worktreeDir, "show", "-s", "--format=%an|%ae|%cn|%ce", result.sha)))
      .toBe([name, fixtureNoreply, name, fixtureNoreply].join("|"));
    expect((await git(box.subject.worktreeDir, "status", "--porcelain"))).toBe("");
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["noreply", "no-reply", "forge-account", "forge-role", "mailbox-name", "international-domain", "quoted-forge-account"])("stage reconciliation preserves an admitted literal %s identity", async (role) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.branch = "main";
    const base = await box.run("rev-parse", "HEAD");
    const addresses: Record<string, string> = {
      "forge-account": ["fixture-tool", "users.noreply.github.com"].join("@"),
      "forge-role": ["support", "github.com"].join("@"),
      "mailbox-name": ["noreply", "example.invalid"].join("@"),
      "international-domain": ["noreply", "bücher.example.invalid"].join("@"),
      "quoted-forge-account": ['"fixture-tool"', "users.noreply.github.com"].join("@"),
    };
    const address = addresses[role] ?? [role, "example.invalid"].join("@");
    const configured = { GIT_AUTHOR_NAME: role === "mailbox-name" ? `Fixture Builder ${address}` : "Fixture Builder", GIT_AUTHOR_EMAIL: address,
      GIT_COMMITTER_NAME: "Fixture Publisher", GIT_COMMITTER_EMAIL: address };
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    if (role === "quoted-forge-account") {
      // Porcelain strips a leading quote from an identity. Record the valid
      // literal mailbox directly, as another Git object writer can do.
      const tree = await box.run("write-tree");
      const object = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: box.repo, env: box.env, encoding: "utf8",
        input: `tree ${tree}\nparent ${base}\nauthor ${configured.GIT_AUTHOR_NAME} <${address}> 1700000000 +0000\n`
          + `committer ${configured.GIT_COMMITTER_NAME} <${address}> 1700000000 +0000\n\nconfigured machine work\n`,
      });
      expect(object.status).toBe(0);
      await box.run("update-ref", "HEAD", object.stdout.trim(), base);
    } else {
      expect((await box.exec("git", ["commit", "-m", "configured machine work"], box.repo, configured)).code).toBe(0);
    }
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    expect(await box.run("show", "-s", "--format=%an|%ae|%cn|%ce", subject.lastPassedCommit))
      .toBe(Object.values(configured).join("|"));
    const publication = () => box.exec(process.execPath, [path.resolve("scripts/privacy-publication-gate.ts"),
      "--repository", box.repo, "--base", base, "--check-commits"], box.repo);
    expect((await publication()).code).toBe(0);
    await box.run("reset", "--soft", base);
    expect((await box.exec("git", ["commit", "-m", "equivalent controller work"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const head = await box.run("rev-parse", "HEAD");
    const tree = await box.run("rev-parse", "HEAD^{tree}");

    expect(await reconcilePipelineStageHead(subject, head, box.exec)).toMatchObject({ ok: true });
    expect(await box.run("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect((await box.exec("git", ["merge-base", "--is-ancestor", subject.lastPassedCommit, "HEAD"], box.repo)).code).toBe(0);
    expect(await box.run("show", "-s", "--format=%an|%ae|%cn|%ce", subject.lastPassedCommit))
      .toBe(Object.values(configured).join("|"));
    expect((await publication()).code).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([
  { field: "GIT_AUTHOR_EMAIL", ancestor: false },
  { field: "GIT_AUTHOR_NAME", ancestor: false },
  { field: "GIT_COMMITTER_EMAIL", ancestor: false },
  { field: "GIT_COMMITTER_NAME", ancestor: false },
  { field: "GIT_AUTHOR_EMAIL", ancestor: true },
])("stage reconciliation refuses to restore a rejected $field before a clean recommit (ancestor: $ancestor)", async ({ field, ancestor }) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline();
    subject.worktreeDir = box.repo; subject.branch = "main";
    const base = await box.run("rev-parse", "HEAD");
    const email = ["rejected", "example.invalid"].join("@");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "accepted work"], box.repo,
      { ...controllerCommitIdentityEnv(), [field]: email })).code).toBe(0);
    const rejectedCommit = await box.run("rev-parse", "HEAD");
    if (ancestor) expect((await box.exec("git", ["commit", "--allow-empty", "-m", "canonical accepted tip"],
      box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const publication = () => box.exec(process.execPath, [path.resolve("scripts/privacy-publication-gate.ts"),
      "--repository", box.repo, "--base", base, "--check-commits", "--require-known-values"], box.repo, {
      // The gate's generic rules admit example addresses. Protect this synthetic
      // fixture value explicitly to reproduce a known-identity rejection.
      LLV_PRIVACY_KNOWN_VALUES: email, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
      LLV_PRIVACY_KNOWN_VALUES_FILE: undefined, LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: undefined,
    });
    const rejected = await publication();
    expect(rejected.code).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain("merge_boundary:");
    expect(rejected.stdout).toContain("known_value:");
    if (ancestor) await box.run("reset", "--soft", rejectedCommit);
    expect((await box.exec("git", ["commit", "--amend", "--reset-author", "--no-edit"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const head = await box.run("rev-parse", "HEAD");
    const tree = await box.run("rev-parse", "HEAD^{tree}");
    expect((await publication()).code).toBe(0);
    // Replacement objects must not hide an unsafe ancestor's literal identity.
    if (ancestor) await box.run("replace", rejectedCommit, head);

    const result = await reconcilePipelineStageHead(subject, head, box.exec);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("reconciliation restored rejected history");
    expect(result.error).toContain("identity");
    expect(result.error).not.toContain(email);
    expect(await box.run("rev-parse", "HEAD")).toBe(head);
    expect(await box.run("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect((await box.exec("git", ["--no-replace-objects", "merge-base", "--is-ancestor", subject.lastPassedCommit, "HEAD"], box.repo)).code).toBe(1);
    expect((await publication()).code).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([{ machine: false, ancestor: false }, { machine: true, ancestor: false },
  { machine: false, ancestor: true }, { machine: true, ancestor: true }])(
  "stage reconciliation checks restored attribution trailers (machine: $machine, ancestor: $ancestor)", async ({ machine, ancestor }) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.branch = "main";
    const base = await box.run("rev-parse", "HEAD");
    const email = [machine ? "noreply" : "rejected", "example.invalid"].join("@");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "accepted work", "-m", `Co-Authored-By: Fixture <${email}>`],
      box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const attributed = await box.run("rev-parse", "HEAD");
    if (ancestor) expect((await box.exec("git", ["commit", "--allow-empty", "-m", "canonical accepted tip"],
      box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const publication = () => box.exec(process.execPath, [path.resolve("scripts/privacy-publication-gate.ts"),
      "--repository", box.repo, "--base", base, "--check-commits"], box.repo, {
      LLV_PRIVACY_KNOWN_VALUES: machine ? undefined : email, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
      LLV_PRIVACY_KNOWN_VALUES_FILE: undefined, LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: undefined,
    });
    expect((await publication()).code).toBe(machine ? 0 : 1);
    if (ancestor) await box.run("reset", "--soft", attributed);
    expect((await box.exec("git", ["commit", "--amend", "-m", "accepted work"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const head = await box.run("rev-parse", "HEAD"), tree = await box.run("rev-parse", "HEAD^{tree}");
    expect((await publication()).code).toBe(0);
    if (ancestor) await box.run("replace", attributed, head);
    const result = await reconcilePipelineStageHead(subject, head, box.exec);
    expect(result.ok).toBe(machine);
    if (!machine) {
      if (result.ok) throw new Error("reconciliation restored rejected trailer");
      expect(result.error).toContain("message");
      expect(result.error).toContain("values withheld");
      expect(result.error).not.toContain(email);
      expect(await box.run("rev-parse", "HEAD")).toBe(head);
    }
    expect(await box.run("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect((await publication()).code).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["home", "mac-home", "credential"] as const)("stage reconciliation refuses restored commit message %s findings", async (kind) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.branch = "main";
    const base = await box.run("rev-parse", "HEAD");
    const message = kind === "home" || kind === "mac-home"
      ? ["/", kind === "home" ? "home/" : "Users/", "fixture-person/", "work"].join("")
      : String.fromCharCode(115, 107, 45) + "syntheticcredentialfixture";
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    expect((await box.exec("git", ["commit", "-m", "accepted work", "-m", message], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    subject.lastPassedCommit = await box.run("rev-parse", "HEAD");
    const publication = () => box.exec(process.execPath, [path.resolve("scripts/privacy-publication-gate.ts"),
      "--repository", box.repo, "--base", base, "--check-commits"], box.repo);
    expect((await publication()).code).toBe(1);
    expect((await box.exec("git", ["commit", "--amend", "-m", "accepted work"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const head = await box.run("rev-parse", "HEAD"), tree = await box.run("rev-parse", "HEAD^{tree}");
    expect((await publication()).code).toBe(0);
    const result = await reconcilePipelineStageHead(subject, head, box.exec);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("reconciliation restored rejected message");
    expect(result.error).toContain("values withheld");
    expect(result.error).not.toContain(message);
    expect(await box.run("rev-parse", "HEAD")).toBe(head);
    expect(await box.run("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect((await publication()).code).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["nul", "legacy-encoding"] as const)("stage reconciliation reads literal restored commit messages (%s)", async (shape) => {
  const box = await isolatedIdentityRepo();
  try {
    const subject = pipeline(); subject.worktreeDir = box.repo; subject.branch = "main";
    const base = await box.run("rev-parse", "HEAD");
    fs.writeFileSync(path.join(box.repo, "source.ts"), "export const value = 2;\n");
    await box.run("add", "source.ts");
    const email = ["rejected", "example.invalid"].join("@");
    const role = ["noreply", "example.invalid"].join("@");
    const object = spawnSync("git", ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"], {
      cwd: box.repo, env: box.env, encoding: "utf8",
      input: `tree ${await box.run("write-tree")}\nparent ${base}\nauthor Fixture <${role}> 1700000000 +0000\n`
        + `committer Fixture <${role}> 1700000000 +0000\n`
        + (shape === "legacy-encoding" ? "encoding ISO-8859-1\n" : "")
        + "\naccepted work\n\n" + (shape === "nul" ? `\0Co-Authored-By: Fixture <${email}>\n` : ""),
    });
    expect(object.status).toBe(0);
    subject.lastPassedCommit = object.stdout.trim();
    await box.run("update-ref", "HEAD", subject.lastPassedCommit, base);
    const publication = () => box.exec(process.execPath, [path.resolve("scripts/privacy-publication-gate.ts"),
      "--repository", box.repo, "--base", base, "--check-commits"], box.repo, {
      LLV_PRIVACY_KNOWN_VALUES: email, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain",
      LLV_PRIVACY_KNOWN_VALUES_FILE: undefined, LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: undefined,
    });
    expect((await publication()).code).toBe(1);
    await box.run("reset", "--soft", base);
    expect((await box.exec("git", ["commit", "-m", "accepted work"], box.repo, controllerCommitIdentityEnv())).code).toBe(0);
    const head = await box.run("rev-parse", "HEAD"), tree = await box.run("rev-parse", "HEAD^{tree}");
    expect((await publication()).code).toBe(0);
    expect(await reconcilePipelineStageHead(subject, head, box.exec)).toMatchObject({ ok: false });
    expect(await box.run("rev-parse", "HEAD")).toBe(head);
    expect(await box.run("rev-parse", "HEAD^{tree}")).toBe(tree);
    expect((await publication()).code).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["ours", "union"])("stage reconciliation ignores repository %s merge policies when checking dropped accepted content", async (policy) => {
  let deleted = "";
  const box = (await rebasedStageSandbox(async (fixture) => {
    (await fixture.commit(".gitattributes", `base.txt merge=${policy}\n`));
    deleted = (await fixture.commit("base.txt", "accepted replacement\n"));
  }));
  try {
    (await git(box.subject.worktreeDir, "config", "merge.ours.driver", "true"));
    (await box.commit("base.txt", "base\nbuilder extra\n"));
    (await git(box.subject.worktreeDir, "reset", "--soft", "origin/main"));
    (await git(box.subject.worktreeDir, "commit", "-m", "rewrite dropping accepted replacement"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(deleted));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([
  ["Python indentation", "def deliver(allowed):\n    sent = []\n    if allowed:\n        pass\n        sent.append('sent')\n    return sent\n", "def deliver(allowed):\n    sent = []\n    if allowed:\n        pass\n    sent.append('sent')\n    return sent\n"],
  ["significant token spacing", "value = 'a b'\n", "value = 'ab'\n"],
])("stage reconciliation parks a whitespace-only loss in accepted %s work", async (_case, acceptedContent, rewrittenContent) => {
  const box = (await rebasedStageSandbox(async (fixture) => {
    fs.writeFileSync(path.join(fixture.subject.worktreeDir, "policy.py"), acceptedContent);
    (await git(fixture.subject.worktreeDir, "add", "policy.py"));
  }));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "policy.py"), rewrittenContent);
    (await git(box.subject.worktreeDir, "add", "policy.py"));
    (await git(box.subject.worktreeDir, "commit", "--amend", "--no-edit"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    expect((await git(box.subject.worktreeDir, "cherry", head, box.accepted))).toBe(`- ${box.accepted}`);

    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(box.accepted));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation parks when an amended replay drops a plus-prefixed code line", async () => {
  const acceptedBody = "++counter; console.log('a b');\n";
  const box = (await rebasedStageSandbox(undefined, acceptedBody));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "accepted.txt"), "++counter; console.log('ab');\n");
    (await git(box.subject.worktreeDir, "add", "accepted.txt"));
    (await git(box.subject.worktreeDir, "commit", "--amend", "--no-edit"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));

    expect((await git(box.subject.worktreeDir, "cherry", head, box.accepted))).toBe(`- ${box.accepted}`);
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(box.accepted));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation retains accepted replacements when the builder extends an existing file", async () => {
  const box = (await rebasedStageSandbox(async (fixture) => { (await fixture.commit("base.txt", "accepted replacement\n")); }));
  try {
    const head = (await box.commit("base.txt", "accepted replacement\nbuilder extra\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
    expect((await git(box.subject.worktreeDir, "rev-list", "--parents", "-n", "1", result.sha))).toBe(`${result.sha} ${head} ${box.accepted}`);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([false, true])("stage reconciliation checks unique accepted merge content (preserved: %s)", async (preserved) => {
  let acceptedMerge = "";
  const box = (await rebasedStageSandbox(async (fixture) => {
    const base = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await fixture.commit("side.txt", "accepted side\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    const firstParent = (await fixture.commit("first-parent.txt", "accepted first parent\n"));
    (await fixture.commit("resolution.txt", "unique merge content\n"));
    const tree = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    acceptedMerge = (await git(fixture.subject.worktreeDir, "commit-tree", tree, "-p", firstParent, "-p", side, "-m", "accepted merge resolution"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", acceptedMerge));
  }));
  try {
    // Ordinary rebase drops merge commits, including their unique resolution.
    expect((await git(box.subject.worktreeDir, "cherry", box.head, box.accepted)).split("\n").every((line) => line.startsWith("- "))).toBe(true);
    if (preserved) {
      (await git(box.subject.worktreeDir, "rm", "side.txt"));
      (await box.commit("resolution.txt", "unique merge content\n"));
    }
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(preserved);
    if (result.ok) expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
    else {
      expect(result.error).toContain(shortId(acceptedMerge));
      expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
    }
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation retains an automatic accepted merge followed by builder edits", async () => {
  const box = (await rebasedStageSandbox(async (fixture) => {
    const base = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await fixture.commit("side.txt", "accepted side\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    (await fixture.commit("first-parent.txt", "accepted first parent\n"));
    (await git(fixture.subject.worktreeDir, "merge", "--no-ff", "--no-edit", side));
  }));
  try {
    const head = (await box.commit("side.txt", "updated builder behavior\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["merge", "linear"])("stage reconciliation retains an accepted merge resolution replayed in %s history before builder edits", async (history) => {
  const box = (await rebasedStageSandbox(async (fixture) => {
    const base = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await fixture.commit("side.txt", "accepted side\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    const firstParent = (await fixture.commit("first-parent.txt", "accepted first parent\n"));
    (await fixture.commit("resolution.txt", "unique merge resolution\n"));
    const tree = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const merge = (await git(fixture.subject.worktreeDir, "commit-tree", tree, "-p", firstParent, "-p", side, "-m", "accepted resolution"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", merge));
  }));
  try {
    (await git(box.subject.worktreeDir, "rm", "side.txt"));
    (await box.commit("resolution.txt", "unique merge resolution\n"));
    if (history === "merge") {
      const replayTree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
      const replay = (await git(box.subject.worktreeDir, "commit-tree", replayTree, "-p", box.head, "-p", "origin/main", "-m", "replayed merge resolution"));
      (await git(box.subject.worktreeDir, "reset", "--hard", replay));
    }
    const head = (await box.commit("resolution.txt", "updated builder behavior\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation retains an accepted octopus merge followed by builder edits", async () => {
  const box = (await rebasedStageSandbox(async (fixture) => {
    const base = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await fixture.commit("side.txt", "accepted side\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    const other = (await fixture.commit("other-side.txt", "accepted other side\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    (await fixture.commit("first-parent.txt", "accepted first parent\n"));
    (await git(fixture.subject.worktreeDir, "merge", "--no-ff", "--no-edit", side, other));
  }));
  try {
    const head = (await box.commit("side.txt", "updated builder behavior\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    expect((await reconcilePipelineStageHead(box.subject, head, realExec)).ok).toBe(true);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation names a dropped merge resolution that restored common-base content", async () => {
  const box = (await publishSandbox());
  try {
    const base = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await box.commit("base.txt", "side change\n"));
    (await git(box.subject.worktreeDir, "reset", "--hard", base));
    const first = (await box.commit("base.txt", "first change\n"));
    (await box.commit("base.txt", "base\n"));
    const acceptedTree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const accepted = (await git(box.subject.worktreeDir, "commit-tree", acceptedTree, "-p", first, "-p", side, "-m", "accepted base restoration"));
    box.subject.lastPassedCommit = accepted;
    (await box.commit("main.txt", "new main\n"));
    (await git(box.repo, "cherry-pick", (await git(box.subject.worktreeDir, "rev-parse", "HEAD"))));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "reset", "--hard", "origin/main"));
    (await git(box.subject.worktreeDir, "cherry-pick", first));
    const newFirst = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const wrongTree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    (await git(box.subject.worktreeDir, "reset", "--hard", "origin/main"));
    (await git(box.subject.worktreeDir, "cherry-pick", side));
    const newSide = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const head = (await git(box.subject.worktreeDir, "commit-tree", wrongTree, "-p", newFirst, "-p", newSide, "-m", "rewrite drops accepted resolution"));
    (await git(box.subject.worktreeDir, "reset", "--hard", head));
    expect((await git(box.subject.worktreeDir, "cherry", head, accepted)).split("\n").every((line) => line.startsWith("- "))).toBe(true);
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(accepted));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([false, true])("stage reconciliation detects accepted merge exclusions (extra resolution: %s)", async (extraResolution) => {
  let acceptedMerge = "";
  const box = (await rebasedStageSandbox(async (fixture) => {
    const base = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await fixture.commit("excluded.txt", "excluded side change\n"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", base));
    const first = (await fixture.commit("first.txt", "accepted first parent\n"));
    if (extraResolution) (await fixture.commit("resolution.txt", "unique resolution\n"));
    const tree = (await git(fixture.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    acceptedMerge = (await git(fixture.subject.worktreeDir, "commit-tree", tree, "-p", first, "-p", side, "-m", "accepted exclusion"));
    (await git(fixture.subject.worktreeDir, "reset", "--hard", acceptedMerge));
  }));
  try {
    if (extraResolution) (await box.commit("resolution.txt", "unique resolution\n"));
    const head = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(shortId(acceptedMerge));
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(head);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation preserves accepted conflict resolution with newer main content in the same file", async () => {
  const box = (await publishSandbox());
  try {
    fs.writeFileSync(path.join(box.repo, "base.txt"), "keep\noriginal\ntail\n");
    (await git(box.repo, "add", "base.txt"));
    (await git(box.repo, "commit", "-m", "common content"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "rebase", "origin/main"));
    const base = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await box.commit("base.txt", "keep\nside\ntail\n"));
    (await git(box.subject.worktreeDir, "reset", "--hard", base));
    const first = (await box.commit("base.txt", "keep\nfirst\ntail\n"));
    (await box.commit("base.txt", "keep\nresolved\ntail\n"));
    const acceptedTree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const accepted = (await git(box.subject.worktreeDir, "commit-tree", acceptedTree, "-p", first, "-p", side, "-m", "accepted conflict resolution"));
    box.subject.lastPassedCommit = accepted;
    fs.writeFileSync(path.join(box.repo, "base.txt"), "keep\noriginal\ntail\nnew main\n");
    (await git(box.repo, "add", "base.txt"));
    (await git(box.repo, "commit", "-m", "advance main in resolved file"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "reset", "--hard", "origin/main"));
    (await git(box.subject.worktreeDir, "cherry-pick", first));
    const newFirst = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    (await git(box.subject.worktreeDir, "reset", "--hard", "origin/main"));
    (await git(box.subject.worktreeDir, "cherry-pick", side));
    const newSide = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    (await box.commit("base.txt", "keep\nresolved\ntail\nnew main\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const head = (await git(box.subject.worktreeDir, "commit-tree", tree, "-p", newFirst, "-p", newSide, "-m", "replayed resolution with main content"));
    (await git(box.subject.worktreeDir, "reset", "--hard", head));
    expect((await reconcilePipelineStageHead(box.subject, head, realExec)).ok).toBe(true);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(tree);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([true, false])("stage reconciliation uses the final accepted resolution after a squash (preserved: %s)", async (preserved) => {
  const box = (await publishSandbox());
  try {
    const base = (await git(box.subject.worktreeDir, "rev-parse", "HEAD"));
    const side = (await box.commit("side.txt", "accepted side\n"));
    (await git(box.subject.worktreeDir, "reset", "--hard", base));
    const first = (await box.commit("first.txt", "accepted first parent\n"));
    (await box.commit("resolution.txt", "initial resolution\n"));
    const tree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const merge = (await git(box.subject.worktreeDir, "commit-tree", tree, "-p", first, "-p", side, "-m", "accepted resolution"));
    (await git(box.subject.worktreeDir, "reset", "--hard", merge));
    const accepted = (await box.commit("resolution.txt", "final accepted resolution\n"));
    box.subject.lastPassedCommit = accepted;
    fs.writeFileSync(path.join(box.repo, "main.txt"), "new main\n");
    (await git(box.repo, "add", "main.txt"));
    (await git(box.repo, "commit", "-m", "advance main"));
    (await git(box.repo, "push", "origin", "main"));
    (await git(box.subject.worktreeDir, "reset", "--soft", "origin/main"));
    if (!preserved) fs.writeFileSync(path.join(box.subject.worktreeDir, "resolution.txt"), "initial resolution\n");
    const head = (await box.commit("main.txt", "new main\n"));
    const selectedTree = (await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"));
    const result = (await reconcilePipelineStageHead(box.subject, head, realExec));
    expect(result.ok).toBe(preserved);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD^{tree}"))).toBe(selectedTree);
    if (!result.ok) expect(result.error).toContain(shortId(accepted));
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("stage reconciliation cannot overwrite a head that advances at the ref update", async () => {
  const box = (await rebasedStageSandbox());
  try {
    let advanced: string | null = null;
    const racing: ExecPort = async (command, args, cwd, env) => {
      if (command === "git" && args[0] === "update-ref") advanced = (await box.commit("concurrent.txt", "concurrent work\n"));
      return (await realExec(command, args, cwd, env));
    };
    const result = (await reconcilePipelineStageHead(box.subject, box.head, racing));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("fencing the stage reconciliation merge");
    expect(advanced).not.toBeNull();
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(advanced!);
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "concurrent.txt"), "utf8")).toBe("concurrent work\n");
    expect((await box.originHead())).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("reconciled delivery remains fenced against a foreign publisher", async () => {
  const box = (await rebasedStageSandbox());
  try {
    (await git(box.subject.worktreeDir, "push", "origin", `${box.accepted}:refs/heads/${box.subject.branch}`));
    const result = (await reconcilePipelineStageHead(box.subject, box.head, realExec));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    const foreign = { ...box.subject, id: "foreign-publisher" };
    expect(await publishPipelineBranch(foreign, realExec, { acceptedSha: result.sha })).toMatchObject({ ok: false });
    expect((await box.originHead())).toBe(box.accepted);
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: result.sha })).toMatchObject({ ok: true, sha: result.sha, remote: "published" });
    expect((await box.originHead())).toBe(result.sha);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("publishPipelineBranch pushes the passed commit and confirms origin carries it", async () => {
  const box = (await publishSandbox());
  try {
    const passed = (await box.commit("stage.txt", "stage work\n"));
    expect((await box.originHead())).toBe("");

    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: passed })).toMatchObject({ ok: true, sha: passed, remote: "published" });
    expect((await box.originHead())).toBe(passed);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publishPipelineBranch fast-forwards a branch it already published", async () => {
  const box = (await publishSandbox());
  try {
    const first = (await box.commit("one.txt", "one\n"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: first })).toMatchObject({ ok: true, sha: first });
    const second = (await box.commit("two.txt", "two\n"));

    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: second, publishedSha: first })).toMatchObject({ ok: true, sha: second, remote: "published" });
    expect((await box.originHead())).toBe(second);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("an independent internal lane cannot publish a fast-forward to another lane's target", async () => {
  const box = (await publishSandbox());
  try {
    const ownerHead = (await box.commit("owner.txt", "owner work\n"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: ownerHead })).toMatchObject({ ok: true });
    const comparisonDirectory = path.join(box.root, "repo-pipeline-comparison-lane");
    (await git(box.root, "clone", "--branch", box.subject.branch, box.origin, comparisonDirectory));
    (await git(comparisonDirectory, "checkout", "-b", "pipeline/task-comparison-lane"));
    (await git(comparisonDirectory, "config", "user.name", "Comparison Test"));
    (await git(comparisonDirectory, "config", "user.email", "comparison-test"));
    (await git(comparisonDirectory, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(comparisonDirectory, "comparison.txt"), "local comparison\n");
    (await git(comparisonDirectory, "add", "comparison.txt"));
    (await git(comparisonDirectory, "commit", "-m", "local comparison"));
    const comparisonHead = (await git(comparisonDirectory, "rev-parse", "HEAD"));
    const comparison: Pipeline = {
      ...box.subject,
      id: "comparison-lane",
      publication: "internal",
      repoDir: box.repo,
      branch: "pipeline/task-comparison-lane",
      worktreeDir: comparisonDirectory,
    };
    await createPipelineWithDelivery(comparison, box.subject.delivery!.target);

    // Ancestry alone admits this write. Delivery ownership must refuse it.
    (await git(comparisonDirectory, "merge-base", "--is-ancestor", ownerHead, comparisonHead));
    const result = await publishPipelineBranch(comparison, realExec, { acceptedSha: comparisonHead });
    expect({ allowed: result.ok, remoteHead: (await box.originHead()) }).toEqual({ allowed: false, remoteHead: ownerHead });
    expect((await git(comparisonDirectory, "rev-parse", "HEAD"))).toBe(comparisonHead);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publishPipelineBranch refuses a diverged remote and leaves both revisions intact", async () => {
  const box = (await publishSandbox());
  try {
    const shared = (await box.commit("shared.txt", "shared\n"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: shared })).toMatchObject({ ok: true, sha: shared });

    /* Someone else's repair lands on the remote branch; the local head does not
       contain it. Publishing it away would destroy that work. */
    const other = path.join(box.root, "other");
    (await git(box.root, "clone", "--branch", box.subject.branch, box.origin, other));
    (await git(other, "config", "user.email", "pipeline-test@example.com"));
    (await git(other, "config", "user.name", "Pipeline Test"));
    (await git(other, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(other, "repair.txt"), "remote repair\n");
    (await git(other, "add", "-A"));
    (await git(other, "commit", "-m", "remote repair"));
    (await git(other, "push", "origin", box.subject.branch));
    const remoteRepair = (await git(other, "rev-parse", "HEAD"));

    const local = (await box.commit("local.txt", "local\n"));
    const refused = await publishPipelineBranch(box.subject, realExec, { acceptedSha: local, publishedSha: shared });

    expect(refused).toEqual({
      ok: false,
      error: "the local and remote pipeline branches diverged; fetch and merge the remote commits into this worktree, then retry publication; both tips are preserved",
    });
    expect((await box.originHead())).toBe(remoteRepair);
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(local);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publication releases the SQLite lease during Git and refuses an in-flight takeover", async () => {
  const box = (await publishSandbox());
  try {
    const comparison = { ...box.subject, id: "comparison", branch: "pipeline/task-comparison", worktreeDir: path.join(box.root, "repo-pipeline-comparison") };
    await createPipelineWithDelivery(comparison, box.subject.delivery!.target);
    const head = (await box.commit("reserved.txt", "accepted\n"));
    let takeover: ReturnType<typeof takeoverPipelineDelivery> | undefined;
    const racing: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "git" && args[0] === "push") {
        const db = new Database(path.join(publicationState, "state.sqlite"), { readonly: true });
        try { expect(db.query("SELECT count(*) AS n FROM state_leases WHERE collection='pipelines'").get()).toEqual({ n: 0 }); }
        finally { db.close(); }
        expect(findPipelineRecord(box.subject.id)?.delivery?.operation?.state).toBe("running");
        const lock = findPipelineRecord(box.subject.id)!.delivery!.operation!.executor!.lock;
        expect((await realExec("flock", ["-n", lock, "true"], cwd)).code).not.toBe(0);
        takeover = takeoverPipelineDelivery(comparison.id, box.subject.id, 1, "select comparison", "conversation_builder");
      }
      return (await realExec(command, args, cwd, env, options));
    };
    expect(await publishPipelineBranch(box.subject, racing, { acceptedSha: head })).toMatchObject({ ok: true, sha: head });
    expect((await takeover)?.error).toContain("in flight");
    expect((await box.originHead())).toBe(head);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["before-push", "after-confirm"] as const)("operator rejection fences publication and retains its real receipt: %s", async phase => {
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority, NOW } = await import("@/lib/tasks/proactive.fixture");
  const box = await publishSandbox();
  try {
    const { task } = await admitProactiveTask(candidate(`publication-${phase}`), context(), undefined, authority());
    box.subject.taskIds = [task.id];
    savePipelines([box.subject]);
    const head = await box.commit("accepted.txt", "accepted outcome\n");
    let effects = 0;
    const untouched: ExecPort = async () => { effects++; throw new Error("fenced effect ran"); };
    expect(await publishPipelineBranch(box.subject, untouched, { acceptedSha: head })).toMatchObject({ ok: false, error: expect.stringContaining("disabled") });
    expect(effects).toBe(0);
    await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task), undefined, () => new Date(NOW).toISOString());
    let rejected = false;
    const racing: ExecPort = async (command, args, cwd, env, options) => {
      const result = await realExec(command, args, cwd, env, options);
      if (!rejected && (phase === "before-push" || args.includes("ls-remote") && result.stdout.startsWith(head))) {
        await decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task));
        rejected = true;
      }
      return result;
    };
    const result = await publishPipelineBranch(box.subject, racing, { acceptedSha: head });
    expect(rejected).toBe(true);
    if (phase === "before-push") {
      expect(result).toMatchObject({ ok: false });
      expect(await box.originHead()).toBe("");
    } else {
      expect(result).toMatchObject({ ok: true, remote: "published", sha: head });
      expect(findPipelineRecord(box.subject.id)?.delivery?.operation).toMatchObject({ state: "settled", result: { ok: true, remote: "published" } });
      expect(await box.originHead()).toBe(head);
    }
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "accepted.txt"), "utf8")).toBe("accepted outcome\n");
    expect(await publishPipelineBranch(box.subject, untouched, { acceptedSha: head })).toMatchObject({ ok: false, error: expect.stringContaining("rejected") });
    expect(effects).toBe(0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each(["success", "refused", "unknown"] as const)("rejection during an active push preserves its child and settles the actual %s receipt", async outcome => {
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority, NOW } = await import("@/lib/tasks/proactive.fixture");
  const box = await publishSandbox();
  if (outcome === "refused") {
    fs.mkdirSync(path.join(box.origin, "hooks"), { recursive: true });
    await git(box.origin, "config", "core.hooksPath", path.join(box.origin, "hooks"));
    fs.writeFileSync(path.join(box.origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  }
  const interval = globalThis.setInterval;
  let watch: (() => void) | undefined;
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms === 50) watch = callback;
    return interval(callback, ms);
  }) as typeof setInterval;
  try {
    const project = `active-push-${outcome}`;
    const { task } = await admitProactiveTask({ ...candidate(project), project }, { ...context(), project }, undefined, authority());
    await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task), undefined, () => new Date(NOW).toISOString());
    box.subject.taskIds = [task.id];
    savePipelines([box.subject]);
    const head = await box.commit("accepted.txt", "retained outcome\n");
    let pushes = 0;
    let confirmations = 0;
    let abortedAtRejection: boolean | undefined;
    const racing: ExecPort = async (command, args, cwd, env, options) => {
      if (args.includes("push")) {
        pushes++;
        await decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task));
        expect(watch).toBeDefined();
        watch!();
        abortedAtRejection = options?.signal?.aborted;
      }
      if (pushes && args.includes("ls-remote")) {
        confirmations++;
        if (outcome === "unknown") return { code: 124, stdout: "", stderr: "fixture confirmation unavailable" };
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await publishPipelineBranch(box.subject, racing, { acceptedSha: head });
    expect(pushes).toBe(1);
    expect(abortedAtRejection).toBe(false);
    expect(result).toMatchObject(outcome === "success" ? { ok: true, remote: "published", sha: head }
      : outcome === "unknown" ? { ok: true, remote: "unreachable", uncertain: true, sha: head } : { ok: false });
    expect(confirmations).toBe(outcome !== "refused" ? 1 : 0);
    expect(findPipelineRecord(box.subject.id)?.delivery?.operation).toMatchObject(outcome === "unknown"
      ? { state: "running", executor: { finished: true, result } } : { state: "settled", result });
    expect(await box.originHead()).toBe(outcome !== "refused" ? head : "");
    if (outcome === "unknown") {
      expect(await reconcilePipelinePublication(box.subject.id, 1, realExec, "conversation_recovery")).toBeNull();
      expect(findPipelineRecord(box.subject.id)?.delivery?.operation).toMatchObject({ state: "settled", result: { ok: true, remote: "published", sha: head } });
    }
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "accepted.txt"), "utf8")).toBe("retained outcome\n");
    let nextEffects = 0;
    expect(await publishPipelineBranch(findPipelineRecord(box.subject.id)!, async () => {
      nextEffects++; throw new Error("new publication must remain fenced");
    }, { acceptedSha: head })).toMatchObject({ ok: false, error: expect.stringContaining("rejected") });
    expect(nextEffects).toBe(0);
  } finally {
    globalThis.setInterval = interval;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("a same-owner adapter retry waits on its running reservation without executing Git (#1939)", async () => {
  const subject = pipeline();
  const head = "7".repeat(40);
  let acknowledgePush!: () => void;
  const pushStarted = new Promise<void>(resolve => { acknowledgePush = resolve; });
  let releasePush!: () => void;
  const pushReleased = new Promise<void>(resolve => { releasePush = resolve; });
  let pushes = 0;
  const publication = publishPipelineBranch(subject, async (_command, args) => {
    if (args[0] === "push") {
      pushes++;
      acknowledgePush();
      await pushReleased;
      throw new Error("lost publication reply");
    }
    return { code: 0, stdout: args[0] === "rev-parse" ? head : args[0] === "branch" ? subject.branch : "", stderr: "" };
  }, { acceptedSha: head });
  let descriptor: number | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let execCalls = 0;
  const noGit: ExecPort = () => { execCalls++; throw new Error("duplicate Git call"); };
  try {
    await Promise.race([pushStarted, new Promise<never>((_resolve, reject) => {
      readyTimer = setTimeout(() => reject(new Error("publisher did not reach its push barrier")), 5_000);
    })]);
    clearTimeout(readyTimer);
    const running = findPipelineRecord(subject.id)!;
    const operationId = running.delivery!.operation!.id;
    descriptor = fs.openSync(running.delivery!.operation!.executor!.lock, "a");
    expect(spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "pipe", "pipe", descriptor] }).status).toBe(1);
    expect(await publishPipelineBranch(running, noGit, { acceptedSha: head }))
      .toMatchObject({ ok: true, remote: "unreachable", detail: expect.stringContaining("in progress since") });
    expect(findPipelineRecord(subject.id)!.delivery!.operation!.id).toBe(operationId);
    const staleEpoch = { ...running, delivery: { ...running.delivery!, epoch: 0 } };
    expect(await publishPipelineBranch(staleEpoch, noGit, { acceptedSha: head }))
      .toMatchObject({ ok: false, error: "publication owner or epoch changed" });
    expect(execCalls).toBe(0);
    releasePush();
    expect(await publication).toMatchObject({ ok: true, remote: "unreachable", uncertain: true });
    expect(spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "pipe", "pipe", descriptor] }).status).toBe(0);
    expect(await publishPipelineBranch(running, noGit, { acceptedSha: head }))
      .toMatchObject({ ok: false, error: expect.stringContaining(`publication ${operationId} has no progress`) });
    expect(findPipelineRecord(subject.id)!.delivery!.operation).toMatchObject({ id: operationId, state: "running" });
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      const stale = new Date(now - 120_000);
      fs.utimesSync(running.delivery!.operation!.executor!.lock, stale, stale);
      expect(await publishPipelineBranch(running, noGit, { acceptedSha: head }))
        .toMatchObject({ ok: false, error: expect.stringContaining(`publication ${operationId} has no progress for 120s`) });
    } finally { clock.mockRestore(); }
    expect(pushes).toBe(1);
    expect(execCalls).toBe(0);
  } finally {
    clearTimeout(readyTimer);
    releasePush();
    await publication;
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
});

test("a lost push reply is reconciled before explicit takeover and stale owner publication is refused", async () => {
  const box = (await publishSandbox());
  try {
    const comparison = { ...box.subject, id: "comparison", branch: "pipeline/task-comparison", worktreeDir: path.join(box.root, "repo-pipeline-comparison") };
    await createPipelineWithDelivery(comparison, box.subject.delivery!.target);
    const head = (await box.commit("reply.txt", "accepted\n"));
    let pushed = false;
    const lostReply: ExecPort = async (command, args, cwd, env, options) => {
      if (pushed && command === "git" && args[0] === "ls-remote") return { code: 124, stdout: "", stderr: "reply lost" };
      const result = (await realExec(command, args, cwd, env, options));
      if (command === "git" && args[0] === "push") pushed = true;
      return result;
    };
    expect(await publishPipelineBranch(box.subject, lostReply, { acceptedSha: head })).toMatchObject({ remote: "unreachable", uncertain: true });
    expect((await takeoverPipelineDelivery(comparison.id, box.subject.id, 1, "select comparison", "conversation_builder")).error).toContain("uncertain");
    expect(await reconcilePipelinePublication(box.subject.id, 1, realExec, "conversation_builder")).toBeNull();
    expect((await takeoverPipelineDelivery(comparison.id, box.subject.id, 1, "select comparison", "conversation_builder")).pipeline?.delivery?.epoch).toBe(2);
    const denied = await publishPipelineBranch(box.subject, realExec, { acceptedSha: head, publishedSha: head });
    expect(denied).toMatchObject({ ok: false });
    expect(!denied.ok && denied.error).toContain(comparison.id);
    expect((await box.originHead())).toBe(head);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test.each([false, true])("a Git child retains the publication fence after its Viewer executor dies (inherited advice: %s)", async (inheritedAdvice) => {
  const box = (await publishSandbox());
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const release = path.join(box.root, "release-push");
  const ready = path.join(box.root, "push-ready");
  try {
    const head = (await box.commit("orphan.txt", "accepted\n"));
    await git(box.repo, "config", "advice.graftFileDeprecated", "true");
    const hooks = path.join(box.root, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), '#!/bin/sh\nif [ "$DELIVERY_EXPECT_CONFIG" = 1 ] && [ "$(git config --get publication.fixture)" != preserved ]; then exit 91; fi\nprintf ready > "$DELIVERY_READY"\nwhile [ ! -f "$DELIVERY_RELEASE" ]; do sleep 0.02; done\n', { mode: 0o700 });
    (await git(box.repo, "config", "core.hooksPath", hooks));
    const script = `import { publishPipelineBranch } from ${JSON.stringify(path.join(import.meta.dir, "git.ts"))};
      import { findPipelineRecord } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
      import { realExec } from ${JSON.stringify(path.join(import.meta.dir, "../workflows/provision.ts"))};
      await publishPipelineBranch(findPipelineRecord(process.env.DELIVERY_ID), realExec, { acceptedSha: process.env.DELIVERY_HEAD });`;
    child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, DELIVERY_ID: box.subject.id,
      DELIVERY_HEAD: head, DELIVERY_READY: ready, DELIVERY_RELEASE: release, DELIVERY_EXPECT_CONFIG: inheritedAdvice ? "1" : "",
      ...(inheritedAdvice ? { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "advice.graftFileDeprecated", GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_KEY_1: "publication.fixture", GIT_CONFIG_VALUE_1: "preserved" } : {}) }, stdout: "pipe", stderr: "pipe" });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
    expect(fs.existsSync(ready)).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    expect(await reconcilePipelinePublication(box.subject.id, 1, realExec, "conversation_recovery")).toContain("child is still in flight");
    fs.writeFileSync(release, "continue");
    let reconciled: string | null = "waiting";
    while (reconciled !== null && Date.now() < deadline) {
      await Bun.sleep(10);
      reconciled = await reconcilePipelinePublication(box.subject.id, 1, realExec, "conversation_recovery");
    }
    expect(reconciled).toBeNull();
    expect((await box.originHead())).toBe(head);
    expect(findPipelineRecord(box.subject.id)?.delivery?.operation?.state).toBe("settled");
  } finally {
    fs.writeFileSync(release, "continue");
    if (child && child.exitCode === null) { child.kill(); await child.exited; }
    if (child) await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()]);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}, 15_000);

test("post-push settlement contention stays recoverable in the same live Viewer", async () => {
  const box = (await publishSandbox());
  const previousWait = process.env.LLV_PIPELINE_LOCK_WAIT_MS;
  process.env.LLV_PIPELINE_LOCK_WAIT_MS = "20";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held: Promise<void> | undefined;
  try {
    const head = (await box.commit("contention.txt", "accepted\n"));
    const racing: ExecPort = async (command, args, cwd, env, options) => {
      const result = (await realExec(command, args, cwd, env, options));
      if (command === "git" && args[0] === "push") held = withPipelineMutation(async () => { await gate; });
      return result;
    };
    const result = await publishPipelineBranch(box.subject, racing, { acceptedSha: head });
    expect(result).toMatchObject({ ok: true, remote: "unreachable", uncertain: true });
    expect((await box.originHead())).toBe(head);
    expect(findPipelineRecord(box.subject.id)?.delivery?.operation).toMatchObject({ state: "running", executor: { pid: process.pid } });
    release();
    await held;
    expect(await reconcilePipelinePublication(box.subject.id, 1, realExec, "conversation_recovery")).toBeNull();
    expect(findPipelineRecord(box.subject.id)?.delivery?.operation?.state).toBe("settled");
  } finally {
    release();
    await held;
    if (previousWait === undefined) delete process.env.LLV_PIPELINE_LOCK_WAIT_MS;
    else process.env.LLV_PIPELINE_LOCK_WAIT_MS = previousWait;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("the publication's dependency install and its push run without the Viewer's own settings", async () => {
  const box = (await publishSandbox());
  // What the live Viewer carries: its language parked five lanes on 2026-10-04.
  const settings = { LLV_LANG: "uk", LLV_SKIP_HOOKS: "1", LLV_STATE_OWNER: "viewer", NODE_ENV: "production" };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  try {
    fs.writeFileSync(path.join(box.subject.worktreeDir, "package.json"), "{}\n");
    fs.writeFileSync(path.join(box.subject.worktreeDir, "bun.lock"), "{}\n");
    const head = (await box.commit("stage.txt", "stage work\n"));
    box.subject.taskIds = ["priority-task-a", "priority-task-b"];
    Object.assign(process.env, settings);
    const seen = new Map<string, Record<string, string | undefined>>();
    const exec: ExecPort = (command, args, cwd, env, options) => {
      const step = command === "bun" && args[0] === "install" ? "install" : command === "git" && args[0] === "push" ? "push" : null;
      if (step === "install") expect(args).toContain("--backend=copyfile");
      // The child's environment is the process's with these keys laid over it.
      if (step) seen.set(step, { ...process.env, ...env });
      return step === "install" ? { code: 0, stdout: "", stderr: "" } : realExec(command, args, cwd, env, options);
    };
    expect(await publishPipelineBranch(box.subject, exec, { acceptedSha: head })).toMatchObject({ ok: true, sha: head, remote: "published" });
    expect([...seen.keys()].sort()).toEqual(["install", "push"]);
    for (const env of seen.values()) {
      for (const key of Object.keys(settings)) expect(env[key]).toBeUndefined();
      expect(cpuPriorityFromEnv(env)).toEqual({ database: path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), taskIds: ["priority-task-a", "priority-task-b"] });
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test.each([undefined, "", "--max-old-space-size=2048 --no-warnings", "--max-old-space-size=16384"])("publication hands its hook a heap and memory cap, preserving caller options: %s", async (options) => {
  const box = await publishSandbox();
  const previous = { NODE_OPTIONS: process.env.NODE_OPTIONS, LLV_GATE_MEM: process.env.LLV_GATE_MEM };
  try {
    const head = await box.commit("stage.txt", "stage work\n");
    const hooks = path.join(box.root, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-push"), '#!/bin/sh\nprintf "%s\\n" "$NODE_OPTIONS" "$LLV_GATE_MEM" > hook-memory.txt\n', { mode: 0o700 });
    await git(box.subject.worktreeDir, "config", "core.hooksPath", hooks);
    if (options === undefined) { delete process.env.NODE_OPTIONS; delete process.env.LLV_GATE_MEM; }
    else { process.env.NODE_OPTIONS = options; process.env.LLV_GATE_MEM = "24G"; }
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: head })).toMatchObject({ ok: true, sha: head, remote: "published" });
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "hook-memory.txt"), "utf8"))
      .toBe(`${options ?? "--max-old-space-size=11264"}\n${options === undefined ? "14G" : "24G"}\n`);
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publishPipelineBranch reports a repo with no origin as unavailable rather than a failure", async () => {
  const box = (await publishSandbox(false));
  try {
    const passed = (await box.commit("stage.txt", "stage work\n"));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: passed })).toEqual({ ok: true, sha: passed, remote: "unavailable" });
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("adding an origin cannot redirect a delivery claim made without a remote", async () => {
  const box = (await publishSandbox(false));
  try {
    const head = (await box.commit("local.txt", "local work\n"));
    (await git(box.root, "init", "--bare", "--initial-branch=main", box.origin));
    (await git(box.repo, "remote", "add", "origin", box.origin));
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: head })).toEqual({ ok: true, sha: head, remote: "unavailable" });
    expect((await box.originHead())).toBe("");
    expect(findPipelineRecord(box.subject.id)?.delivery?.target.remote).toBe("");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test("publishPipelineBranch refuses a dirty worktree and preserves the uncommitted work", async () => {
  const box = (await publishSandbox());
  try {
    const passed = (await box.commit("stage.txt", "stage work\n"));
    fs.writeFileSync(path.join(box.subject.worktreeDir, "in-progress.txt"), "unfinished\n");

    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: passed })).toEqual({
      ok: false,
      error: "the pipeline worktree has uncommitted changes; choose whether to commit or discard them before retrying review",
    });
    expect((await git(box.subject.worktreeDir, "status", "--porcelain"))).toBe("?? in-progress.txt");
    expect(fs.readFileSync(path.join(box.subject.worktreeDir, "in-progress.txt"), "utf8")).toBe("unfinished\n");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("a head already recorded as published costs no remote probe at all", async () => {
  const head = "a".repeat(40);
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "branch") return { code: 0, stdout: `${pipeline().branch}\n`, stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  const subject = pipeline();
  subject.publishedCommit = head;
  savePipelines([subject]);
  expect(await publishPipelineBranch(subject, exec, { acceptedSha: head, publishedSha: head })).toEqual({ ok: true, sha: head, remote: "published" });
  expect(calls.some((call) => call.includes("ls-remote"))).toBe(false);
  expect(calls.some((call) => call.includes("push"))).toBe(false);
  expect(calls.some((call) => call.includes("remote get-url"))).toBe(false);
});

test("an unreachable remote gets one time-bounded read per publication call (#999)", async () => {
  const head = "a".repeat(40);
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "git" && args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    if (command === "git" && args[0] === "branch") return { code: 0, stdout: `${pipeline().branch}\n`, stderr: "" };
    if (command === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
    if (command === "git" && args[0] === "remote") return { code: 0, stdout: "git@example.invalid:owner/repo.git\n", stderr: "" };
    if (command === "git" && args[0] === "ls-remote") return { code: 124, stdout: "", stderr: "" };
    return { code: 128, stdout: "", stderr: "remote read must be bounded" };
  };

  expect(await publishPipelineBranch(pipeline(), exec, { acceptedSha: head })).toEqual({
    ok: true,
    sha: head,
    remote: "unreachable",
    detail: "checking the remote pipeline branch: git remote read timed out after 5s",
  });
  expect(calls.filter((call) => call.includes("ls-remote"))).toEqual([
    `git ls-remote --heads origin refs/heads/${pipeline().branch} refs/heads/main`,
  ]);
  expect(calls.some((call) => call.startsWith("sleep "))).toBe(false);
});

test("the approval's remote head read is time-bounded and tells transport failures from the rest (#1692)", async () => {
  const head = "a".repeat(40);
  const answer = async (result: { code: number | null; stdout?: string; stderr?: string }) => {
    const calls: string[] = [];
    const exec: ExecPort = (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "git" && args[0] === "ls-remote") return { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      return { code: 128, stdout: "", stderr: "remote read must be bounded" };
    };
    return { result: (await currentPipelineRemoteBranchHead(pipeline(), exec)), calls };
  };
  const unreachable = "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.";

  const answered = (await answer({ code: 0, stdout: `${head}\trefs/heads/${pipeline().branch}\n` }));
  expect(answered.result).toEqual({ ok: true, sha: head });
  expect(answered.calls).toEqual([`git ls-remote --heads origin refs/heads/${pipeline().branch}`]);

  expect((await answer({ code: 124 })).result).toEqual({
    ok: false,
    transient: true,
    error: "checking the remote pipeline branch: git remote read timed out after 5s",
  });
  for (const stderr of [
    `ssh: connect to host example.invalid port 22: Connection timed out\r\n${unreachable}`,
    `ssh: Could not resolve hostname example.invalid: Temporary failure in name resolution\r\n${unreachable}`,
    "fatal: unable to access 'https://example.invalid/owner/repo.git/': Failed to connect to example.invalid port 443: Connection refused",
  ]) {
    expect((await answer({ code: 128, stderr })).result).toMatchObject({ ok: false, transient: true });
  }
  for (const stderr of [
    `git@example.invalid: Permission denied (publickey).\r\n${unreachable}`,
    `Connection closed by 192.0.2.1 port 22\r\nHost key verification failed.\r\n${unreachable}`,
    "remote: Repository not found.\nfatal: repository 'https://example.invalid/owner/repo.git/' not found",
    "fatal: 'origin' does not appear to be a git repository",
  ]) {
    expect((await answer({ code: 128, stderr })).result).toMatchObject({ ok: false, transient: false });
  }
  expect((await answer({ code: 0, stdout: "" })).result).toEqual({ ok: false, transient: false, error: "the remote pipeline branch has no exact commit SHA" });
});

test.each(["deadline", "deadline-delayed-marker", "ready-child-expiry", "cancellation", "denied", "transport"] as const)("portable real remote transport preserves outcome and owned cleanup: %s", async mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-remote-"));
  const abort = new AbortController();
  const sentinel = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  let pending: ReturnType<typeof currentPipelineRemoteBranchHead> | undefined;
  let advanceDeadline = false;
  let restoreDeadlineControl: (() => void) | undefined;
  try {
    await git(root, "init", "--initial-branch=main");
    const bin = path.join(root, "bin"); fs.mkdirSync(bin);
    const nativeGit = process.platform === "win32" ? Bun.which("git")! : Bun.which("git", { PATH: "/usr/bin:/bin" })!;
    fs.symlinkSync(nativeGit, path.join(bin, "git"));
    const marker = path.join(root, "transport-pids"), helper = path.join(root, "transport");
    fs.writeFileSync(helper, `#!/bin/sh\n${mode === "deadline-delayed-marker" ? '"' + Bun.which("sleep")! + '" 6\n' : ""}echo "$PPID $$" > "$TRANSPORT_PIDS"\n` +
      (mode === "denied" ? "echo 'Permission denied (publickey).' >&2\nexit 255\n"
        : mode === "transport" ? "echo 'Connection refused' >&2\nexit 255\n"
        : `exec "${Bun.which("sleep")!}" 30\n`), { mode: 0o700 });
    await git(root, "remote", "add", "origin", "ssh://example.invalid/project.git");
    const subject = { ...pipeline(), worktreeDir: root };
    let actual: Awaited<ReturnType<typeof realExec>> | undefined;
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      expect(options?.timeoutMs).toBe(5_000);
      if (mode === "ready-child-expiry") {
        // Keep the executor's real timer running while its remote children start;
        // cross the deadline only after both owned PIDs are recorded below.
        const nativeNow = Date.now;
        const startedAt = nativeNow();
        const clock = spyOn(Date, "now").mockImplementation(() => startedAt + (advanceDeadline ? 10_000 : 0));
        restoreDeadlineControl = () => clock.mockRestore();
      }
      actual = await realExec(command, args, cwd, { ...env, PATH: bin, GIT_SSH_COMMAND: helper, GIT_SSH_VARIANT: "ssh", TRANSPORT_PIDS: marker }, { ...options, signal: abort.signal });
      return actual;
    };
    expect(Bun.which("timeout", { PATH: bin })).toBeNull();
    expect(Bun.which("gtimeout", { PATH: bin })).toBeNull();
    pending = currentPipelineRemoteBranchHead(subject, exec);
    if (mode === "cancellation" || mode === "ready-child-expiry") {
      for (let n = 0; n < (mode === "ready-child-expiry" ? 1_500 : 500) && !fs.existsSync(marker); n++) await Bun.sleep(10);
      expect(fs.existsSync(marker)).toBe(true);
      if (mode === "cancellation") abort.abort();
      if (mode === "ready-child-expiry") {
        const pids = fs.readFileSync(marker, "utf8").trim().split(/\s+/).map(Number);
        expect(pids).toHaveLength(2);
        advanceDeadline = true;
      }
    }
    const result = await pending;
    if (mode === "deadline" || mode === "deadline-delayed-marker" || mode === "ready-child-expiry" || mode === "cancellation") {
      expect(actual).toMatchObject({ code: null, signal: "SIGKILL", stderr: mode === "cancellation" ? "command cancelled" : "command timed out after 5000ms" });
      expect(result).toEqual({ ok: false, transient: true, error: "checking the remote pipeline branch: git remote read timed out after 5s" });
    } else {
      expect(actual?.code).toBe(128);
      expect(actual?.signal).toBeNull();
      expect(result).toMatchObject({ ok: false, transient: mode === "transport", error: expect.stringContaining(mode === "denied" ? "Permission denied" : "Connection refused") });
    }
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (mode === "ready-child-expiry" || mode === "cancellation" || mode === "denied" || mode === "transport") {
      expect(fs.existsSync(marker)).toBe(true);
      const pids = fs.readFileSync(marker, "utf8").trim().split(/\s+/).map(Number);
      expect(pids).toHaveLength(2);
      for (let n = 0; n < 200 && pids.some(alive); n++) await Bun.sleep(10);
      expect(pids.map(alive)).toEqual([false, false]);
    } else if (fs.existsSync(marker)) {
      const recorded = fs.readFileSync(marker, "utf8").trim();
      if (recorded) {
        const pids = recorded.split(/\s+/).map(Number);
        expect(pids).toHaveLength(2);
        for (let n = 0; n < 200 && pids.some(alive); n++) await Bun.sleep(10);
        expect(pids.map(alive)).toEqual([false, false]);
      }
    }
    expect(sentinel.exitCode).toBeNull();
    expect(alive(sentinel.pid)).toBe(true);
  } finally {
    abort.abort(); await pending;
    restoreDeadlineControl?.();
    sentinel.kill(); await sentinel.exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("publication pushes only the immutable accepted revision when the branch advances mid-publish", async () => {
  const box = (await publishSandbox());
  try {
    const accepted = (await box.commit("accepted.txt", "accepted\n"));
    let racy: string | null = null;

    /* The branch advances in the window between the publisher capturing the
       accepted revision and the push running — here on the remote probe, which
       sits exactly in that window. Pushing `refs/heads/<branch>` would carry
       this unaccepted commit to origin and leave review fenced on a target that
       never passed; pushing the accepted object cannot. */
    const racing: ExecPort = async (command, args, cwd, env, options) => {
      if (command === "git" && args[0] === "ls-remote" && racy === null) {
        racy = (await box.commit("racy.txt", "never accepted\n"));
      }
      return (await realExec(command, args, cwd, env, options));
    };

    const published = await publishPipelineBranch(box.subject, racing, { acceptedSha: accepted });

    expect(racy).not.toBeNull();
    expect(racy).not.toBe(accepted);
    /* The local branch really did move on mid-publish ... */
    expect((await git(box.subject.worktreeDir, "rev-parse", "HEAD"))).toBe(racy!);
    /* ... and origin carries exactly the accepted revision, never the racy one. */
    expect(published).toMatchObject({ ok: true, sha: accepted, remote: "published" });
    expect((await box.originHead())).toBe(accepted);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("a worktree that has moved past the accepted revision publishes nothing", async () => {
  const box = (await publishSandbox());
  try {
    const accepted = (await box.commit("accepted.txt", "accepted\n"));
    const advanced = (await box.commit("later.txt", "later\n"));

    const result = await publishPipelineBranch(box.subject, realExec, { acceptedSha: accepted });

    expect(result).toEqual({
      ok: false,
      error: `the pipeline worktree is at ${shortId(advanced)}, not the accepted revision ${shortId(accepted)}; nothing was published`,
    });
    expect((await box.originHead())).toBe("");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publication refuses an accepted revision that is not an exact commit SHA", async () => {
  const calls: string[] = [];
  const exec: ExecPort = (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    return { code: 0, stdout: "", stderr: "" };
  };

  expect(await publishPipelineBranch(pipeline(), exec, { acceptedSha: "HEAD" })).toEqual({
    ok: false,
    error: "the accepted pipeline revision is not an exact commit SHA: HEAD",
  });
  expect(calls).toEqual([]);
});

test("interrupted checkout recovery refuses a locked same-branch worktree owned by another clone", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-foreign-initializing-"));
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  const worktree = path.join(root, "lane-worktree");
  try {
    fs.mkdirSync(repoA);
    (await git(repoA, "init", "--initial-branch=main"));
    (await git(repoA, "config", "user.name", "Fixture"));
    (await git(repoA, "config", "user.email", "noreply@example.com"));
    (await git(repoA, "config", "commit.gpgSign", "false"));
    fs.writeFileSync(path.join(repoA, "tracked.txt"), "foreign lane work\n");
    (await git(repoA, "add", "tracked.txt"));
    (await git(repoA, "commit", "-m", "shared base"));
    const base = (await git(repoA, "rev-parse", "HEAD"));
    const subject = pipeline();
    const branch = subject.branch;
    (await git(repoA, "branch", branch, base));
    (await git(root, "clone", repoA, repoB));
    (await git(repoB, "branch", branch, base));
    (await git(repoB, "worktree", "add", worktree, branch));
    (await git(repoB, "worktree", "lock", "--reason=initializing", worktree));
    const foreignGitDir = (await git(worktree, "rev-parse", "--path-format=absolute", "--git-dir"));
    fs.writeFileSync(path.join(foreignGitDir, "index.lock"), "foreign lock\n");

    subject.repoDir = repoA;
    subject.worktreeDir = worktree;
    subject.baseBranch = "main";
    subject.baseRef = base;
    const result = await provisionPipelineWorktreeAsync(subject, realProvisionExec);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("not registered to this lane");
    expect(fs.readFileSync(path.join(worktree, "tracked.txt"), "utf8")).toBe("foreign lane work\n");
    expect(fs.readFileSync(path.join(foreignGitDir, "index.lock"), "utf8")).toBe("foreign lock\n");
    expect((await git(repoB, "worktree", "list", "--porcelain"))).toContain("locked initializing");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("publication prepares dependencies and pushes, hooks included, from CPU work scopes", async () => {
  const { setCpuPortsForTests } = await import("@/lib/runtime/cpuPlacement");
  const box = await publishSandbox();
  const previous = process.env.LLV_AGENT_CPU;
  process.env.LLV_AGENT_CPU = "auto";
  try {
    setCpuPortsForTests({ probe: () => ({ kind: "available", systemdVersion: 255 }), workSlice: "test-agents-work.slice", runner: () => "" });
    fs.writeFileSync(path.join(box.subject.worktreeDir, "package.json"), "{}\n");
    fs.writeFileSync(path.join(box.subject.worktreeDir, "bun.lock"), "{}\n");
    const head = await box.commit("accepted.txt", "accepted\n");
    const launches: string[][] = [];
    const scoped: ExecPort = async (command, args, cwd, env, options) => {
      launches.push([command, ...args]);
      if (command !== "systemd-run") return await realExec(command, args, cwd, env, options);
      const inner = args.slice(args.indexOf("--") + 1);
      // The fixture has no dependencies to install.
      if (inner[0] === "bun") return { code: 0, stdout: "", stderr: "" };
      return await realExec(inner[0]!, inner.slice(1), cwd, env, options);
    };
    expect(await publishPipelineBranch(box.subject, scoped, { acceptedSha: head })).toMatchObject({ ok: true, sha: head, remote: "published" });
    const work = launches.filter(([command]) => command === "systemd-run").map((launch) => launch.slice(launch.indexOf("--") + 1, launch.indexOf("--") + 3));
    expect(work).toEqual([["bun", "install"], ["git", "push"]]);
    for (const launch of launches.filter(([command]) => command === "systemd-run")) expect(launch).toContain("--slice=test-agents-work.slice");
    expect(launches.filter(([command, verb]) => command === "git" && verb === "push")).toEqual([]);

    // Where the mechanism should exist and is missing, nothing is pushed and the cause is recorded.
    setCpuPortsForTests({ probe: () => ({ kind: "missing", reason: "the systemd user manager does not delegate the cpu controller" }), runner: () => "" });
    const next = await box.commit("next.txt", "next\n");
    const refused = await publishPipelineBranch(box.subject, scoped, { acceptedSha: next });
    expect(refused.ok).toBe(false);
    expect(await box.originHead()).toBe(head);
    expect(JSON.stringify(refused)).toContain("CPU containment for agent work is unavailable");
  } finally {
    setCpuPortsForTests(null);
    if (previous === undefined) delete process.env.LLV_AGENT_CPU; else process.env.LLV_AGENT_CPU = previous;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test("publication dependency preparation waits for CPU pressure, starts once in its work scope, and a close cancels the wait", async () => {
  const { setCpuPortsForTests } = await import("@/lib/runtime/cpuPlacement");
  const { CpuPressureGate, DEFAULT_CPU_PRESSURE_POLICY, setMachineCpuPressureForTests } = await import("@/lib/runtime/cpuPressure");
  const { patchPipeline, defaultPipelinePorts } = await import("./engine");
  const { registerPipelineTick } = await import("./controllerSignal");
  const restoreTick = registerPipelineTick(async () => {});
  const box = await publishSandbox();
  const previous = process.env.LLV_AGENT_CPU;
  process.env.LLV_AGENT_CPU = "auto";
  let pressure: number | null = 80; let clock = 0; let samples = 0;
  // Each sample is one simulated second.
  const gate = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => { samples += 1; clock += 1_000; if (pressure === null) throw new Error("no PSI"); return pressure; }, now: () => clock });
  const installs: string[][] = []; const pushes: string[][] = [];
  const scoped: ExecPort = async (command, args, cwd, env, options) => {
    if (command !== "systemd-run") return await realExec(command, args, cwd, env, options);
    const inner = args.slice(args.indexOf("--") + 1);
    if (inner[0] === "bun") { installs.push(args); return { code: 0, stdout: "", stderr: "" }; }
    pushes.push(args);
    return await realExec(inner[0]!, inner.slice(1), cwd, env, options);
  };
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 400 && !predicate(); i++) await Bun.sleep(5);
    expect(predicate()).toBe(true);
  };
  try {
    setCpuPortsForTests({ probe: () => ({ kind: "available", systemdVersion: 255 }), workSlice: "test-agents-work.slice", runner: () => "", cpus: 24 });
    setMachineCpuPressureForTests(gate, 2);
    fs.writeFileSync(path.join(box.subject.worktreeDir, "package.json"), "{}\n");
    fs.writeFileSync(path.join(box.subject.worktreeDir, "bun.lock"), "{}\n");

    // Sustained pressure: no install child, the lane shows why.
    const head = await box.commit("accepted.txt", "accepted\n");
    const held = publishPipelineBranch(box.subject, scoped, { acceptedSha: head });
    await until(() => samples >= 5 && findPipelineRecord(box.subject.id)?.stateDetail?.startsWith("publication install held for CPU pressure since ") === true);
    expect(installs).toEqual([]);
    expect(pushes).toEqual([]);
    // Ten seconds below the release threshold admit exactly one install.
    pressure = 5;
    expect(await held).toMatchObject({ ok: true, sha: head, remote: "published" });
    expect(installs).toHaveLength(1);
    expect(installs[0]).toEqual(expect.arrayContaining(["--slice=test-agents-work.slice", "CPUQuota=300%", "CPUQuotaPeriodSec=20ms", "CPUWeight=100"]));
    expect(pushes).toHaveLength(1);
    expect(findPipelineRecord(box.subject.id)!.stateDetail ?? null).toBeNull();

    // A failed sample starts the install, still in its work scope.
    pressure = null;
    const sampled = await box.commit("sampled.txt", "sampled\n");
    expect(await publishPipelineBranch(box.subject, scoped, { acceptedSha: sampled })).toEqual({
      ok: true, sha: sampled, remote: "published",
      phaseTimings: { preparationMs: 0, checksMs: 0, transportMs: expect.any(Number) },
    });
    expect(installs).toHaveLength(2);
    expect(installs[1]).toContain("--slice=test-agents-work.slice");

    // Closing the lane while the install waits ends the wait without a child or a push.
    pressure = 80;
    const closed = await box.commit("closed.txt", "closed\n");
    const waiting = publishPipelineBranch(box.subject, scoped, { acceptedSha: closed });
    await until(() => findPipelineRecord(box.subject.id)?.stateDetail?.startsWith("publication install held for CPU pressure") === true);
    const ports = { ...defaultPipelinePorts(), stopStageAgent: async () => ({ outcome: "not-running" as const }), paneAgentAlive: async () => false, stageHostResident: async () => false };
    expect((await patchPipeline(box.subject.id, { action: "close" }, ports)).error).toBeUndefined();
    expect(await waiting).toMatchObject({ ok: false, error: expect.stringContaining("superseded") });
    expect(installs).toHaveLength(2);
    expect(pushes).toHaveLength(2);
    expect(await box.originHead()).toBe(sampled);
  } finally {
    setMachineCpuPressureForTests(undefined);
    setCpuPortsForTests(null);
    if (previous === undefined) delete process.env.LLV_AGENT_CPU; else process.env.LLV_AGENT_CPU = previous;
    restoreTick(); fs.rmSync(box.root, { recursive: true, force: true });
  }
});


test("publication distinguishes an unproved remote-ahead tip from divergent history", async () => {
  const box = await publishSandbox();
  try {
    const shared = await box.commit("shared.txt", "shared\n");
    expect(await publishPipelineBranch(box.subject, realExec, { acceptedSha: shared })).toMatchObject({ ok: true, sha: shared });
    const other = path.join(box.root, "external");
    await git(box.root, "clone", "--branch", box.subject.branch, box.origin, other);
    await git(other, "config", "user.name", "Fixture");
    await git(other, "config", "user.email", ["noreply", "example.invalid"].join("@"));
    await git(other, "config", "commit.gpgSign", "false");
    await git(other, "commit", "--allow-empty", "-m", "external fix");
    const tip = await git(other, "rev-parse", "HEAD");
    await git(other, "push", "origin", box.subject.branch);
    const refused = await publishPipelineBranch(box.subject, realExec, { acceptedSha: shared });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("unproved remote tip was accepted");
    expect(refused.error).toContain("remote pipeline branch is ahead");
    expect(refused.error).toContain("attempt proof");
    expect(refused.error).not.toContain("diverged");
    expect(await box.originHead()).toBe(tip);
    expect(await git(box.subject.worktreeDir, "rev-parse", "HEAD")).toBe(shared);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});
