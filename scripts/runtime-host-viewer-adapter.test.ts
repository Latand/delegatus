import { signalFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

import { checkEnvironment } from "./gate-cache";
import { createGateSandbox, isolatedEnvironment } from "./local-gate";
import { MCP_TOOL_NAMES, MCP_UPDATE_BRIDGE_TOOL_NAMES } from "../src/lib/mcp/server";
import { UnixRuntimeHostClient } from "../src/lib/runtime/client";
import { artifactKey, viewerComposeSnapshotName } from "../src/runtime-host/deploymentArtifacts";
import { RuntimeHost } from "../src/runtime-host/host";
import { RuntimeJournal } from "../src/runtime-host/journal";
import { ViewerDeploymentCoordinator } from "../src/runtime-host/deployment";
import { writeCollidingCommits } from "../src/lib/testing/collidingCommits.fixture";
import { McpHealthProbeAdmissions } from "../src/runtime-host/mcpHealthProbeAdmission";
import {
  createMcpHealthProbeAdmissionChannel,
  serveMcpHealthProbeAdmissionChannel,
} from "../src/runtime-host/mcpHealthProbeAdmissionChannel";
import { probeMcpRuntime } from "../src/runtime-host/mcpRuntimeProbe";
import { mcpLauncherImports } from "../src/runtime-host/mcpRuntimeRelease";
import { RuntimeHostFence } from "../src/runtime-host/runtimeHostFence";
import { HostCommandViewerDeploymentAdapter } from "../src/runtime-host/deploymentAdapter";
import { adapterFailureReason } from "../src/runtime-host/deploymentFailureReport";
import { serveRuntimeHost } from "../src/runtime-host/socket";
import { captureProcessIdentity, processIdentityStatus } from "../src/lib/processIdentity";
import {
  completeHotStatePreparation,
  HOT_STATE_BACKEND,
  HOT_STATE_RELEASE_REVISION_ENV,
  hotStateSqliteWriterReady,
  markHotStateActivationReady,
  markViewerReleaseReady,
  publishHotStateAuthority,
  readHotStateAuthority,
} from "../src/lib/state/hotStateAuthority";
import { flowStateCollectionSeed } from "../src/lib/flows/store";
import { pipelineStateCollectionSeeds } from "../src/lib/pipelines/store";
import { workflowStateCollectionSeed } from "../src/lib/workflows/store";
import { initializeStateCollections, readStateImport } from "../src/lib/state/sqliteStateStore";
import { pipelineEvidenceSchemaReady } from "../src/lib/state/pipelineEvidenceIndex";
import { importLegacyTasks } from "../src/lib/tasks/store";
import { VIEWER_CONTROL_TOKEN_ENV } from "../src/lib/mcp/controlEndpoint";
import { candidateRehearsalBaseline, candidateRehearsalVerdict, mcpProbeEnvironment, measureCandidatePerformance, runBootstrapRelease, stopManagedViewer } from "./runtime-host-viewer-adapter";
import { CANDIDATE_PERFORMANCE_BOUNDS } from "../src/runtime-host/candidatePerformance";
import { RUNTIME_HOST_REHEARSAL_REPORT_PREFIX } from "../src/runtime-host/hostRehearsal";
import { CANDIDATE_ARTIFACT_CHECK, candidateArtifactExternalId } from "../src/runtime-host/candidateArtifactEvidence";
import { passingArtifact } from "../src/runtime-host/fixtures/candidateArtifactEvidence";

const root = path.resolve(import.meta.dir, "..");
const adapter = path.join(root, "scripts", "runtime-host-viewer-adapter.ts");
const mirrorSandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of mirrorSandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function canonicalAdapterFixture(trackedBranch = "main") {
  const sandbox = createGateSandbox();
  mirrorSandboxes.push(sandbox);
  const env = isolatedEnvironment(sandbox, checkEnvironment(process.env));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = path.join(env.HOME!, ".gitconfig");
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  const realGit = Bun.which("git", { PATH: env.PATH })!;
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync([realGit, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const source = path.join(sandbox, "source");
  fs.mkdirSync(source);
  git(source, "init", "--initial-branch=main");
  fs.writeFileSync(path.join(source, "release.txt"), "release fixture\n");
  git(source, "add", "release.txt");
  const commit = (message: string) => git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", message);
  commit("release");
  const revision = git(source, "rev-parse", "HEAD");
  const tree = git(source, "rev-parse", "HEAD^{tree}");
  const mirror = path.join(env.LLV_STATE_DIR!, "deployments", "canonical.git");
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  git(sandbox, "clone", "--mirror", source, mirror);
  const bin = path.join(sandbox, "bin");
  const log = path.join(sandbox, "git.log");
  const checkout = path.join(sandbox, "checkout");
  fs.mkdirSync(bin);
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> "$MIRROR_GIT_LOG"
exec ${quoted(realGit)} "$@"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
if [ "$1" = compose ]; then
  ${quoted(realGit)} -C "$3" rev-parse HEAD 'HEAD^{tree}' > "$MIRROR_CHECKOUT"
  exit 23
fi
exit 0
`, { mode: 0o700 });
  const invoke = async (action: "resolve-revision" | "build-candidate", requested: string, allowTransport = false, tracked = false) => {
    fs.writeFileSync(log, "");
    fs.rmSync(checkout, { force: true });
    const child = Bun.spawn([process.execPath, adapter, action], {
      cwd: root,
      env: {
        ...env, PATH: `${bin}:${env.PATH}`, GIT_ALLOW_PROTOCOL: allowTransport ? "file" : "",
        MIRROR_GIT_LOG: log, MIRROR_CHECKOUT: checkout,
        LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1", LLV_VIEWER_CANONICAL_REMOTE: source,
        LLV_SELF_UPDATE_BRANCH: trackedBranch,
        LLV_VIEWER_PORT: "1", LLV_MCP_RUNTIME_ROOT: path.join(sandbox, "mcp-runtime"),
      },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    child.stdin.write(`${JSON.stringify({ [tracked ? "trackedRevision" : "revision"]: requested, deploymentId: "mirror-fixture" })}\n`);
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr, calls: fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      checkedOut: fs.existsSync(checkout) ? fs.readFileSync(checkout, "utf8").trim().split("\n") : null };
  };
  return { sandbox, source, mirror, revision, tree, git, commit, invoke };
}

test("canonical mirror exact commit resolves with transport refused", async () => {
  const fixture = canonicalAdapterFixture();
  const resolved = await fixture.invoke("resolve-revision", fixture.revision);
  expect(resolved.code, resolved.stderr).toBe(0);
  expect(JSON.parse(resolved.stdout)).toEqual({ revision: fixture.revision });
  expect(resolved.calls.some(call => /\b(fetch|clone)\b/.test(call))).toBe(false);
});

test("canonical mirror exact commit reaches candidate checkout with transport refused", async () => {
  const fixture = canonicalAdapterFixture();
  const built = await fixture.invoke("build-candidate", fixture.revision);
  // The controlled Docker boundary refuses after the real worktree checkout.
  expect(built.code).toBe(1);
  expect(built.checkedOut).toEqual([fixture.revision, fixture.tree]);
  expect(built.calls.some(call => /\b(fetch|clone)\b/.test(call))).toBe(false);
});

test("canonical mirror missing commits and symbolic requests retain fetch refusal in both adapter actions", async () => {
  const fixture = canonicalAdapterFixture();
  for (const action of ["resolve-revision", "build-candidate"] as const) {
    for (const revision of ["d".repeat(40), "origin/main", "refs/heads/main"]) {
      const result = await fixture.invoke(action, revision);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("transport 'file' not allowed");
      expect(result.calls.some(call => call.includes(" fetch "))).toBe(true);
      expect(result.checkedOut).toBeNull();
    }
  }
});

test("canonical mirror candidate fetches an absent commit before exact checkout", async () => {
  const fixture = canonicalAdapterFixture();
  fixture.commit("next release");
  const next = fixture.git(fixture.source, "rev-parse", "HEAD");
  const result = await fixture.invoke("build-candidate", next, true);
  expect(result.code).toBe(1);
  expect(result.checkedOut).toEqual([next, fixture.tree]);
  expect(result.calls.some(call => call.includes(" fetch "))).toBe(true);
});

test("tracked admission covers a full SHA while canonical rollback can still resolve the side branch", async () => {
  const fixture = canonicalAdapterFixture();
  fixture.git(fixture.source, "checkout", "-b", "side");
  fixture.commit("side only");
  const side = fixture.git(fixture.source, "rev-parse", "HEAD");
  for (const length of [39, 40]) {
    const refused = await fixture.invoke("resolve-revision", side.slice(0, length), true, true);
    expect(refused.code, refused.stderr).toBe(0);
    expect(JSON.parse(refused.stdout)).toMatchObject({ revisionRefused: expect.stringContaining("not found on the tracked branch") });
  }
  const tracked = await fixture.invoke("resolve-revision", fixture.revision, true, true);
  expect(JSON.parse(tracked.stdout)).toEqual({ revision: fixture.revision });
  const rollback = await fixture.invoke("resolve-revision", side);
  expect(JSON.parse(rollback.stdout)).toEqual({ revision: side });
});

test("adapter resolves prefixes only on the configured literal branch", async () => {
  const branch = "release/canary+1";
  const fixture = canonicalAdapterFixture(branch);
  fixture.git(fixture.source, "branch", branch);
  fixture.commit("main only");
  const main = fixture.git(fixture.source, "rev-parse", "HEAD");
  const onBranch = await fixture.invoke("resolve-revision", fixture.revision.slice(0, 9), true, true);
  expect(onBranch.code, onBranch.stderr).toBe(0);
  expect(JSON.parse(onBranch.stdout)).toEqual({ revision: fixture.revision });
  const offBranch = await fixture.invoke("resolve-revision", main.slice(0, 9), true, true);
  expect(offBranch.code, offBranch.stderr).toBe(0);
  expect(JSON.parse(offBranch.stdout)).toEqual({ revisionRefused: "The requested revision was not found on the tracked branch" });
});

test("managed admission resolves the hidden parent and refuses its collision in a depth-one mirror", async () => {
  const { git, source, sandbox, mirror, invoke } = canonicalAdapterFixture();
  const { parent, tip } = await writeCollidingCommits(path.join(sandbox, "objects"), (...args) => git(source, ...args));
  const resetMirror = () => {
    fs.rmSync(mirror, { recursive: true });
    git(sandbox, "clone", "--mirror", "--depth=1", pathToFileURL(source).href, mirror);
    expect(git(mirror, "rev-list", "HEAD")).toBe(tip);
  };
  const commands = new HostCommandViewerDeploymentAdapter(async (action, input) => {
    if (action !== "resolve-revision" || typeof input.trackedRevision !== "string") throw new Error(`unexpected action ${action}`);
    const result = await invoke(action, input.trackedRevision, true, true);
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  });
  resetMirror();
  const journal = new RuntimeJournal(path.join(sandbox, "runtime.sqlite"));
  try {
    const coordinator = new ViewerDeploymentCoordinator(journal, commands, { pid: 10, startIdentity: "10:1" });
    await expect(coordinator.requestViewerDeployment({ trackedRevision: parent.slice(0, 7), idempotencyKey: "mirror-collision" }))
      .rejects.toMatchObject({ code: "deploy_revision_refused", message: expect.stringContaining("several commits") });
    expect(journal.listViewerDeployments().deployments).toEqual([]);
    resetMirror();
    expect(await commands.resolveRevision(parent.slice(0, 9), true)).toBe(parent);
  } finally { journal.close(); }
});

test("an incomplete canonical upstream causes an operational prefix lookup failure", async () => {
  const { git, source, sandbox, mirror, revision, invoke, commit } = canonicalAdapterFixture();
  commit("next release");
  const complete = path.join(sandbox, "complete");
  fs.renameSync(source, complete);
  git(sandbox, "clone", "--depth=1", pathToFileURL(complete).href, source);
  fs.rmSync(mirror, { recursive: true });
  git(sandbox, "clone", "--mirror", "--depth=1", pathToFileURL(source).href, mirror);
  const result = await invoke("resolve-revision", revision.slice(0, 9), true, true);
  expect(result.code).toBe(1);
  expect(result.calls.some(call => call.includes(" fetch ") && call.includes("--unshallow"))).toBe(true);
  expect(result.stderr.trim()).not.toBe("");
  expect(result.stdout.trim()).toBe("");
  expect(result.calls.some(call => call.includes(" rev-list "))).toBe(false);
});

test("canonical mirror adapter refreshes stale refs, fetches absent commits and preserves object guards", async () => {
  const fixture = canonicalAdapterFixture();
  fixture.commit("next release");
  const next = fixture.git(fixture.source, "rev-parse", "HEAD");
  for (const requested of [next, next.slice(0, 9), "origin/main", "refs/heads/main"]) {
    fixture.git(fixture.sandbox, "--git-dir", fixture.mirror, "update-ref", "refs/heads/main", fixture.revision);
    const result = await fixture.invoke("resolve-revision", requested, true);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ revision: next });
    expect(result.calls.some(call => call.includes(" fetch "))).toBe(true);
  }
  fixture.git(fixture.source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "tag", "-a", "release", "-m", "release", next);
  fixture.git(fixture.sandbox, "--git-dir", fixture.mirror, "fetch", "origin", "refs/tags/release:refs/tags/release");
  const tag = fixture.git(fixture.source, "rev-parse", "refs/tags/release");
  const unknown = await fixture.invoke("resolve-revision", "d".repeat(9), true);
  expect(unknown.code, unknown.stderr).toBe(0);
  expect(JSON.parse(unknown.stdout)).toEqual({ revisionRefused: "The requested revision was not found on the tracked branch" });
  const peeled = await fixture.invoke("resolve-revision", tag, true);
  expect(peeled.code, peeled.stderr).toBe(0);
  expect(JSON.parse(peeled.stdout)).toEqual({ revision: next });
  const blob = fixture.git(fixture.source, "rev-parse", "HEAD:release.txt");
  const absent = "d".repeat(40);
  fixture.git(fixture.source, "update-ref", `refs/heads/${absent}`, next);
  for (const action of ["resolve-revision", "build-candidate"] as const) {
    for (const requested of [fixture.tree, blob, absent, ...(action === "resolve-revision" ? ["HEAD", "--upload-pack=touch"] : [])]) {
      const result = await fixture.invoke(action, requested, true);
      if (action === "resolve-revision" && [fixture.tree, blob, absent].includes(requested)) {
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ revisionRefused: expect.stringContaining("not found in the canonical repository") });
      } else expect(result.code).toBe(1);
      expect(result.checkedOut).toBeNull();
      if (action === "resolve-revision" && (requested === "HEAD" || requested.startsWith("--"))) expect(result.calls).toEqual([]);
    }
  }
});

/** Checkpoint workers keep named asynchronous wait diagnostics on stderr.
    Every other line still fails a successful adapter protocol assertion. */
function expectAdapterSuccess(result: { code: number; stderr: string }): void {
  expect(result.code, result.stderr).toBe(0);
  for (const line of result.stderr.trim().split("\n").filter(Boolean)) {
    expect(line).toStartWith("[blocking-wait] ");
    expect(JSON.parse(line.slice("[blocking-wait] ".length))).toMatchObject({
      site: "state-write-lock", synchronous: false, stateWait: { callSite: "state.mirror.demotion" },
    });
  }
}

function stopRecordedSleep(pidFile: string): void {
  const file = `${pidFile}.identity`;
  if (fs.existsSync(file)) signalFixtureIdentity(JSON.parse(fs.readFileSync(file, "utf8")), "SIGKILL");
}

test("candidate MCP probes read through the candidate Viewer endpoint", () => {
  const environment = mcpProbeEnvironment(
    "http://candidate.invalid",
    "/state/candidate-target.json",
    {
      NODE_ENV: "test",
      LLV_VIEWER_CONTROL_URL: "http://stable.invalid",
      LLV_VIEWER_DEPLOY_TARGET: "/state/stable-target.json",
    },
  );

  expect(environment.LLV_VIEWER_CONTROL_URL).toBe("http://candidate.invalid");
  expect(environment.LLV_VIEWER_DEPLOY_TARGET).toBe("/state/candidate-target.json");
});

test("resolve-revision retries a real fetch after killing a hanging SSH descendant", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-adapter-mirror-timeout-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const source = path.join(sandbox, "source");
  const remote = path.join(sandbox, "canonical.git");
  const mirror = path.join(state, "deployments", "canonical.git");
  const helper = path.join(bin, "ssh-helper");
  const started = path.join(sandbox, "ssh-started");
  const childPidFile = path.join(sandbox, "ssh-child.pid");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(source);
  fs.mkdirSync(remote);
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || `git ${args[0]} failed`);
    return result.stdout.toString().trim();
  };
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  try {
    git(remote, "init", "--bare", "--initial-branch=main");
    git(source, "init", "--initial-branch=main");
    git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "release");
    const revision = git(source, "rev-parse", "HEAD");
    git(source, "remote", "add", "origin", remote);
    git(source, "push", "origin", "main");
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    git(sandbox, "clone", "--mirror", remote, mirror);
    fs.writeFileSync(helper, `#!/bin/sh
set -eu
if [ ! -f ${quoted(started)} ]; then
  : > ${quoted(started)}
  (sleep 120) &
  sleep_pid=$!
      echo "$sleep_pid" > ${quoted(childPidFile)}
      ${quoted(process.execPath)} -e ${quoted(`import fs from "node:fs"; import { captureProcessIdentity } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/processIdentity.ts"))}; fs.writeFileSync(process.argv[1], JSON.stringify(captureProcessIdentity(Number(process.argv[2]))));`)} ${quoted(`${childPidFile}.identity`)} "$sleep_pid"
  wait
fi
exec /usr/bin/git upload-pack ${quoted(remote)}
`, { mode: 0o700 });

    const child = Bun.spawn(["/usr/bin/setsid", "--wait", process.execPath, adapter, "resolve-revision"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_SSH_COMMAND: helper,
        LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
        LLV_STATE_DIR: state,
        LLV_VIEWER_CANONICAL_REMOTE: "ssh://fixture/canonical.git",
        LLV_VIEWER_PORT: "1",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(JSON.stringify({ revision: "origin/main" }) + "\n");
    child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 40_000); });
    const result = await Promise.race([child.exited, timeout]);
    if (result === "timeout") {
      child.kill("SIGKILL");
      await child.exited;
    } else if (timer) clearTimeout(timer);
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(result).not.toBe("timeout");
    expect(result).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ revision });
    expect(stderr).toBe("");
    expect(fs.existsSync(started)).toBe(true);
    const childPid = Number(fs.readFileSync(childPidFile, "utf8"));
    expect(Number.isInteger(childPid)).toBe(true);
    const stateLine = fs.existsSync(`/proc/${childPid}/stat`) ? fs.readFileSync(`/proc/${childPid}/stat`, "utf8") : "";
    expect(stateLine.split(" ")[2] === "Z" || !stateLine).toBe(true);
    expect(git("/", "--git-dir", mirror, "rev-parse", "refs/heads/main")).toBe(revision);
  } finally {
    stopRecordedSleep(childPidFile);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 45_000);

test("issue 2220: the runtime host logs a DNS retry phase while the real canonical mirror fetch backs off", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-adapter-dns-phase-"));
  const bin = path.join(sandbox, "bin");
  const source = path.join(sandbox, "source");
  const remote = path.join(sandbox, "canonical.git");
  const state = path.join(sandbox, "state");
  const mirror = path.join(state, "deployments", "canonical.git");
  const helper = path.join(bin, "ssh-helper");
  const attemptsFile = path.join(sandbox, "ssh-attempts");
  const wrapper = path.join(bin, "adapter");
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || `git ${args[0]} failed`);
    return result.stdout.toString().trim();
  };
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(source);
  fs.mkdirSync(remote);
  try {
    git(remote, "init", "--bare", "--initial-branch=main");
    git(source, "init", "--initial-branch=main");
    git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "release");
    const revision = git(source, "rev-parse", "HEAD");
    git(source, "remote", "add", "origin", remote);
    git(source, "push", "origin", "main");
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    git(sandbox, "clone", "--mirror", remote, mirror);
    fs.writeFileSync(helper, `#!/bin/sh
set -eu
count=0
[ ! -f ${quoted(attemptsFile)} ] || count=$(cat ${quoted(attemptsFile)})
count=$((count + 1))
printf '%s' "$count" > ${quoted(attemptsFile)}
if [ "$count" -le 2 ]; then
  printf '%s\\n' 'ssh: Could not resolve hostname github.com: Temporary failure in name resolution' >&2
  exit 255
fi
exec /usr/bin/git upload-pack ${quoted(remote)}
`, { mode: 0o700 });
    fs.writeFileSync(wrapper, `#!/bin/sh
set -eu
export LLV_STATE_DIR=${quoted(state)}
export LLV_VIEWER_CANONICAL_REMOTE=ssh://fixture/canonical.git
export GIT_SSH_COMMAND=${quoted(helper)}
exec ${quoted(process.execPath)} ${quoted(adapter)} "$@"
`, { mode: 0o700 });
    const lines: string[] = [];
    const hostAdapter = HostCommandViewerDeploymentAdapter.fromExecutable(wrapper, {
      stateFile: path.join(sandbox, "adapter-process.json"),
      phaseLogIntervalMs: 10,
      log: (...args) => { lines.push(args.map(String).join(" ")); },
    });

    await expect(hostAdapter.resolveRevision("origin/main")).resolves.toBe(revision);

    expect(Number(fs.readFileSync(attemptsFile, "utf8"))).toBeGreaterThanOrEqual(3);
    expect(lines.join("\n")).toContain("network unavailable - retrying - DNS lookup of github-com failed retrying");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 20_000);

/** #1511: the candidate authenticates every connection when a token is
    configured (#1496), so the probe carries the credential of the endpoint it
    was pinned to. A candidate with no token configured carries none. */
test("a candidate MCP probe carries the candidate's own credential, and none when there is none", () => {
  const credentialed = mcpProbeEnvironment(
    "http://candidate.invalid",
    "/state/candidate-target.json",
    { NODE_ENV: "test" },
    "candidate-key",
  );
  const bare = mcpProbeEnvironment(
    "http://candidate.invalid",
    "/state/candidate-target.json",
    { NODE_ENV: "test" },
  );

  expect(credentialed[VIEWER_CONTROL_TOKEN_ENV]).toBe("candidate-key");
  expect(bare).not.toHaveProperty(VIEWER_CONTROL_TOKEN_ENV);
});

test("a candidate MCP probe without a candidate endpoint refuses instead of reading the deployed Viewer", () => {
  expect(() => mcpProbeEnvironment("", "/state/candidate-target.json", {
    NODE_ENV: "test",
    LLV_VIEWER_CONTROL_URL: "http://stable.invalid",
  })).toThrow("candidate MCP probe requires the candidate's own control endpoint");
});
const release = {
  container: "viewer-current",
  endpoint: "http://127.0.0.1:19892",
  image: "viewer:test",
  revision: "a".repeat(40),
};

test("a serving rehearsal baseline read error stays inconclusive and distinguishable from confirmed absence", async () => {
  expect(await candidateRehearsalBaseline(null, async () => { throw new Error("unexpected read"); })).toEqual({ state: "none" });
  expect(await candidateRehearsalBaseline(release, async () => false)).toEqual({ state: "read", previous: null });
  expect(await candidateRehearsalBaseline(release, async () => true)).toEqual({ state: "read", previous: release });
  expect(await candidateRehearsalBaseline(release, async () => { throw new Error("mirror unavailable"); }))
    .toEqual({ state: "unavailable", detail: "mirror unavailable" });
});

async function currentRelease(options: { target: string; containerState?: "running" | "exited"; timeoutMs?: number }) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-current-release-adapter-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(state, "viewer-release.json"), options.target);
  const docker = path.join(bin, "docker");
  fs.writeFileSync(docker, `#!/bin/sh
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ] && [ "$2" = "--format" ]; then printf '%s\\n' "$FAKE_DOCKER_STATE"; exit 0; fi
exit 1
`, { mode: 0o755 });

  const child = Bun.spawn([process.execPath, adapter, "current-release"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_DOCKER_STATE: options.containerState ?? "running",
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_STATE_DIR: state,
      LLV_VIEWER_PORT: "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write("{}\n");
  child.stdin.end();
  const timeout = Symbol("timeout");
  const result = await Promise.race([
    child.exited,
    Bun.sleep(options.timeoutMs ?? 1_500).then(() => timeout),
  ]);
  if (result === timeout) {
    child.kill("SIGKILL");
    await child.exited;
  }
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  fs.rmSync(sandbox, { recursive: true, force: true });
  return { code: result === timeout ? 124 : result, stdout, stderr };
}

test("running rollback target remains available while its HTTP application is unhealthy", async () => {
  const result = await currentRelease({ target: JSON.stringify(release) });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(release);
});

test("stopped rollback target blocks promotion with container evidence", async () => {
  const result = await currentRelease({ target: JSON.stringify(release), containerState: "exited" });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("current release container is exited");
});

test("malformed rollback target blocks promotion with a durable-target error", async () => {
  const result = await currentRelease({ target: "{broken" });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("current release target is invalid");
});

test("documented bootstrap input obtains host-owned admission through the final MCP transport", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-bootstrap-admission-"));
  const state = path.join(sandbox, "state");
  const socketPath = path.join(state, "runtime-host.sock");
  const control = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/runtime/deployments") {
        return Response.json({ count: 0, deployments: [] });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  const revision = "7".repeat(40);
  const candidate = {
    ...release,
    revision,
    mcpRuntime: {
      source: "managed" as const,
      revision,
      releaseId: "bootstrap-candidate",
      artifactDigest: "a".repeat(64),
      stagedAt: "2026-07-28T00:00:00.000Z",
    },
  };
  const calls: string[] = [];
  fs.mkdirSync(state, { recursive: true });
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  Object.assign(environment, {
    HOME: sandbox,
    XDG_CONFIG_HOME: path.join(sandbox, "config"),
    TMPDIR: sandbox,
    LLV_STATE_DIR: state,
    LLV_RUNTIME_EVENTS: "1",
    LLV_RUNTIME_HOST_SOCKET: socketPath,
    LLV_VIEWER_CONTROL_URL: control.url.origin,
    LLV_AGENT_REGISTRY_SQLITE: "off",
    LLV_CODEX_HOME: path.join(sandbox, "codex"),
    LLV_CLAUDE_HOME: path.join(sandbox, "claude"),
  });
  fs.mkdirSync(environment.TMPDIR, { recursive: true });

  try {
    const result = await runBootstrapRelease({ revision: "origin/main" }, {
      runtimeSocket: socketPath,
      targetExists: () => false,
      resolveRevision: async (requested) => {
        calls.push(`resolve:${requested}`);
        return revision;
      },
      buildCandidate: async () => {
        calls.push("build");
        return candidate;
      },
      startCandidate: async () => {
        calls.push("start");
      },
      verifyCandidate: async (releaseIdentity, healthProbeCapability, healthProbeAdmissions) => {
        calls.push("verify");
        const mcpRuntime = await probeMcpRuntime({
          command: process.execPath,
          args: [path.join(root, "bin", "mcp-server.mjs")],
          cwd: root,
          env: environment,
          runtime: releaseIdentity.mcpRuntime!,
          healthProbeCapability,
          healthProbeAdmissions,
        });
        return {
          checkedAt: mcpRuntime.checkedAt,
          endpoint: releaseIdentity.endpoint,
          processReady: true,
          rootStatus: 200,
          authenticatedStatus: null,
          unauthorizedStatus: null,
          assets: [{ path: "/_next/static/app.js", status: 200 }],
          mcpRuntime,
          ok: mcpRuntime.ok,
          ...(mcpRuntime.detail ? { detail: mcpRuntime.detail } : {}),
        };
      },
      publishTarget: async () => {
        calls.push("publish");
      },
      targetMatches: () => false,
      retireCandidate: async () => {
        calls.push("retire");
      },
    });

    expect(calls).toEqual(["resolve:origin/main", "build", "start", "verify", "publish"]);
    expect(result.health.mcpRuntime).toMatchObject({
      processReady: true,
      calls: { deploymentStatus: true, boardSnapshot: true },
      ok: true,
    });
    expect(result.health.mcpRuntime?.tools).toEqual([...MCP_TOOL_NAMES, ...MCP_UPDATE_BRIDGE_TOOL_NAMES].sort());
    expect(fs.existsSync(socketPath)).toBe(false);
    const successor = new RuntimeHostFence(`${socketPath}.lock`);
    successor.acquire();
    successor.release();
  } finally {
    control.stop(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 20_000);

test("bootstrap rejects caller-selected probe authority and spends its own admission once", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-bootstrap-forgery-"));
  const socketPath = path.join(sandbox, "state", "runtime-host.sock");
  const callerCapability = new McpHealthProbeAdmissions().issue();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  try {
    const result = await runBootstrapRelease({
      revision: "origin/main",
      healthProbeCapability: callerCapability,
    }, {
      runtimeSocket: socketPath,
      targetExists: () => false,
      resolveRevision: async () => release.revision,
      buildCandidate: async () => release,
      startCandidate: async () => {},
      verifyCandidate: async (candidate, healthProbeCapability) => {
        const client = new UnixRuntimeHostClient(socketPath);
        expect(healthProbeCapability).not.toBe(callerCapability);
        await expect(client.requestViewerDeployment({
          idempotencyKey: "bootstrap-forgery",
        })).rejects.toThrow("runtime request method is unsupported");
        expect((await client.snapshot()).deployments).toEqual([]);
        expect(await client.admitMcpHealthProbe(callerCapability)).toBe(false);
        expect(await client.admitMcpHealthProbe(healthProbeCapability)).toBe(true);
        expect(await client.admitMcpHealthProbe(healthProbeCapability)).toBe(false);
        return {
          checkedAt: "2026-07-28T00:00:00.000Z",
          endpoint: candidate.endpoint,
          processReady: true,
          rootStatus: 200,
          authenticatedStatus: null,
          unauthorizedStatus: null,
          assets: [{ path: "/_next/static/app.js", status: 200 }],
          ok: true,
        };
      },
      publishTarget: async () => {},
      targetMatches: () => false,
      retireCandidate: async () => {},
    });

    expect(result.candidate).toEqual(release);
    expect(fs.existsSync(socketPath)).toBe(false);
    const successor = new RuntimeHostFence(`${socketPath}.lock`);
    successor.acquire();
    successor.release();
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

function composeSnapshot(): string {
  return JSON.stringify({
    services: {
      viewer: {
        build: null,
        command: null,
        entrypoint: null,
        environment: {},
        image: "viewer:test",
        labels: {},
        network_mode: "host",
        pid: "host",
        privileged: false,
        restart: "unless-stopped",
        "user": "1000:1000",
        volumes: [],
        working_dir: "/app",
      },
    },
  });
}

test("managed Viewer startup receives the host journal through the predecessor's Compose snapshot", () => {
  const config = Bun.YAML.parse(fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8")) as {
    services: Record<string, { environment: Record<string, string> }>;
  };
  const journal = config.services["runtime-host"]!.environment.LLV_RUNTIME_JOURNAL;
  expect(journal).toContain("DELEGATUS_RUNTIME_JOURNAL");
  expect(config.services.viewer!.environment.LLV_RUNTIME_JOURNAL).toBe(journal);
});

test("issue 2220: a recovered DNS warning does not retry a permanent final Docker build verdict", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-build-final-verdict-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const dockerLog = path.join(sandbox, "docker.log");
  const phaseFile = path.join(sandbox, "phase.json");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
set -eu
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--is-bare-repository" ]; then printf 'true\\n'; exit 0; fi
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--verify" ]; then printf '%s\\n' "\${5%%^*}"; exit 0; fi
if [ "\${3:-}" = "ls-tree" ]; then exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "add" ]; then mkdir -p "$6"; printf 'services: {}\\n' > "$6/docker-compose.yml"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "remove" ]; then rm -rf "$6"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "prune" ]; then exit 0; fi
if [ "\${3:-}" = "remote" ] || [ "\${3:-}" = "fetch" ]; then exit 0; fi
if [ "\${3:-}" = "cat-file" ]; then exit 0; fi
exit 1
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "compose --project-directory" ]; then printf '%s\\n' "$FAKE_COMPOSE"; exit 0; fi
if [ "$1 $2" = "buildx inspect" ]; then exit 0; fi
if [ "$1 $2" = "build --pull" ]; then
  printf '%s\\n' 'lookup registry.example.invalid: no such host; recovered' >&2
  printf '%s\\n' 'ERROR: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory' >&2
  exit 1
fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
exit 1
`, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, adapter, "build-candidate"], {
    cwd: root,
    env: {
      ...process.env,
      HOME: path.join(sandbox, "runtime-home"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_COMPOSE: composeSnapshot(),
      FAKE_DOCKER_LOG: dockerLog,
      LLV_DEPLOYMENT_ADAPTER_PHASE_FILE: phaseFile,
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_MCP_RUNTIME_ROOT: path.join(sandbox, "llv-mcp-runtime"),
      LLV_STATE_DIR: state,
      LLV_VIEWER_CANDIDATE_PORT_BASE: "28000",
      LLV_VIEWER_CANONICAL_REMOTE: "ssh://fixture/canonical.git",
      LLV_VIEWER_PORT: "1",
    },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify({ deploymentId: "deploy-final-verdict", revision: "7".repeat(40) })}\n`);
  child.stdin.end();
  let code: number | null = null;
  try {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (fs.existsSync(phaseFile)) {
        const phase = JSON.parse(fs.readFileSync(phaseFile, "utf8")) as { phase?: string };
        if (phase.phase?.includes("network unavailable")) child.kill("SIGKILL");
      }
      const outcome = await Promise.race([
        child.exited.then((value) => ({ done: true as const, value })),
        Bun.sleep(10).then(() => ({ done: false as const })),
      ]);
      if (outcome.done) { code = outcome.value; break; }
    }
    if (code === null) { child.kill("SIGKILL"); code = await child.exited; }
    const stderr = await new Response(child.stderr).text();
    expect(code).toBe(1);
    expect(stderr).toContain("failed to read dockerfile");
    expect(fs.readFileSync(dockerLog, "utf8").split("\n").filter((line) => line.startsWith("build --pull"))).toHaveLength(1);
    const phase = fs.existsSync(phaseFile) ? JSON.parse(fs.readFileSync(phaseFile, "utf8")) as { phase?: string } : {};
    expect(phase.phase ?? "").not.toContain("network unavailable");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 10_000);

test("issue 2220: a final Docker DNS verdict starts the bounded build retry", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-build-dns-verdict-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const dockerLog = path.join(sandbox, "docker.log");
  const phaseFile = path.join(sandbox, "phase.json");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
set -eu
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--is-bare-repository" ]; then printf 'true\\n'; exit 0; fi
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--verify" ]; then printf '%s\\n' "\${5%%^*}"; exit 0; fi
if [ "\${3:-}" = "ls-tree" ]; then exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "add" ]; then mkdir -p "$6"; printf 'services: {}\\n' > "$6/docker-compose.yml"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "remove" ]; then rm -rf "$6"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "prune" ]; then exit 0; fi
if [ "\${3:-}" = "remote" ] || [ "\${3:-}" = "fetch" ] || [ "\${3:-}" = "cat-file" ]; then exit 0; fi
exit 1
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "compose --project-directory" ]; then printf '%s\\n' "$FAKE_COMPOSE"; exit 0; fi
if [ "$1 $2" = "buildx inspect" ]; then exit 0; fi
if [ "$1 $2" = "build --pull" ]; then
  count=$(grep -c '^build --pull' "$FAKE_DOCKER_LOG")
  if [ "$count" = 1 ]; then
    printf '%s\\n' 'ERROR: failed to solve: lookup registry.example.invalid on 127.0.0.11:53: no such host' >&2
  else
    printf '%s\\n' 'ERROR: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory' >&2
  fi
  exit 1
fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
exit 1
`, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, adapter, "build-candidate"], {
    cwd: root,
    env: {
      ...process.env,
      HOME: path.join(sandbox, "runtime-home"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_COMPOSE: composeSnapshot(),
      FAKE_DOCKER_LOG: dockerLog,
      LLV_DEPLOYMENT_ADAPTER_PHASE_FILE: phaseFile,
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_MCP_RUNTIME_ROOT: path.join(sandbox, "llv-mcp-runtime"),
      LLV_STATE_DIR: state,
      LLV_VIEWER_CANDIDATE_PORT_BASE: "28000",
      LLV_VIEWER_CANONICAL_REMOTE: "ssh://fixture/canonical.git",
      LLV_VIEWER_PORT: "1",
    },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify({ deploymentId: "deploy-dns-verdict", revision: "7".repeat(40) })}\n`);
  child.stdin.end();
  try {
    const code = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(code).toBe(1);
    expect(stderr).toContain("failed to read dockerfile");
    expect(fs.readFileSync(dockerLog, "utf8").split("\n").filter((line) => line.startsWith("build --pull"))).toHaveLength(2);
    const phase = JSON.parse(fs.readFileSync(phaseFile, "utf8")) as { phase?: string };
    expect(phase.phase).toContain("network unavailable");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 20_000);

test("bounded promoted verification retains the real 503 startup phase and category through a failed probe", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-promoted-startup-bound-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(state, "deployments", "compose"), { recursive: true });
  let capabilityProbes = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/api/runtime/deployments/capabilities/v1") {
      if (++capabilityProbes > 1) return new Response("temporary probe failure", { status: 500 });
      return Response.json({ releaseReady: false, structuredHostStartup: {
        state: "failed", phase: "adopting Codex hosts", completedHosts: 0, totalHosts: 2,
        failureCategory: "runtime-host-unavailable",
      } }, { status: 503 });
    }
    return new Response('<script src="/_next/static/fixture.js"></script>');
  } });
  const candidate = { ...release, endpoint: `http://127.0.0.1:${server.port}` };
  fs.writeFileSync(path.join(state, "deployments", "compose", viewerComposeSnapshotName(candidate.container)), composeSnapshot());
  fs.writeFileSync(path.join(bin, "docker"), '#!/bin/sh\nif [ "$1 $2" = "container inspect" ]; then exit 0; fi\nif [ "$1" = inspect ]; then echo running; exit 0; fi\nexit 1\n', { mode: 0o755 });
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const executable = path.join(bin, "adapter");
  fs.writeFileSync(executable, `#!/bin/sh\nexport PATH=${quote(bin)}:"$PATH"\nexport LLV_STATE_DIR=${quote(state)}\nexport LLV_VIEWER_PORT=${server.port}\nexec ${quote(process.execPath)} ${quote(adapter)} "$@"\n`, { mode: 0o755 });
  const processFile = path.join(state, "adapter-process.json");
  const bounded = HostCommandViewerDeploymentAdapter.fromExecutable(executable, {
    stateFile: processFile, timeouts: { "verify-promoted": 3_000 },
  });
  try {
    await expect(bounded.verifyPromoted(candidate)).rejects.toThrow(
      "adoption 0 of 2 - adopting Codex hosts - runtime-host-unavailable",
    );
    expect(capabilityProbes).toBeGreaterThan(1);
    expect(fs.existsSync(processFile)).toBe(false);
  } finally {
    await server.stop(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

async function runAction(options: {
  action: "start-candidate" | "promote" | "retain-only" | "retire" | "rollback" | "complete-host-handoff" | "reconcile-mcp-runtime" | "verify-candidate" | "candidate-log" | "current-release";
  input: unknown;
  dockerScript: string;
  snapshots?: string[];
  handoffIntent?: Record<string, unknown>;
  environment?: Record<string, string>;
  setupState?: (state: string) => void | Promise<void>;
  adapterPath?: string;
  observe?: (state: string, child: { exited: Promise<number> }) => Promise<void>;
  sandbox?: string;
  preserveSandbox?: boolean;
}) {
  const sandbox = options.sandbox ?? fs.mkdtempSync(path.join(os.tmpdir(), "llv-release-lifecycle-adapter-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const dockerLog = path.join(sandbox, "docker.log");
  fs.mkdirSync(path.join(state, "deployments", "compose"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  await options.setupState?.(state);
  if (options.handoffIntent) {
    fs.writeFileSync(path.join(state, "runtime-host-handoff-intent.json"), JSON.stringify(options.handoffIntent));
  }
  for (const container of options.snapshots ?? []) {
    fs.writeFileSync(
      path.join(state, "deployments", "compose", viewerComposeSnapshotName(container)),
      composeSnapshot(),
    );
  }
  fs.writeFileSync(path.join(bin, "docker"), options.dockerScript, { mode: 0o755 });
  const child = Bun.spawn([process.execPath, options.adapterPath ?? adapter, options.action], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_DOCKER_LOG: dockerLog,
      HOME: sandbox,
      XDG_CONFIG_HOME: path.join(sandbox, "config"),
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_STATE_DIR: state,
      LLV_VIEWER_PORT: "1",
      ...options.environment,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify(options.input)}\n`);
  child.stdin.end();
  const observed = options.observe?.(state, child);
  const code = await child.exited;
  await observed;
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  const dockerCalls = fs.existsSync(dockerLog) ? fs.readFileSync(dockerLog, "utf8").trim().split("\n") : [];
  const targetFile = path.join(state, "viewer-release.json");
  const target = fs.existsSync(targetFile) ? JSON.parse(fs.readFileSync(targetFile, "utf8")) as unknown : null;
  const authority = readHotStateAuthority(state);
  const handoffIntentExists = fs.existsSync(path.join(state, "runtime-host-handoff-intent.json"));
  const rollbackTargetFile = path.join(state, "runtime-host-rollback-target.json");
  const rollbackTarget = fs.existsSync(rollbackTargetFile)
    ? JSON.parse(fs.readFileSync(rollbackTargetFile, "utf8")) as unknown
    : null;
  const releaseSwitchIntentExists = fs.existsSync(path.join(state, "viewer-release-switch-intent.json"));
  if (!options.preserveSandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  return {
    code,
    stdout,
    stderr,
    dockerCalls,
    target,
    authority,
    handoffIntentExists,
    rollbackTarget,
    releaseSwitchIntentExists,
    sandbox,
    state,
  };
}

function initializeHotStateFixture(
  state: string,
  candidate: typeof release & { hotStateBackend: typeof HOT_STATE_BACKEND },
  afterInitialize?: () => void,
): void {
  const previousState = process.env.LLV_STATE_DIR;
  const previousRevision = process.env[HOT_STATE_RELEASE_REVISION_ENV];
  process.env.LLV_STATE_DIR = state;
  process.env[HOT_STATE_RELEASE_REVISION_ENV] = candidate.revision;
  try {
    fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(candidate));
    publishHotStateAuthority(state, "sqlite", candidate.revision);
    initializeStateCollections(path.join(state, "state.sqlite"), [
      flowStateCollectionSeed(),
      ...pipelineStateCollectionSeeds(),
      workflowStateCollectionSeed(),
    ]);
    afterInitialize?.();
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    if (previousRevision === undefined) delete process.env[HOT_STATE_RELEASE_REVISION_ENV];
    else process.env[HOT_STATE_RELEASE_REVISION_ENV] = previousRevision;
  }
}

test("promotion atomically publishes the matching MCP runtime with durable evidence", async () => {
  const candidate = {
    ...release,
    revision: "7".repeat(40),
    mcpRuntime: {
      source: "managed",
      revision: "7".repeat(40),
      releaseId: "deploy-candidate",
      artifactDigest: "a".repeat(64),
      stagedAt: "2026-07-23T08:00:00.000Z",
    },
  };
  const result = await runAction({
    action: "promote",
    input: { candidate },
    dockerScript: "#!/bin/sh\nexit 1\n",
  });

  expect(result.code).toBe(0);
  expect(result.target).toEqual(candidate);
  expect(JSON.parse(result.stdout)).toEqual({
    action: "activate",
    ...candidate.mcpRuntime,
    publishedAt: expect.any(String),
    durable: true,
  });
});

test.each(["missing-envelope", "container-image-mismatch"] as const)("artifact promotion refuses %s before switching", async fault => {
  const candidate = { ...release, artifactEvidence: true, mcpRuntime: {
    source: "managed" as const, revision: release.revision, releaseId: "candidate-release",
    artifactDigest: "e".repeat(64), stagedAt: "2026-01-01T00:00:00.000Z",
  } };
  const containerId = "a".repeat(64);
  const imageId = `sha256:${"b".repeat(64)}`;
  const dockerScript = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "image inspect" ]; then printf '%s %s %s\\n' '${imageId}' '${candidate.revision}' '${"c".repeat(40)}'; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then printf '{"Id":"${containerId}","Image":"%s"}\\n' '${fault === "container-image-mismatch" ? `sha256:${"d".repeat(64)}` : imageId}'; exit 0; fi
exit 1
`;
  const result = await runAction({
    action: "promote", input: { candidate }, dockerScript,
    setupState: state => {
      if (fault === "missing-envelope") return;
      const directory = path.join(state, "deployments", "artifact-evidence");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `${artifactKey(candidate.container)}.json`), JSON.stringify({
        candidateImage: imageId, evidence: passingArtifact(),
      }));
    },
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(fault === "missing-envelope" ? "ENOENT" : "candidate container image does not match");
  expect(result.target).toBeNull();
  expect(result.dockerCalls.some(call => call.includes("image inspect"))).toBe(fault === "container-image-mismatch");
});

test("promotion recovers a legacy census and reopens its fixed obligations after publication", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "promote-census-"));
  const artifact = passingArtifact();
  const candidate = { ...sqliteCandidate(artifact.artifact.revision, "fixture-release"), hotStateBackend: undefined, artifactEvidence: true };
  const incumbent = { ...release, revision: "c".repeat(40) };
  const image = `sha256:${"f".repeat(64)}`;
  const containerId = "d".repeat(64);
  const state = path.join(sandbox, "state");
  const evidence = path.join(state, "deployments", "artifact-evidence", artifactKey(candidate.container));
  const dockerScript = `#!/bin/sh
if [ "$1 $2" = "image inspect" ]; then echo '${image} ${candidate.revision} ${artifact.artifact.tree}'; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then echo '{"Id":"${containerId}","Image":"${image}"}'; exit 0; fi
exit 1
`;
  const promote = () => runAction({ action: "promote", input: { candidate }, sandbox, preserveSandbox: true,
    snapshots: [incumbent.container], dockerScript });
  try {
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "bin"));
    fs.writeFileSync(path.join(sandbox, "bin", "git"), `#!/bin/sh\n[ "$3" = rev-parse ] || exit 1\necho '${artifact.artifact.tree}'\n`, { mode: 0o700 });
    fs.writeFileSync(`${evidence}.json`, JSON.stringify({ candidateImage: image, containerId, evidence: artifact }));
    fs.writeFileSync(`${evidence}.handoff.json`, JSON.stringify({ revision: candidate.revision, census: { legacy: 4 }, fenced: false }));
    fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(incumbent));
    const db = new Database(path.join(state, "agent-registry.sqlite"));
    try {
      db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
      db.query("INSERT INTO registry_hot_rows VALUES ('entries', ?, ?)").run("old", JSON.stringify({
        claimEpoch: 8, status: "dead", pendingAction: "handoff", structuredHost: { process: null },
      }));
    } finally { db.close(); }
    const first = await promote();
    expect(first.code, first.stderr).toBe(0);
    const saved = fs.readFileSync(`${evidence}.handoff.json`, "utf8");
    expect(JSON.parse(saved)).toMatchObject({ predecessor: incumbent, fenced: true, census: { hosts: { legacy: 4 }, pendingMarkers: {} } });
    expect(JSON.parse(saved).census.pendingMarkers).toEqual({});
    const recovered = await promote();
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(fs.readFileSync(`${evidence}.handoff.json`, "utf8")).toBe(saved);
    fs.writeFileSync(`${evidence}.handoff.json`, JSON.stringify({
      ...JSON.parse(saved), predecessor: { ...incumbent, hotStateBackend: HOT_STATE_BACKEND }, fenceEpoch: 17,
    }));
    const superseded = await promote();
    expect(superseded.code).toBe(1);
    expect(superseded.stderr).toContain("another promotion fence");
    expect(superseded.authority).toEqual(recovered.authority);
    expect(superseded.target).toEqual(recovered.target);
    fs.writeFileSync(`${evidence}.handoff.json`, JSON.stringify({ ...JSON.parse(saved), census: { hosts: {} } }));
    const refused = await promote();
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("saved host census is unreadable");
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test.each(["recover", "supersede"] as const)("artifact promotion resumes only its restored SQLite checkpoint (%s)", async scenario => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "promote-census-"));
  const artifact = passingArtifact();
  const candidate = { ...sqliteCandidate(artifact.artifact.revision, "fixture-release"), artifactEvidence: true };
  const incumbent = { ...sqliteIncumbent, revision: "c".repeat(40) };
  const image = `sha256:${"f".repeat(64)}`;
  const containerId = "d".repeat(64);
  const state = path.join(sandbox, "state");
  const evidence = path.join(state, "deployments", "artifact-evidence", artifactKey(candidate.container));
  const dockerScript = `#!/bin/sh
if [ "$1 $2" = "image inspect" ]; then echo '${image} ${candidate.revision} ${artifact.artifact.tree}'; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then echo '{"Id":"${containerId}","Image":"${image}"}'; exit 0; fi
if [ "$1" = inspect ]; then echo running; exit 0; fi
exit 1
`;
  try {
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "bin"));
    fs.writeFileSync(path.join(sandbox, "bin", "git"), `#!/bin/sh\n[ "$3" = rev-parse ] || exit 1\necho '${artifact.artifact.tree}'\n`, { mode: 0o700 });
    fs.writeFileSync(`${evidence}.json`, JSON.stringify({ candidateImage: image, containerId, evidence: artifact }));
    const targetFile = path.join(state, "viewer-release.json");
    fs.writeFileSync(targetFile, JSON.stringify(incumbent));
    const checkpoint = { acknowledgedAt: "2026-01-01T00:00:00Z", revisions: { flows: 1, pipelines: 2, pipelinesArchive: 3, workflows: 4 } };
    const fence = publishHotStateAuthority(state, "fencing", incumbent.revision, { checkpoint });
    const census = { hosts: { incumbent: 7 }, pendingMarkers: { older: 3 } };
    fs.writeFileSync(`${evidence}.handoff.json`, JSON.stringify({ revision: candidate.revision, census: { incumbent: 7 }, fenced: false }));
    const db = new Database(path.join(state, "agent-registry.sqlite"));
    try {
      db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
      db.query("INSERT INTO registry_hot_rows VALUES ('entries', 'older', ?)").run(JSON.stringify({
        claimEpoch: 3, claimOwner: "unverifiable-claim", status: "dead", pendingAction: "handoff", structuredHost: { process: null },
      }));
    } finally { db.close(); }
    const promote = (options: Partial<Parameters<typeof runAction>[0]>) => runAction({
      action: "promote", input: { candidate }, sandbox, preserveSandbox: true, snapshots: [incumbent.container], dockerScript, ...options,
    });
    const interrupted = await promote({ environment: { NODE_ENV: "test", LLV_TEST_EXIT_AFTER_HOT_STATE_AUTHORITY: "1" } });
    expect(interrupted.code, interrupted.stderr).toBe(86);
    expect(interrupted.releaseSwitchIntentExists).toBe(true);
    expect(JSON.parse(fs.readFileSync(`${evidence}.handoff.json`, "utf8"))).toMatchObject({
      census, fenced: true, fenceEpoch: fence.epoch,
    });
    expect(interrupted.target).toEqual(incumbent);
    expect(interrupted.authority?.epoch).toBe(fence.epoch + 1);
    if (scenario === "supersede") {
      // Identical predecessor, checkpoint and E+2, without a restoration by this intent.
      const superseding = publishHotStateAuthority(state, "fencing", incumbent.revision, { checkpoint });
      const refused = await promote({});
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("unexpected hot-state authority");
      expect(refused.authority).toEqual(superseding);
      expect(refused.target).toEqual(incumbent);
      expect(JSON.parse(fs.readFileSync(`${evidence}.handoff.json`, "utf8")).fenceEpoch).toBe(fence.epoch);
      return;
    }
    const resumed = await promote({ environment: { LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS: "0" }, observe: async (_, child) => {
      const exited = child.exited.then(() => true);
      while (JSON.parse(fs.readFileSync(targetFile, "utf8")).revision !== candidate.revision) {
        if (await Promise.race([exited, Bun.sleep(5).then(() => false)])) return;
      }
      markHotStateActivationReady(state, readHotStateAuthority(state)!);
    } });
    expectAdapterSuccess(resumed);
    expect(resumed.releaseSwitchIntentExists).toBe(false);
    expect(resumed.target).toEqual(candidate);
    expect(resumed.authority?.epoch).toBe(fence.epoch + 3);
    expect(JSON.parse(fs.readFileSync(`${evidence}.handoff.json`, "utf8"))).toMatchObject({
      census, fenced: true, fenceEpoch: fence.epoch + 2,
    });
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test("SQLite promotion waits for completed runtime activation", async () => {
  const candidate = {
    ...release,
    revision: "6".repeat(40),
    hotStateBackend: HOT_STATE_BACKEND,
    mcpRuntime: {
      source: "managed" as const,
      revision: "6".repeat(40),
      releaseId: "deploy-sqlite-candidate",
      artifactDigest: "6".repeat(64),
      stagedAt: "2026-08-06T00:00:00.000Z",
    },
  };
  let observedPreparing = false;
  const result = await runAction({
    action: "promote",
    input: { candidate },
    environment: { LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "2000", LLV_HOT_STATE_ACTIVATION_POLL_MS: "5" },
    observe: async (state, child) => {
      const deadline = Date.now() + 1_000;
      let request = readHotStateAuthority(state);
      while (Date.now() < deadline && request?.mode !== "preparing") {
        await Bun.sleep(5);
        request = readHotStateAuthority(state);
      }
      expect(request?.mode).toBe("preparing");
      observedPreparing = true;
      const exitedBeforeReady = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(30).then(() => false),
      ]);
      expect(exitedBeforeReady).toBe(false);
      const authoritative = completeHotStatePreparation(state, request!);
      markHotStateActivationReady(state, authoritative);
    },
    dockerScript: "#!/bin/sh\nexit 1\n",
  });

  expect(observedPreparing).toBe(true);
  expectAdapterSuccess(result);
  expect(result.authority).toMatchObject({
    mode: "sqlite",
    releaseRevision: candidate.revision,
    activationReadyAt: expect.any(String),
  });
});

/* #1216 regression pair. The promote deadline and the adapter-side activation
   budget used to be the same 30s, so the host killed the adapter before its own
   wait could name anything, and the operator only ever saw the phase string. */
const sqliteIncumbent = { ...release, hotStateBackend: HOT_STATE_BACKEND };

const liveIncumbentDocker = `#!/bin/sh
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ] && [ "$2" = "--format" ]; then printf 'running\\n'; exit 0; fi
exit 1
`;

function sqliteCandidate(revision: string, releaseId: string) {
  return {
    ...release,
    revision,
    container: "viewer-candidate-1216",
    image: "viewer:candidate-1216",
    hotStateBackend: HOT_STATE_BACKEND,
    mcpRuntime: {
      source: "managed" as const,
      revision,
      releaseId,
      artifactDigest: revision.slice(0, 1).repeat(64),
      stagedAt: "2026-08-27T00:00:00.000Z",
    },
  };
}

function pipelineEvidenceTriggers(db: Database) {
  return db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'pipeline_evidence_*' ORDER BY name",
  ).all();
}

function installIncumbentEvidenceSchema(db: Database): void {
  db.exec(`
    DROP TRIGGER pipeline_evidence_insert;
    DROP TRIGGER pipeline_evidence_update;
    DROP TRIGGER pipeline_evidence_delete;
    DROP TRIGGER pipeline_stage_authority_before_insert;
    DROP TRIGGER pipeline_stage_authority_update;
    DROP TABLE pipeline_stage_authority;
    DROP TABLE pipeline_stage_authority_lane_scopes;
  `);
  db.exec(fs.readFileSync(path.join(root, "scripts/fixtures/pipeline-evidence-before-4553.sql"), "utf8"));
}

test.each(["before target publication", "through candidate activation"] as const)(
  "promotion across the pipeline evidence schema change %s",
  async (boundary) => {
    const stopBeforeTarget = boundary === "before target publication";
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-older-evidence-promotion-"));
    mirrorSandboxes.push(sandbox);
    const incumbent = { ...sqliteIncumbent, revision: "c38535d43308f13c59e47b6f225e6e55e84beb72" };
    const candidate = sqliteCandidate("6".repeat(40), "deploy-evidence-upgrade");
    const owner = { pid: 2_147_483_647, startIdentity: null, bootEpoch: null };
    expect(processIdentityStatus(owner)).toBe("dead");
    const revisions = { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 };
    let oldTriggers: ReturnType<typeof pipelineEvidenceTriggers>;
    let newTriggers: ReturnType<typeof pipelineEvidenceTriggers>;

    const assertCheckpoint = (state: string) => {
      expect(readHotStateAuthority(state)).toMatchObject({
        mode: "sqlite", releaseRevision: candidate.revision,
        checkpoint: { acknowledgedAt: expect.any(String), revisions },
      });
      for (const filename of ["flows.json", "pipelines.json", "pipelines-archive.json", "workflows.json"]) {
        expect(JSON.parse(fs.readFileSync(path.join(state, filename), "utf8"))).toMatchObject({ _sqliteRevision: 0 });
      }
      const database = path.join(state, "state.sqlite");
      using db = new Database(database, { readonly: true });
      expect(pipelineEvidenceTriggers(db)).toEqual(oldTriggers);
      expect(db.query("SELECT collection FROM state_leases").all()).toEqual([]);
      expect(readStateImport(database, "tasks")).toMatchObject({
        mirrorRevision: expect.any(Number),
        mirrorSha256: new Bun.CryptoHasher("sha256").update(fs.readFileSync(path.join(state, "tasks.json"))).digest("hex"),
      });
    };

    const result = await runAction({
      action: "promote",
      input: { candidate },
      sandbox,
      preserveSandbox: true,
      environment: {
        LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "8000",
        LLV_HOT_STATE_ACTIVATION_POLL_MS: "5",
        ...(stopBeforeTarget ? { NODE_ENV: "test", LLV_TEST_EXIT_AFTER_HOT_STATE_AUTHORITY: "1" } : {}),
      },
      setupState: (state) => {
        const tasks = path.join(state, "tasks.json");
        initializeHotStateFixture(state, incumbent, () => {
          fs.writeFileSync(tasks, JSON.stringify({ tasks: [] }));
          expect(importLegacyTasks(tasks)).toMatchObject({ state: "imported" });
        });
        expect(fs.statSync(tasks).isDirectory()).toBe(true);
        publishHotStateAuthority(state, "sqlite", incumbent.revision, { activationOwner: owner });
        for (const filename of ["flows.json", "pipelines.json", "pipelines-archive.json", "workflows.json"]) {
          expect(fs.existsSync(path.join(state, filename))).toBe(false);
        }
        using db = new Database(path.join(state, "state.sqlite"));
        newTriggers = pipelineEvidenceTriggers(db);
        installIncumbentEvidenceSchema(db);
        oldTriggers = pipelineEvidenceTriggers(db);
        expect(oldTriggers).toHaveLength(3);
        expect(oldTriggers).not.toEqual(newTriggers);
        expect(pipelineEvidenceSchemaReady(db)).toBe(false);
      },
      observe: stopBeforeTarget ? undefined : async (state, child) => {
        const targetFile = path.join(state, "viewer-release.json");
        const exited = child.exited.then(() => true);
        while (JSON.parse(fs.readFileSync(targetFile, "utf8")).revision !== candidate.revision) {
          if (await Promise.race([exited, Bun.sleep(5).then(() => false)])) return;
        }
        assertCheckpoint(state);
        const activation = Bun.spawn([process.execPath, "-e", `
          import { openStateMutationActivation } from "./src/lib/state/stateMutationBarrier";
          import { establishHotStateCutoverBoundary, initializeHotStateStoresAtStartup } from "./src/lib/viewerInstrumentation";
          import { markHotStateActivationReady } from "./src/lib/state/hotStateAuthority";
          import { viewerReleaseOwnsTraffic } from "./src/lib/viewerReleaseTraffic";
          openStateMutationActivation();
          const boundary = await establishHotStateCutoverBoundary(viewerReleaseOwnsTraffic);
          const authority = await initializeHotStateStoresAtStartup(boundary);
          markHotStateActivationReady(process.env.LLV_STATE_DIR!, authority!);
        `], {
          cwd: root,
          env: { ...process.env, LLV_STATE_DIR: state, LLV_VIEWER_DEPLOY_TARGET: targetFile,
            PORT: new URL(candidate.endpoint).port,
            [HOT_STATE_RELEASE_REVISION_ENV]: candidate.revision },
          stdout: "ignore",
          stderr: "pipe",
        });
        const [code, stderr] = await Promise.all([activation.exited, new Response(activation.stderr).text()]);
        expect(code, stderr).toBe(0);
      },
      dockerScript: liveIncumbentDocker,
    });

    if (stopBeforeTarget) {
      expect(result.code, result.stderr).toBe(86);
      expect(result.target).toEqual(incumbent);
      assertCheckpoint(result.state);
    } else {
      expectAdapterSuccess(result);
      expect(result.target).toEqual(candidate);
      expect(result.authority?.activationReadyAt).toEqual(expect.any(String));
      using db = new Database(path.join(result.state, "state.sqlite"), { readonly: true });
      expect(pipelineEvidenceTriggers(db)).toEqual(newTriggers!);
      expect(pipelineEvidenceSchemaReady(db)).toBe(true);
    }
  },
  20_000,
);

test.each([
  ["missing", "DELETE FROM state_collections WHERE collection = 'flows'"],
  ["incompatible version", "UPDATE state_collections SET schema_version = 999 WHERE collection = 'flows'"],
  ["incompatible migration", "UPDATE state_collections SET migration_id = 'other' WHERE collection = 'flows'"],
])("promotion refuses a %s hot-state marker without acknowledging the fence", async (_fault, sql) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-incompatible-marker-"));
  mirrorSandboxes.push(sandbox);
  const result = await runAction({
    action: "promote",
    input: { candidate: sqliteCandidate("6".repeat(40), "deploy-invalid-marker") },
    sandbox,
    preserveSandbox: true,
    setupState: (state) => {
      initializeHotStateFixture(state, sqliteIncumbent);
      using db = new Database(path.join(state, "state.sqlite"));
      db.exec(sql!);
    },
    dockerScript: liveIncumbentDocker,
  });

  expect(result.code).toBe(1);
  expect(adapterFailureReason(result.stderr)).toStartWith(
    `hot-state fence checkpoint for release ${sqliteIncumbent.revision.slice(0, 12)} failed: `
      + "missing or incompatible flows SQLite marker during rollback checkpoint",
  );
  expect(adapterFailureReason(result.stderr)).toMatch(/origin=adapter-fallback collection=flows elapsed=\d+ms prior-bytes=unknown outcome=failed$/);
  expect(result.target).toEqual(sqliteIncumbent);
  expect(result.authority).toMatchObject({ mode: "sqlite", releaseRevision: sqliteIncumbent.revision });
  expect(result.authority?.checkpoint).toBeUndefined();
  expect(fs.existsSync(path.join(result.state, "flows.json"))).toBe(false);
  using db = new Database(path.join(result.state, "state.sqlite"), { readonly: true });
  expect(db.query("SELECT collection FROM state_leases").all()).toEqual([]);
});

test("promote that never sees hot-state activation fails with a named reason", async () => {
  const candidate = sqliteCandidate("5".repeat(40), "deploy-1216-never");
  const result = await runAction({
    action: "promote",
    input: { candidate },
    setupState: (state) => { initializeHotStateFixture(state, sqliteIncumbent); },
    /* The release budget has to outlast a real `docker inspect` spawn, or the
       step reports the daemon as unobservable rather than the incumbent as
       retained — which is the honest outcome, but not the one under test. */
    environment: {
      LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "400",
      LLV_HOT_STATE_ACTIVATION_POLL_MS: "10",
      LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS: "3000",
      LLV_INCUMBENT_HOT_STATE_RELEASE_POLL_MS: "300",
    },
    dockerScript: liveIncumbentDocker,
  });

  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(candidate.revision);
  expect(result.stderr).toContain("waited");
  expect(result.stderr).toContain("authority mode sqlite");
  expect(result.stderr).toContain("activation pending");
  expect(result.stderr).toContain("candidate container is running");
  expect(result.stderr).toContain("incumbent still running");
});

test("promote succeeds when hot-state activation arrives late but inside the budget", async () => {
  const candidate = sqliteCandidate("4".repeat(40), "deploy-1216-late");
  const phaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "llv-1216-phase-")), "phase.json");
  const phases: string[] = [];
  const result = await runAction({
    action: "promote",
    input: { candidate },
    setupState: (state) => { initializeHotStateFixture(state, sqliteIncumbent); },
    environment: {
      LLV_DEPLOYMENT_ADAPTER_PHASE_FILE: phaseFile,
      LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "5000",
      LLV_HOT_STATE_ACTIVATION_POLL_MS: "10",
      LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS: "150",
      LLV_INCUMBENT_HOT_STATE_RELEASE_POLL_MS: "10",
    },
    observe: async (state, child) => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          const phase = (JSON.parse(fs.readFileSync(phaseFile, "utf8")) as { phase?: string }).phase;
          if (phase && phases[phases.length - 1] !== phase) phases.push(phase);
        } catch { /* the adapter rewrites the phase file atomically */ }
        const authority = readHotStateAuthority(state);
        if (authority?.mode === "sqlite"
          && authority.releaseRevision === candidate.revision
          && !authority.activationReadyAt
          && phases.some((phase) => phase.startsWith("waiting for hot-state activation"))) {
          markHotStateActivationReady(state, authority);
          break;
        }
        await Bun.sleep(10);
      }
      await child.exited;
    },
    dockerScript: liveIncumbentDocker,
  });

  expectAdapterSuccess(result);
  expect(result.authority).toMatchObject({
    mode: "sqlite",
    releaseRevision: candidate.revision,
    activationReadyAt: expect.any(String),
  });
  expect(phases.some((phase) => phase.startsWith("releasing incumbent hot state"))).toBe(true);
  expect(phases.some((phase) => /^waiting for hot-state activation - \d+s of \d+s - /.test(phase))).toBe(true);
  /* The phase file is deleted when the action ends, so the hand-over outcome
     rides the publication evidence into the deployment journal instead. */
  expect((JSON.parse(result.stdout) as { hotStateHandOver?: string }).hotStateHandOver)
    .toMatch(/^incumbent (released hot state|still|state unobservable|release not required).*activation published after \d+s$/);
  fs.rmSync(path.dirname(phaseFile), { recursive: true, force: true });
});

/* A configured budget above the deadline the host will enforce puts the two
   back in the inversion this fix removes: the host would kill the adapter
   mid-wait and the operator would read the bare phase string again. Without
   the clamp this promote waits ten minutes and the test times out. */
test("hand-over budgets configured past the host deadline still expire inside it", async () => {
  const candidate = sqliteCandidate("6".repeat(40), "deploy-1216-clamped");
  const result = await runAction({
    action: "promote",
    input: { candidate },
    setupState: (state) => {
      initializeHotStateFixture(state, sqliteIncumbent);
      // Isolate the activation budget. This synthetic host allowance cannot
      // fit a checkpoint worker plus its reap reserve.
      publishHotStateAuthority(state, "fencing", sqliteIncumbent.revision, {
        checkpoint: { acknowledgedAt: "2026-01-01T00:00:00Z", revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
      });
    },
    environment: {
      LLV_DEPLOYMENT_ADAPTER_ACTION_DEADLINE_MS: "3000",
      LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "600000",
      LLV_HOT_STATE_ACTIVATION_POLL_MS: "20",
      LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS: "600000",
      LLV_INCUMBENT_HOT_STATE_RELEASE_POLL_MS: "20",
    },
    dockerScript: liveIncumbentDocker,
  });

  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("promoted Viewer never published hot-state activation");
  /* The adapter names the activation budget it enforced. Fitted inside the
     3 s host deadline it is at most 3 s; unclamped it would read 600 s. */
  const waited = /waited (\d+)s of (\d+)s/.exec(result.stderr);
  expect(waited).not.toBeNull();
  expect(Number(waited![2])).toBeLessThanOrEqual(3);
}, 30_000);

test("a short host publication allowance refuses before launching a fallback checkpoint worker", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-clamped-checkpoint-"));
  mirrorSandboxes.push(sandbox);
  const result = await runAction({
    action: "promote",
    input: { candidate: sqliteCandidate("6".repeat(40), "deploy-clamped-checkpoint") },
    setupState: (state) => { initializeHotStateFixture(state, sqliteIncumbent); },
    environment: { LLV_DEPLOYMENT_ADAPTER_ACTION_DEADLINE_MS: "3000" },
    dockerScript: liveIncumbentDocker,
    sandbox,
    preserveSandbox: true,
  });

  expect(result.code).toBe(1);
  expect(adapterFailureReason(result.stderr)).toContain("hot-state checkpoint exhausted its quiescence deadline before launch");
  expect(fs.existsSync(path.join(result.state, "helpers"))).toBe(false);
  expect(result.releaseSwitchIntentExists).toBe(false);
  expect(result.target).toEqual(sqliteIncumbent);
  expect(result.authority).toMatchObject({ mode: "sqlite", releaseRevision: sqliteIncumbent.revision });
  expect(result.authority?.checkpoint).toBeUndefined();
});

test("promotion from SQLite to a legacy release checkpoints rollback mirrors first", async () => {
  const current = { ...release, hotStateBackend: HOT_STATE_BACKEND };
  const candidate = {
    ...release,
    revision: "3".repeat(40),
    container: "viewer-legacy-promotion",
    image: "viewer:legacy-promotion",
    mcpRuntime: {
      source: "managed" as const,
      revision: "3".repeat(40),
      releaseId: "deploy-legacy-candidate",
      artifactDigest: "3".repeat(64),
      stagedAt: "2026-08-06T00:00:00.000Z",
    },
  };
  const result = await runAction({
    action: "promote",
    input: { candidate },
    setupState: (state) => { initializeHotStateFixture(state, current); },
    dockerScript: "#!/bin/sh\nexit 1\n",
  });

  expectAdapterSuccess(result);
  expect(result.target).toEqual(candidate);
  expect(result.authority).toMatchObject({
    mode: "legacy",
    releaseRevision: candidate.revision,
    checkpoint: { revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
  });
});

test("fallback checkpoint reaps one worker past ten seconds and acknowledges its fence epoch", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-sized-checkpoint-"));
  mirrorSandboxes.push(sandbox);
  const preload = path.join(sandbox, "slow-checkpoint.ts");
  const receipt = path.join(sandbox, "checkpoint-worker.jsonl");
  const budgetFile = path.join(sandbox, "checkpoint-budget");
  const releaseFile = path.join(sandbox, "release-checkpoint");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    const receipt = ${JSON.stringify(receipt)};
    const releaseFile = ${JSON.stringify(releaseFile)};
    if (process.argv[1]?.endsWith("/runtime-host-viewer-adapter.ts")) {
      let clockMs = 0;
      Object.defineProperty(performance, "now", { value: () => clockMs });
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (expire, timeoutMs, ...args) => {
        if (!new Error().stack?.includes("runDurabilityWorker")) return schedule(expire, timeoutMs, ...args);
        fs.writeFileSync(${JSON.stringify(budgetFile)}, String(timeoutMs));
        // Advance the fixture clock once the worker reaches its barrier.
        // Only this timer fires from the simulated clock.
        const timer = setInterval(() => {
          if (!fs.existsSync(receipt + ".ready")) return;
          clearInterval(timer);
          clockMs = 11_000;
          if (timeoutMs <= clockMs) expire(...args);
          else fs.writeFileSync(releaseFile, "");
        }, 5);
        return timer;
      };
    }
    if (process.argv[1]?.endsWith("/stateBackup.worker.ts")) {
      const authority = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR, "hot-state-authority.json"), "utf8"));
      fs.appendFileSync(receipt, JSON.stringify({ pid: process.pid, mode: authority.mode, epoch: authority.epoch }) + "\\n");
      fs.writeFileSync(receipt + ".ready", "");
      while (!fs.existsSync(releaseFile)) await Bun.sleep(5);
    }
  `);
  const candidate = { ...sqliteCandidate("3".repeat(40), "deploy-sized-checkpoint"), hotStateBackend: undefined };
  const result = await runAction({
    action: "promote",
    input: { candidate },
    sandbox,
    preserveSandbox: true,
    environment: { BUN_OPTIONS: `--preload=${preload}` },
    setupState: (state) => {
      initializeHotStateFixture(state, sqliteIncumbent);
      for (const [file, bytes] of Object.entries({
        "flows.json": 2_600_000, "pipelines.json": 11_900_000,
        "pipelines-archive.json": 108_157_821, "workflows.json": 1_400,
      })) {
        const mirror = path.join(state, file);
        fs.writeFileSync(mirror, "");
        fs.truncateSync(mirror, bytes);
      }
    },
    dockerScript: "#!/bin/sh\nexit 1\n",
  });

  const workers = fs.readFileSync(receipt, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(workers).toEqual([{ pid: expect.any(Number), mode: "fencing", epoch: 2 }]);
  expect(() => process.kill(workers[0].pid, 0)).toThrow("ESRCH");
  expect(fs.readdirSync(path.join(result.state, "helpers"))).toEqual([]);
  expectAdapterSuccess(result);
  expect(fs.readFileSync(budgetFile, "utf8")).toBe("25000");
  expect(result.target).toEqual(candidate);
  expect(result.authority).toMatchObject({
    mode: "legacy", epoch: workers[0].epoch + 1, releaseRevision: candidate.revision,
    checkpoint: { revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
  });
}, 40_000);

/** A deployed package tree as the successor generation's own image carries it.
    `node_modules` is a symlink so staging copies the link, not 33k files. */
function successorPackage(prefix: string, options: { revision: string; bundle?: string }) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const state = path.join(sandbox, "state");
  const packageRoot = path.join(sandbox, "package");
  const stableRuntime = path.join(sandbox, "llv-mcp-runtime");
  fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.copyFileSync(path.join(root, "bin", "mcp-server.mjs"), path.join(packageRoot, "bin", "mcp-server.mjs"));
  for (const name of mcpLauncherImports(path.join(root, "bin"))) {
    fs.copyFileSync(path.join(root, "bin", name), path.join(packageRoot, "bin", name));
  }
  if (options.bundle === undefined) fs.copyFileSync(path.join(root, "dist", "mcp-server.mjs"), path.join(packageRoot, "dist", "mcp-server.mjs"));
  else fs.writeFileSync(path.join(packageRoot, "dist", "mcp-server.mjs"), options.bundle);
  fs.copyFileSync(path.join(root, "package.json"), path.join(packageRoot, "package.json"));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(packageRoot, "node_modules"), "dir");
  const target = { ...release, revision: options.revision };
  fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(target));
  return { sandbox, state, packageRoot, stableRuntime, target };
}

async function runReconcile(
  fixture: ReturnType<typeof successorPackage>,
  options: {
    revision: string;
    socketPath?: string;
    healthProbeCapability?: string;
    healthProbeAdmissions?: McpHealthProbeAdmissions;
  },
) {
  const admissionChannel = options.healthProbeAdmissions
    ? await createMcpHealthProbeAdmissionChannel()
    : null;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [adapter, "reconcile-mcp-runtime"], {
      cwd: root,
      env: {
        ...process.env,
        LLV_AGENT_REGISTRY_SQLITE: "off",
        LLV_CLAUDE_HOME: path.join(fixture.sandbox, "claude"),
        LLV_CODEX_HOME: path.join(fixture.sandbox, "codex"),
        LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
        LLV_DEPLOYMENT_PACKAGE_ROOT: fixture.packageRoot,
        LLV_MCP_RUNTIME_ROOT: fixture.stableRuntime,
        LLV_RUNTIME_EVENTS: "1",
        ...(options.socketPath ? { LLV_RUNTIME_HOST_SOCKET: options.socketPath } : {}),
        LLV_STATE_DIR: fixture.state,
        LLV_VIEWER_PORT: "1",
      },
      stdio: ["pipe", "pipe", "pipe", admissionChannel?.childFd ?? "ignore"],
    });
  } catch (error) {
    admissionChannel?.close();
    throw error;
  } finally {
    admissionChannel?.closeChildFd();
  }
  const closeHealthAdmission = options.healthProbeAdmissions && admissionChannel
    ? (() => {
        const closeServing = serveMcpHealthProbeAdmissionChannel(
          admissionChannel.channel,
          options.healthProbeAdmissions,
        );
        return () => {
          closeServing();
          admissionChannel.close();
        };
      })()
    : null;
  child.stdin?.write(`${JSON.stringify({
    revision: options.revision,
    ...(options.healthProbeCapability ? { healthProbeCapability: options.healthProbeCapability } : {}),
  })}\n`);
  child.stdin?.end();
  const readStream = async (stream: Readable | null): Promise<string> => {
    let body = "";
    if (!stream) return body;
    for await (const chunk of stream) body += String(chunk);
    return body;
  };
  const [code, stdout, stderr] = await Promise.all([
    new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) => resolve(exitCode ?? 1));
    }),
    readStream(child.stdout),
    readStream(child.stderr),
  ]).finally(() => closeHealthAdmission?.());
  return { code, stdout, stderr };
}

test("the first successor boot publishes and probes the MCP runtime after an old adapter deployment", async () => {
  const revision = "7".repeat(40);
  const fixture = successorPackage("llv-mcp-successor-reconcile-", { revision });
  const socketPath = path.join(fixture.state, "runtime-host.sock");
  const journal = new RuntimeJournal(path.join(fixture.state, "runtime-events.sqlite"));
  const admissions = new McpHealthProbeAdmissions();
  const server = serveRuntimeHost(socketPath, new RuntimeHost(
    journal,
    undefined,
    undefined,
    undefined,
    undefined,
    admissions,
  ));
  await new Promise<void>((resolve) => server.once("listening", resolve));

  try {
    const { code, stdout, stderr } = await runReconcile(fixture, {
      revision,
      socketPath,
      healthProbeCapability: admissions.issue(),
      healthProbeAdmissions: admissions,
    });

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({
      publication: {
        action: "activate",
        revision,
        durable: true,
      },
      health: {
        revision,
        ok: true,
        calls: {
          deploymentStatus: true,
          boardSnapshot: true,
        },
      },
    });
    expect(result.health.tools).toEqual([...MCP_TOOL_NAMES, ...MCP_UPDATE_BRIDGE_TOOL_NAMES].sort());
    const target = JSON.parse(fs.readFileSync(path.join(fixture.state, "viewer-release.json"), "utf8"));
    expect(target).toMatchObject({
      revision,
      mcpRuntime: {
        source: "managed",
        revision,
        artifactDigest: result.publication.artifactDigest,
      },
    });
    expect(fs.readFileSync(path.join(fixture.stableRuntime, "bin", "mcp-server.mjs"), "utf8"))
      .toContain("deployedPackageRoot");

    /* Every later boot of the same generation finds its own runtime already
       published and reconciles nothing. */
    const releases = path.join(fixture.state, "mcp-runtime", "releases");
    const published = fs.readdirSync(releases);
    const reboot = await runReconcile(fixture, {
      revision,
      socketPath,
      healthProbeCapability: admissions.issue(),
      healthProbeAdmissions: admissions,
    });

    expect({ code: reboot.code, stdout: reboot.stdout, stderr: reboot.stderr })
      .toEqual({ code: 0, stdout: "null\n", stderr: "" });
    expect(fs.readdirSync(releases)).toEqual(published);
    expect(JSON.parse(fs.readFileSync(path.join(fixture.state, "viewer-release.json"), "utf8"))).toEqual(target);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    journal.close();
    fs.rmSync(fixture.sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("a failed first-boot MCP probe restores the old release target and retires the staged runtime", async () => {
  const revision = "7".repeat(40);
  const fixture = successorPackage("llv-mcp-successor-rollback-", { revision, bundle: "process.exit(1);\n" });
  // A broken launcher closes the probe transport immediately. A broken bundle
  // behind a healthy launcher reconnects indefinitely, testing a different gate.
  fs.writeFileSync(path.join(fixture.packageRoot, "bin", "mcp-server.mjs"), "process.exit(1);\n");

  try {
    const { code, stderr } = await runReconcile(fixture, { revision });

    expect(code).not.toBe(0);
    expect(stderr.length).toBeGreaterThan(0);
    /* The launcher is installed before the probe, so its presence proves the
       failure came from the health gate and not from an earlier step. */
    expect(fs.existsSync(path.join(fixture.stableRuntime, "bin", "mcp-server.mjs"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(fixture.state, "viewer-release.json"), "utf8"))).toEqual(fixture.target);
    const releases = path.join(fixture.state, "mcp-runtime", "releases");
    expect(fs.existsSync(releases) ? fs.readdirSync(releases) : []).toEqual([]);
  } finally {
    fs.rmSync(fixture.sandbox, { recursive: true, force: true });
  }
}, 20_000);

test.each(["legacy", "verified", "missing", "mismatch"] as const)("candidate build uses the established artifact policy (%s)", async (mode) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-build-adapter-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const template = path.join(sandbox, "template");
  const stableRuntime = path.join(sandbox, "llv-mcp-runtime");
  const runtimeHome = path.join(sandbox, "runtime-home");
  const dockerLog = path.join(sandbox, "docker.log");
  const revision = "7".repeat(40);
  const tree = "8".repeat(40);
  const artifact = passingArtifact();
  artifact.artifact.revision = artifact.artifact.image.revisionLabel = revision;
  artifact.artifact.tree = mode === "mismatch" ? "9".repeat(40) : tree;
  const preload = path.join(sandbox, "fetch.ts");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(template, "bin"), { recursive: true });
  fs.writeFileSync(path.join(template, "bin", "mcp-server.mjs"), "process.stdout.write('dispatcher\\n');\n");
  fs.writeFileSync(path.join(template, "bin", "server-runtime.mjs"), "export const runtime = true;\n");
  fs.writeFileSync(path.join(template, "bin", "appDir.mjs"), "export const appDir = true;\n");
  fs.writeFileSync(path.join(template, "bin", "envAlias.mjs"), "export const envAlias = true;\n");
  fs.writeFileSync(path.join(template, "package.json"), JSON.stringify({
    name: "mcp-build-fixture",
    type: "module",
    scripts: { "build:mcp": "bun build-mcp.ts" },
  }));
  /* #2761: the revision defines the performance gate's stage, so its image is built beside the candidate. */
  fs.writeFileSync(path.join(template, "Dockerfile"), "FROM scratch AS runtime-system\nFROM runtime-system AS candidate-gate\nFROM runtime-system AS local\n");
  fs.writeFileSync(path.join(template, "build-mcp.ts"), `
    import fs from "node:fs";
    fs.mkdirSync("dist", { recursive: true });
    fs.mkdirSync("node_modules/fixture", { recursive: true });
    fs.writeFileSync("dist/mcp-server.mjs", "process.stdout.write('exact-runtime\\\\n');\\\\n");
    fs.writeFileSync("node_modules/fixture/index.js", "export {};\\\\n");
  `);
  const fixtureInstall = Bun.spawnSync({
    cmd: [process.execPath, "install"],
    cwd: template,
    stdout: "ignore",
    stderr: "pipe",
  });
  if (fixtureInstall.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(fixtureInstall.stderr));
  }
  fs.writeFileSync(preload, `
    globalThis.fetch = async (input) => {
      const url = new URL(input);
      if (url.host !== "api.github.com" || !url.pathname.startsWith("/repos/example/project/")) throw new Error("unexpected fixture URL");
      if (url.pathname.endsWith("/check-runs")) return Response.json(${JSON.stringify({ check_runs: mode === "missing" ? [] : [{
        id: 4, name: CANDIDATE_ARTIFACT_CHECK, app: { id: 15368 }, status: "completed", conclusion: "success", head_sha: revision,
        external_id: candidateArtifactExternalId(artifact.producer), output: { text: JSON.stringify(artifact) },
      }] })});
      if (url.pathname.endsWith("/candidate-performance.yml/runs")) return Response.json({ workflow_runs: [] });
      if (url.pathname.endsWith("/attempts/2")) return Response.json(${JSON.stringify({
        id: artifact.producer.runId, run_attempt: artifact.producer.runAttempt, head_branch: "main", head_sha: revision,
        path: artifact.producer.path, event: "push", status: "completed", conclusion: "success",
      })});
      throw new Error("unexpected fixture API route");
    };
  `);
  const git = path.join(bin, "git");
  fs.writeFileSync(git, `#!/bin/sh
set -eu
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--is-bare-repository" ]; then printf 'true\\n'; exit 0; fi
if [ "\${3:-}" = "ls-tree" ]; then
  if [ "$FAKE_ARTIFACT_MODE" != "legacy" ]; then printf 'present\\n'; fi
  exit 0
fi
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--verify" ] && [ "\${5:-}" = "$FAKE_REVISION^{tree}" ]; then printf '%s\\n' "$FAKE_ARTIFACT_TREE"; exit 0; fi
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--verify" ]; then printf '%s\\n' "\${5%%^*}"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "add" ]; then mkdir -p "$6"; cp -R "$FAKE_SOURCE_TEMPLATE/." "$6/"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "remove" ]; then rm -rf "$6"; exit 0; fi
if [ "\${3:-}" = "remote" ] || [ "\${3:-}" = "fetch" ] || [ "\${3:-}" = "cat-file" ]; then exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "prune" ]; then exit 0; fi
exit 1
`, { mode: 0o755 });
  const docker = path.join(bin, "docker");
  fs.writeFileSync(docker, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "compose --project-directory" ]; then printf '%s\\n' "$FAKE_COMPOSE"; exit 0; fi
if [ "$1 $2" = "buildx inspect" ]; then exit 0; fi
if [ "$1 $2" = "build --pull" ]; then exit 0; fi
if [ "$1 $2" = "build --target" ]; then exit 0; fi
if [ "$1 $2" = "container ls" ]; then exit 0; fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
if [ "$1 $2" = "image inspect" ]; then printf '%s %s %s\\n' "$FAKE_IMAGE_ID" "$FAKE_REVISION" "$FAKE_ARTIFACT_TREE"; exit 0; fi
exit 1
`, { mode: 0o755 });
  const child = Bun.spawn([process.execPath, "--preload", preload, adapter, "build-candidate"], {
    cwd: root,
    env: {
      ...process.env,
      HOME: runtimeHome,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_COMPOSE: composeSnapshot(),
      FAKE_ARTIFACT_MODE: mode,
      FAKE_REVISION: revision,
      FAKE_ARTIFACT_TREE: tree,
      FAKE_IMAGE_ID: `sha256:${"a".repeat(64)}`,
      LLV_VIEWER_CANONICAL_REMOTE: "https://github.com/example/project.git",
      FAKE_DOCKER_LOG: dockerLog,
      FAKE_SOURCE_TEMPLATE: template,
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_MCP_RUNTIME_ROOT: stableRuntime,
      LLV_STATE_DIR: state,
      LLV_VIEWER_CANDIDATE_PORT_BASE: "28000",
      LLV_VIEWER_PORT: "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify({ deploymentId: "deploy-mcp-build", revision })}\n`);
  child.stdin.end();
  const code = await child.exited;
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  try {
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    if (mode === "missing" || mode === "mismatch") {
      expect(fs.existsSync(dockerLog)).toBeFalse();
      expect(JSON.parse(stdout)).toMatchObject({ buildRefused: expect.stringContaining(mode === "missing" ? "no artifact evidence" : "the candidate is") });
      return;
    }
    const candidate = JSON.parse(stdout) as {
      artifactEvidence: boolean;
      mcpRuntime: { revision: string; releaseId: string; artifactDigest: string };
    };
    expect(candidate.artifactEvidence).toBe(mode === "verified");
    const candidateReleaseId = candidate.mcpRuntime.releaseId;
    expect(typeof candidateReleaseId).toBe("string");
    expect(candidate.mcpRuntime).toMatchObject({
      revision,
      releaseId: expect.stringMatching(/^[a-z0-9-]+$/),
      artifactDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const releaseRoot = path.join(state, "mcp-runtime", "releases", candidateReleaseId);
    expect(fs.readFileSync(path.join(releaseRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("exact-runtime");
    expect(fs.readFileSync(path.join(stableRuntime, "bin", "mcp-server.mjs"), "utf8")).toContain("deployedPackageRoot");
    expect(fs.existsSync(path.join(state, "deployments", "deploy-mcp-build", "source"))).toBe(false);
    const buildCall = fs.readFileSync(dockerLog, "utf8")
      .split("\n")
      .find((line) => line.startsWith("build --pull"));
    expect(buildCall).toContain(`--build-arg LLV_RUNTIME_HOME=${runtimeHome}`);
    const gateCall = fs.readFileSync(dockerLog, "utf8").split("\n").find((line) => line.startsWith("build --target candidate-gate"));
    if (mode === "legacy") expect(gateCall).toContain(`-t ${(JSON.parse(stdout) as { image: string }).image}-gate`);
    else {
      expect(gateCall).toBeUndefined();
      expect(buildCall).toContain(`--label dev.live-log-viewer.tree=${tree}`);
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 15_000);

test("issue 1045: a Compose key the running deployer cannot apply is refused before the image build, naming the two-deploy path", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-compose-uncovered-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const template = path.join(sandbox, "template");
  const dockerLog = path.join(sandbox, "docker.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
set -eu
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--is-bare-repository" ]; then printf 'true\\n'; exit 0; fi
if [ "\${3:-}" = "rev-parse" ] && [ "\${4:-}" = "--verify" ]; then printf '%s\\n' "\${5%%^*}"; exit 0; fi
if [ "\${3:-}" = "ls-tree" ]; then exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "add" ]; then mkdir -p "$6"; exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "remove" ]; then rm -rf "$6"; exit 0; fi
if [ "\${3:-}" = "remote" ] || [ "\${3:-}" = "fetch" ] || [ "\${3:-}" = "cat-file" ]; then exit 0; fi
if [ "\${3:-}" = "worktree" ] && [ "\${4:-}" = "prune" ]; then exit 0; fi
exit 1
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "compose --project-directory" ]; then printf '%s\\n' "$FAKE_COMPOSE"; exit 0; fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
exit 1
`, { mode: 0o755 });
  // The #1043 shape: the target's docker-compose.yml names a key this
  // deployer's candidate generator does not apply.
  const compose = JSON.parse(composeSnapshot()) as { services: { viewer: Record<string, unknown> } };
  compose.services.viewer.cap_add = ["SYS_PTRACE"];
  const child = Bun.spawn([process.execPath, adapter, "build-candidate"], {
    cwd: root,
    env: {
      ...process.env,
      HOME: path.join(sandbox, "runtime-home"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_COMPOSE: JSON.stringify(compose),
      FAKE_DOCKER_LOG: dockerLog,
      LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1",
      LLV_MCP_RUNTIME_ROOT: path.join(sandbox, "llv-mcp-runtime"),
      LLV_STATE_DIR: state,
      LLV_VIEWER_CANDIDATE_PORT_BASE: "28000",
      LLV_VIEWER_PORT: "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify({ deploymentId: "deploy-uncovered-compose", revision: "7".repeat(40) })}\n`);
  child.stdin.end();
  const code = await child.exited;
  const stderr = await new Response(child.stderr).text();
  try {
    expect(code).toBe(1);
    expect(stderr).toContain("Viewer Compose service has uncovered fields: cap_add; the running deployer cannot apply them to a candidate.");
    expect(stderr).toContain("Compose schema changes ship in two deploys");
    // The host keeps the first 500 characters of a marked adapter failure; the whole refusal has to fit.
    expect(adapterFailureReason(stderr)).toEndWith("(docs/RELEASING.md, \"Compose schema changes ship in two deploys\")");
    const dockerCalls = fs.readFileSync(dockerLog, "utf8").split("\n");
    expect(dockerCalls.some((line) => line.startsWith("build"))).toBe(false);
    expect(fs.existsSync(path.join(state, "deployments", "deploy-uncovered-compose", "source"))).toBe(false);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 15_000);

test("issue 1270: fenced successor cleanup retains its predecessor as the rollback target", async () => {
  const generation = {
    image: "agent-log-viewer:deploy-cleanup",
    revision: "d".repeat(40),
    container: "llv-runtime-host-cleanup",
  };
  const result = await runAction({
    action: "complete-host-handoff",
    input: { generation },
    handoffIntent: {
      ...generation,
      successorContainer: generation.container,
      predecessorId: "runtime-host-predecessor",
      previousRelease: {
        image: "agent-log-viewer:deploy-previous",
        revision: "c".repeat(40),
        container: "runtime-host-predecessor",
        endpoint: "http://127.0.0.1:8898",
        stagedAt: "2026-07-20T09:00:00.000Z",
      },
      successorRelease: {
        ...generation,
        endpoint: "http://127.0.0.1:8898",
        stagedAt: "2026-07-21T09:00:00.000Z",
      },
      recordedAt: "2026-07-21T09:00:00.000Z",
    },
    dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then printf '[{"Id":"successor-id"}]\n'; exit 0; fi
exit 1
`,
  });

  expect(result.code).toBe(0);
  expect(result.dockerCalls).toEqual([
    "container inspect llv-runtime-host-cleanup",
  ]);
  expect(result.handoffIntentExists).toBe(false);
  expect(result.rollbackTarget).toMatchObject({
    version: 1,
    active: { container: "llv-runtime-host-cleanup", revision: "d".repeat(40) },
    previous: { container: "runtime-host-predecessor", revision: "c".repeat(40) },
    predecessorId: "runtime-host-predecessor",
  });
});

test("retention stops the immediate rollback container and removes obsolete releases", async () => {
  const previous = { ...release, container: "viewer-rollback", image: "viewer:rollback" };
  const result = await runAction({
    action: "retain-only",
    input: { releases: [release, previous] },
    dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container ls" ]; then printf '${"a".repeat(64)} viewer-current\n${"b".repeat(64)} viewer-rollback\n${"c".repeat(64)} viewer-obsolete\n'; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then printf 'viewer:obsolete\n'; exit 0; fi
if [ "$1 $2" = "container rm" ]; then exit 0; fi
if [ "$1 $2" = "container stop" ]; then exit 0; fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
exit 1
`,
  });

  expect(result.code).toBe(0);
  expect(result.dockerCalls).toContain("container stop --time 10 viewer-rollback");
  expect(result.dockerCalls).not.toContain("container stop --time 10 viewer-current");
  expect(result.dockerCalls).toContain(`container rm -f ${"c".repeat(64)}`);
});

test.each(["exited", "running", "replaced", "changed-id", "changed-after-list"] as const)("retention checks the managed rollback container before stopping it (%s)", async state => {
  const id = "d".repeat(64);
  const original = "b".repeat(64);
  const previous = { ...release, hotStateBackend: HOT_STATE_BACKEND, container: "viewer-rollback", image: "viewer:rollback",
    artifactEvidence: state === "changed-id" };
  const inspection = { id, revision: previous.revision, managed: "1", startedAt: "2026-01-01T00:00:00Z",
    image: state === "replaced" ? "viewer:other" : previous.image, status: state === "exited" ? "exited" : "running" };
  const result = await runAction({
    action: "retain-only", input: { releases: [release, previous] },
    setupState: directory => {
      fs.writeFileSync(path.join(directory, "viewer-release.json"), JSON.stringify(release));
      if (previous.artifactEvidence) {
        const store = path.join(directory, "deployments", "artifact-evidence");
        fs.mkdirSync(store, { recursive: true });
        fs.writeFileSync(path.join(store, artifactKey(previous.container) + ".json"), JSON.stringify({ containerId: original }));
      }
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${state === "changed-after-list" ? original : id} viewer-rollback" ;;
  "container inspect")
    if [ -e "$FAKE_DOCKER_LOG.stopped" ]; then echo '${JSON.stringify({ ...inspection, status: "exited" })}';
    else echo '${JSON.stringify(inspection)}'; fi ;;
  "container stop") touch "$FAKE_DOCKER_LOG.stopped" ;;
  *) exit 1 ;;
esac
`,
  });
  expect(result.code).toBe(state === "exited" || state === "running" ? 0 : 1);
  expect(result.dockerCalls.filter(call => call.startsWith("container stop"))).toEqual(
    state === "running" ? [`container stop -t 10 ${id}`] : [],
  );
});

test.each(["in time", "expired"])("retention replays only the observation after a lost Docker response (%s)", async timing => {
  const expired = timing === "expired";
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "retained-stop-"));
  mirrorSandboxes.push(sandbox);
  const id = "d".repeat(64);
  const previous = { ...release, hotStateBackend: HOT_STATE_BACKEND, container: "viewer-rollback", image: "viewer:rollback" };
  const inspection = { id, revision: previous.revision, managed: "1", startedAt: "2026-01-01T00:00:00Z", image: previous.image };
  const clock = path.join(sandbox, "clock.ts");
  fs.writeFileSync(clock, `
    import fs from "node:fs";
    Date.now = () => Number(process.env.FIXTURE_NOW);
    const sleep = Bun.sleep;
    Bun.sleep = async ms => {
      if (fs.existsSync(process.env.FAKE_DOCKER_LOG + ".observed")) throw new Error("adapter interrupted during inspection");
      await sleep(ms);
    };
  `);
  const start = 1_800_000_000_000;
  const run = (now: number) => runAction({
    sandbox, preserveSandbox: true, action: "retain-only", input: { releases: [release, previous] },
    environment: { BUN_OPTIONS: `--preload=${clock}`, FIXTURE_NOW: String(now) },
    setupState: state => fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(release)),
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${id} viewer-rollback" ;;
  "container inspect")
    if [ "$4" = "{{.Id}} {{.State.Status}}" ]; then
      touch "$FAKE_DOCKER_LOG.observed"
      echo "${id} running"; exit 0
    fi
    if [ -e "$FAKE_DOCKER_LOG.done" ]; then echo '${JSON.stringify({ ...inspection, status: "exited" })}';
    else echo '${JSON.stringify({ ...inspection, status: "running" })}'; fi ;;
  "container stop") echo 'error during connect: Post: unexpected EOF' >&2; exit 1 ;;
  "container wait")
    if [ ! -e "$FAKE_DOCKER_LOG.first" ]; then touch "$FAKE_DOCKER_LOG.first"; exit 1; fi
    touch "$FAKE_DOCKER_LOG.done"; echo 137 ;;
  *) exit 1 ;;
esac
`,
  });
  const initial = await run(start);
  expect(initial.code).toBe(1);
  expect(initial.stderr).toContain("adapter interrupted during inspection");
  const file = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(release.container) + ".promote-stop.json");
  const saved = fs.readFileSync(file, "utf8");
  expect(JSON.parse(saved)).toMatchObject({ id, refused: false, deadlineMs: start + 30_000 });
  const retry = await run(start + (expired ? 30_000 : 12_000));
  if (expired) {
    expect(retry.code).toBe(1);
    expect(retry.stderr).toContain("timed out waiting for Docker");
    expect(retry.dockerCalls.filter(call => /^container (stop|wait) /.test(call))).toEqual([
      `container stop -t 10 ${id}`, `container wait ${id}`,
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe(saved);
    return;
  }
  expectAdapterSuccess(retry);
  expect(retry.dockerCalls.filter(call => /^container (stop|wait) /.test(call))).toEqual([
    `container stop -t 10 ${id}`, `container wait ${id}`, `container wait ${id}`,
  ]);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ id, refused: false, exitConfirmed: true, deadlineMs: start + 30_000 });
});

test.each(["confirmed", "uncertain", "renamed", "renamed-inventory", "wrong-image", "no-snapshot"] as const)(
  "retention checks that an absent managed standby can be recreated (%s)", async scenario => {
    const id = "d".repeat(64);
    const image = "sha256:" + "a".repeat(64);
    const previous = { ...release, container: "viewer-previous", hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
    const result = await runAction({
      action: "retain-only", input: { releases: [release, previous] },
      snapshots: scenario === "no-snapshot" ? [] : [previous.container],
      setupState: directory => {
        const store = path.join(directory, "deployments", "artifact-evidence");
        fs.mkdirSync(store, { recursive: true });
        fs.writeFileSync(path.join(store, artifactKey(previous.container) + ".json"), JSON.stringify({ candidateImage: image, containerId: id }));
        fs.writeFileSync(path.join(store, artifactKey(release.container) + ".promote-stop.json"), JSON.stringify({
          id, refused: false, deadlineMs: Date.now() - 1, ...(scenario === "uncertain" ? {} : { exitConfirmed: true }),
        }));
      },
      dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") if [ "${scenario}" = "renamed-inventory" ]; then echo "${id} renamed-standby"; fi; exit 0 ;;
  "container inspect")
    for last do :; done
    if [ "$last" = "${id}" ] && [ "${scenario.startsWith("renamed")}" = "true" ]; then echo 'viewer:test'; exit 0; fi
    echo "No such container: $last" >&2; exit 1 ;;
  "container rm"|"image rm") exit 0 ;;
  "image inspect") echo "${scenario === "wrong-image" ? "sha256:" + "b".repeat(64) : image}" ;;
  *) exit 1 ;;
esac
`,
    });
    expect(result.code).toBe(scenario === "confirmed" ? 0 : 1);
    expect(result.dockerCalls.some(line => /^container (stop|rm|wait) /.test(line))).toBeFalse();
  },
);

test("managed retention reserves the host deadline after delayed removal and standby stop", async () => {
  const { releaseBuilderName, viewerCandidateContainerName } = await import("../src/runtime-host/deploymentArtifacts");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "retention-window-"));
  mirrorSandboxes.push(sandbox);
  const state = path.join(sandbox, "state");
  const clock = path.join(sandbox, "clock.ts");
  const budget = path.join(sandbox, "budget");
  const current = { ...release, container: viewerCandidateContainerName("current") };
  const previous = { ...release, container: "viewer-previous", image: "viewer:previous", hotStateBackend: HOT_STATE_BACKEND };
  const id = "d".repeat(64);
  const observed = { id, image: previous.image, managed: "1", revision: previous.revision, startedAt: "2026-01-01T00:00:00Z" };
  // This adapter owns its clock. Obsolete removal settles at 25s,
  // a stop at 38s. Cache pruning would need 23s of the 60s host window.
  fs.writeFileSync(clock, `
    import fs from "node:fs";
    let elapsed = 0, pruning = false;
    const spawn = Bun.spawn.bind(Bun), schedule = globalThis.setTimeout;
    Object.defineProperty(performance, "now", { value: () => elapsed });
    Bun.spawn = (argv, options) => {
      const child = spawn(argv, options);
      if (Array.isArray(argv) && argv.includes("container")) {
        if (argv.includes("rm")) child.exited.then(() => { elapsed = 25000; });
        if (argv.includes("stop")) child.exited.then(() => { elapsed = 38000; });
      }
      if (Array.isArray(argv) && argv.includes("prune")) pruning = true;
      return child;
    };
    globalThis.setTimeout = (expire, ms, ...args) => {
      if (!pruning) return schedule(expire, ms, ...args);
      pruning = false;
      fs.writeFileSync(${JSON.stringify(budget)}, JSON.stringify({ elapsed, ms }));
      return schedule(expire, 0, ...args);
    };
  `);
  const result = await runAction({
    sandbox, preserveSandbox: true, action: "retain-only", input: { releases: [current, previous] },
    environment: { BUN_OPTIONS: `--preload=${clock}`, LLV_DEPLOYMENT_ADAPTER_ACTION_DEADLINE_MS: "60000" },
    setupState: () => {
      fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(current));
      fs.mkdirSync(path.join(state, "deployments", "current"));
      fs.writeFileSync(path.join(state, "deployments/current/docker-build.json"),
        JSON.stringify({ image: current.image, builder: releaseBuilderName(state), startedAt: Date.now() - 120_000 }));
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${"c".repeat(64)} viewer-obsolete"; echo "${id} viewer-previous" ;;
  "container inspect")
    if [ "$4" = "{{.Config.Image}}" ]; then echo viewer:obsolete
    elif [ -e "$FAKE_DOCKER_LOG.stopped" ]; then echo '${JSON.stringify({ ...observed, status: "exited" })}'
    else echo '${JSON.stringify({ ...observed, status: "running" })}'; fi ;;
  "container stop") touch "$FAKE_DOCKER_LOG.stopped" ;;
  "container rm"|"image rm") exit 0 ;;
  "buildx prune") exec sleep 60 ;;
  *) exit 1 ;;
esac
`,
  });
  expect(result.code).toBe(0);
  expect(result.dockerCalls.filter(line => line.startsWith("container stop"))).toEqual([`container stop -t 10 ${id}`]);
  expect(JSON.parse(fs.readFileSync(budget, "utf8"))).toEqual({ elapsed: 38_000, ms: 17_000 });
  expect(JSON.parse(fs.readFileSync(path.join(state, "deployments/docker-retention.json"), "utf8")).state).toBe("incomplete");
  expect(result.stderr).toContain("Docker retention incomplete");
}, 15_000);

test("managed retention prunes the install builder at the successful build cutoff and protects both release IDs", async () => {
  const { releaseBuilderName, viewerCandidateContainerName, viewerCandidateImageName } = await import("../src/runtime-host/deploymentArtifacts");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "managed-release-retention-"));
  const state = path.join(sandbox, "state");
  const make = (key: string, revision: string) => {
    const container = viewerCandidateContainerName(key);
    return { ...release, revision, container, image: viewerCandidateImageName(revision, container) };
  };
  const current = make("current", "a".repeat(40)), rollback = make("previous", "b".repeat(40));
  const old = make("obsolete", "c".repeat(40)), foreign = make("foreign", "d".repeat(40));
  const builder = releaseBuilderName(state), id = (char: string) => "sha256:" + char.repeat(64);
  const result = await runAction({ action: "retain-only", sandbox, input: { releases: [current, rollback] },
    environment: { LLV_RELEASE_BUILD_CACHE_BYTES: "1024" },
    setupState: () => {
      for (const key of ["current", "previous", "obsolete"]) fs.mkdirSync(path.join(state, "deployments", key));
      fs.writeFileSync(path.join(state, "deployments/current/docker-build.json"),
        JSON.stringify({ image: current.image, builder, startedAt: Date.now() - 120_000 }));
    },
    dockerScript: `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls"|"container inspect"|"container stop"|"buildx prune"|"image rm") exit 0 ;;
  "image inspect") printf '%s\\n' '${id("a")}' '${id("b")}' ;;
  "image ls") printf '%s\\n' '${id("a")} ${current.image}' '${id("b")} ${rollback.image}' '${id("b")} ${old.image}-gate' '${id("c")} ${old.image}' '${id("d")} ${foreign.image}' ;;
  *) exit 1 ;;
esac
` });
  expectAdapterSuccess(result);
  expect(result.dockerCalls.filter(call => call.startsWith("image rm"))).toEqual([`image rm ${old.image}`]);
  expect(result.dockerCalls).toContain(`image ls --no-trunc --filter before=${current.image} --format {{.ID}} {{.Repository}}:{{.Tag}}`);
  const prune = result.dockerCalls.find(call => call.startsWith("buildx prune"));
  expect(prune).toContain(`--builder ${builder} --force --all --filter until=`);
  expect(Number(/until=(\d+)s/.exec(prune!)![1])).toBeGreaterThanOrEqual(120);
  expect(prune).toEndWith("--max-used-space 1024");
});

test("a candidate that dies before readiness carries its container's own account into the evidence", async () => {
  const candidate = { ...release, container: "viewer-candidate" };
  const result = await runAction({
    action: "verify-candidate",
    input: { candidate },
    dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'exited\n'; exit 0; fi
if [ "$1" = "logs" ]; then
  printf 'Error: Cannot find module next/dist/server\n'
  printf 'viewer exited with code 1\n' >&2
  exit 0
fi
exit 1
`,
  });

  expectAdapterSuccess(result);
  expect(result.dockerCalls).toContain("logs --tail 40 viewer-candidate");
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    detail: "candidate container exited before readiness",
    /* stdout first, then stderr: a container that dies mid-boot writes to both,
       and each half carries a piece of the reason. */
    containerLog: ["Error: Cannot find module next/dist/server", "viewer exited with code 1"],
  });
});

test("a container that will not give up its log leaves the gate's own report intact", async () => {
  const candidate = { ...release, container: "viewer-candidate" };
  const result = await runAction({
    action: "verify-candidate",
    input: { candidate },
    dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'exited\n'; exit 0; fi
if [ "$1" = "logs" ]; then exit 12; fi
exit 1
`,
  });

  expectAdapterSuccess(result);
  expect(result.dockerCalls).toContain("logs --tail 40 viewer-candidate");
  const evidence = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(evidence.detail).toBe("candidate container exited before readiness");
  expect(evidence).not.toHaveProperty("containerLog");
});

const provisioningReceipt = {
  workerEntry: ".next/server/provision-toolchain-worker.js",
  runtime: "bun-container",
  readyFrame: true,
  graph: "a".repeat(64),
};
const provisioningLine = (fields = {}) => `provisioning-release ${JSON.stringify({ ...provisioningReceipt, ...fields })}`;
const provisioningCases = [
  { name: "nonzero exit", code: 23,
    stdout: ["discarded stdout", ...Array(10).fill("earlier line"), provisioningLine(), `long stdout ${"x".repeat(2000)}`, "last stdout"].join("\n"),
    stderr: ["discarded stderr", ...Array(10).fill("earlier line"), `long stderr ${"y".repeat(2000)}`,
      `last stderr ${["registry-fixture", "invalid"].join(".")} ENOTFOUND cachebox getaddrinfo EAI_AGAIN privatehost /home/fixture owner/private cache /root/fixture owner/private cache`].join("\n"),
    expected: ["exited with code 23", "stdout:", "stderr:", "long stdout", "last stdout", "long stderr", "last stderr", "ENOTFOUND [redacted-host]", "EAI_AGAIN [redacted-host]", "[redacted-path]"] },
  { name: "timeout", stdout: "started receiving receipt", stderr: "still waiting",
    expected: ["timed out after 100s", "stdout:", "started receiving receipt", "stderr:", "still waiting"] },
  { name: "timeout exit zero without receipt", stdout: "descendant holds the output pipe", code: 0,
    expected: ["timed out after 100s", "missing the provisioning-release report line"] },
  { name: "timeout exit zero with valid receipt", stdout: provisioningLine(), code: 0, expected: [] },
  { name: "missing report", stdout: "stdout without a receipt", stderr: provisioningLine(),
    expected: ["missing the provisioning-release report line", "stdout without a receipt"] },
  { name: "workerEntry mismatch", stdout: provisioningLine({ workerEntry: "wrong-worker.js" }),
    expected: ['workerEntry expected ".next/server/provision-toolchain-worker.js", got "wrong-worker.js"'] },
  { name: "runtime mismatch", stdout: `${provisioningLine()}\n${provisioningLine({ runtime: "bun-container " })}`,
    expected: ['runtime expected "bun-container", got "bun-container "'] },
  { name: "runtime mismatch preserves significant spaces", stdout: provisioningLine({ runtime: "bun  container" }),
    expected: ['runtime expected "bun-container", got "bun  container"'] },
  { name: "readyFrame mismatch", stdout: provisioningLine({ readyFrame: false }),
    expected: ["readyFrame expected true, got false"] },
  { name: "graph mismatch", stdout: provisioningLine({ graph: `bad digest ${"z".repeat(2000)}` }),
    expected: ['graph expected 64 lowercase hexadecimal characters, got "bad digest'] },
  { name: "structured graph mismatch", stdout: provisioningLine({ graph: { actual: "bad digest", nested: [1, true] } }),
    expected: ['graph expected 64 lowercase hexadecimal characters, got {"actual":"bad digest","nested":[1,true]}'] },
  { name: "structured graph mismatch redacts path and preserves JSON", stdout: provisioningLine({ graph: { path: '/home/fixture owner/cache/quoted\\"name', extra: "  keep spaces  " } }),
    expected: ['graph expected 64 lowercase hexadecimal characters, got {"path":"[redacted-path]","extra":"  keep spaces  "}'] },
  { name: "structured mismatch redacts DNS strings before JSON serialization", stdout: provisioningLine({ graph: { error: "getaddrinfo EAI_AGAIN privatehost" } }),
    expected: ['graph expected 64 lowercase hexadecimal characters, got {"error":"getaddrinfo EAI_AGAIN [redacted-host]"}'] },
  { name: "invalid JSON", stdout: 'provisioning-release {"workerEntry":',
    expected: ["invalid provisioning-release report", "JSON"] },
  { name: "null report", stdout: "provisioning-release null",
    expected: ["invalid provisioning-release report", "null"] },
  { name: "command exception", expected: ["could not run", "fixture could not launch the command"] },
  { name: "valid last report", stdout: `provisioning-release null\n${provisioningLine()}\nfinished`, expected: [] },
] satisfies Array<{ name: string; stdout?: string; stderr?: string; code?: number; expected: string[] }>;

test.each(provisioningCases)("candidate provisioning reports $name", async ({ name, stdout = "", stderr = "", code = 0, expected }) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provisioning-adapter-"));
  mirrorSandboxes.push(sandbox);
  const mcp = path.join(sandbox, "mcp");
  fs.mkdirSync(path.join(mcp, "bin"), { recursive: true });
  fs.writeFileSync(path.join(mcp, "bin", "mcp-server.mjs"), `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : method === "tools/list"
          ? { tools: ["deployment_status", "board_snapshot"].map(name => ({ name, inputSchema: { type: "object" } })) }
          : { content: [], structuredContent: { ok: true } };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
  `);
  const ready = path.join(sandbox, "timeout-ready");
  const timeoutFired = path.join(sandbox, "timeout-fired");
  const preload = path.join(sandbox, "provisioning-preload.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    if (process.argv[1]?.endsWith("/runtime-host-viewer-adapter.ts")) {
      const fault = ${JSON.stringify(name)};
      if (fault === "command exception") {
        const spawn = Bun.spawn;
        Bun.spawn = (argv, options) => {
          if (Array.isArray(argv) && argv.at(-1) === "scripts/verify-provisioning-release.mjs") {
            throw new Error("fixture could not launch the command");
          }
          return spawn(argv, options);
        };
      }
      if (fault.startsWith("timeout")) {
        const schedule = setTimeout;
        globalThis.setTimeout = (expire, delay) => {
          if (delay !== 100_000) return schedule(expire, delay);
          const timer = setInterval(() => {
            if (!fs.existsSync(${JSON.stringify(ready)})) return;
            clearInterval(timer);
            fs.writeFileSync(${JSON.stringify(timeoutFired)}, "fired");
            expire();
          }, 5);
          return timer;
        };
      }
    }
  `);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/api/runtime/deployments/capabilities/v1")
      return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true });
    return new Response('<script src="/_next/static/app.js"></script>');
  } });
  const candidate = { ...release, endpoint: server.url.origin, artifactEvidence: true, mcpRuntime: {
    source: "managed" as const, revision: release.revision, releaseId: "provisioning-fixture",
    artifactDigest: "b".repeat(64), stagedAt: "2026-01-01T00:00:00Z",
  } };
  const count = { windowMs: 15_000, polls: 30, answered: 30, abandoned: 15 };
  const hostReport = RUNTIME_HOST_REHEARSAL_REPORT_PREFIX + JSON.stringify({
    checkedAt: "2026-01-01T00:00:00Z", runtime: "bun-container", ok: true,
    succession: { predecessorReadyMs: 100, successorTookOverMs: 200, completed: true },
    listener: count, socket: count,
  });
  const verifyCandidate = async (input: Record<string, unknown>) => {
    const result = await runAction({
      action: "verify-candidate", input, sandbox, preserveSandbox: true, snapshots: [candidate.container],
      environment: { BUN_OPTIONS: `--preload=${preload}`, LLV_MCP_RUNTIME_ROOT: mcp,
        FIXTURE_STDOUT: stdout, FIXTURE_STDERR: stderr, FIXTURE_READY: ready },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\\n'; exit 0; fi
case "$*" in
  *hostRehearsalRun.ts) printf '%s\\n' '${hostReport}' ;;
  *verify-provisioning-release.mjs)
    printf '%s\\n' "$FIXTURE_STDOUT"
    printf '%s\\n' "$FIXTURE_STDERR" >&2
    ${name === "timeout exit zero without receipt" || name === "timeout exit zero with valid receipt"
    ? 'sleep 10 & : > "$FIXTURE_READY"; exit 0' : name === "timeout" ? ': > "$FIXTURE_READY"; exec sleep 10' : `exit ${code}`} ;;
  *) exit 1 ;;
esac
`,
    });
    expectAdapterSuccess(result);
    expect(result.stdout).not.toContain("cachebox");
    expect(result.stdout).not.toContain("/home/fixture owner/private cache");
    if (name.startsWith("timeout exit zero")) expect(fs.existsSync(timeoutFired)).toBe(true);
    return JSON.parse(result.stdout);
  };
  try {
    if (expected.length === 0) {
      const evidence = await verifyCandidate({ candidate });
      expect(evidence).toMatchObject({
        provisioning: { ok: true, workerEntry: provisioningReceipt.workerEntry, runtime: "bun-container", readyFrame: true },
        detail: expect.stringContaining("the saved envelope is missing"),
      });
      return;
    }
    const adapter = new HostCommandViewerDeploymentAdapter(async (action, input) => {
      if (action === "resolve-revision") return { revision: candidate.revision };
      if (action === "build-candidate") return candidate;
      if (action === "start-candidate" || action === "retire") return null;
      if (action === "verify-candidate") return verifyCandidate(input);
      throw new Error(`unexpected action ${action}`);
    });
    const journalFile = path.join(sandbox, "runtime.sqlite");
    const journal = new RuntimeJournal(journalFile);
    let deploymentId: string;
    try {
      const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 10, startIdentity: "10:1" }, { log: () => {} });
      const receipt = await coordinator.requestViewerDeployment({ revision: candidate.revision, idempotencyKey: "provisioning-fixture" });
      deploymentId = receipt.deploymentId;
      await coordinator.waitForDeployment(deploymentId);
    } finally { journal.close(); }
    const reader = new RuntimeJournal(journalFile);
    try {
      const record = reader.viewerDeployment(deploymentId);
      const detail = record?.error ?? "";
      expect(record).toMatchObject({ phase: "failed", terminal: true, error: detail,
        health: [{ ok: false, detail, localChecks: { readiness: { ok: false, detail } } }] });
      if (name === "timeout exit zero without receipt")
        expect(detail).toStartWith("candidate provisioning rehearsal: timed out after 100s |");
      for (const fragment of expected) expect(detail).toContain(fragment);
      expect(detail.length).toBeLessThan(1000);
      for (const privateText of ["discarded stdout", "discarded stderr", "registry-fixture.invalid", "fixture owner", "cachebox", "privatehost", "/home/fixture owner", "/root/fixture owner"])
        expect(detail).not.toContain(privateText);
    } finally { reader.close(); }
  } finally {
    await server.stop(true);
  }
});

test("rollback forensics reads the candidate's last 200 lines before retirement", async () => {
  const candidate = { ...release, container: "viewer-candidate" };
  const result = await runAction({
    action: "candidate-log",
    input: { candidate },
    dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "logs" ]; then
  i=1
  while [ "$i" -le 230 ]; do printf 'line-%s\n' "$i"; i=$((i + 1)); done
  exit 0
fi
exit 1
`,
  });
  expectAdapterSuccess(result);
  expect(result.dockerCalls).toContain("logs --tail 200 viewer-candidate");
  const lines = JSON.parse(result.stdout) as string[];
  expect(lines).toHaveLength(200);
  expect(lines[0]).toBe("line-31");
  expect(lines.at(-1)).toBe("line-230");
});

test("rollback starts and health-checks the standby before publishing it", async () => {
  let probes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      probes += 1;
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json(
          { capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", releaseReady: true },
          { headers: { connection: "close" } },
        );
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true", { headers: { connection: "close" } });
      return new Response('<script src="/_next/static/app.js"></script>', {
        headers: { connection: "close", "content-type": "text/html" },
      });
    },
  });
  const previous = {
    ...release,
    container: "viewer-rollback",
    image: "viewer:rollback",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  const previousMcpRuntime = {
    source: "legacy",
    revision: "8".repeat(40),
    releaseId: null,
    artifactDigest: "8".repeat(64),
    stagedAt: null,
  };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate: release, previousMcpRuntime },
      snapshots: [previous.container],
      setupState: state => {
        fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify(release));
        publishHotStateAuthority(state, "legacy", release.revision);
      },
      dockerScript: `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then
  grep -q '"container":"viewer-current"' "$LLV_STATE_DIR/viewer-release.json"
  printf 'running\n'
  exit 0
fi
if [ "$1" = "start" ]; then
  grep -q '"container":"viewer-current"' "$LLV_STATE_DIR/viewer-release.json"
  exit 0
fi
exit 1
`,
    });

    expectAdapterSuccess(result);
    expect(result.dockerCalls).toContain("start viewer-rollback");
    expect(probes).toBeGreaterThanOrEqual(3);
    expect(result.target).toEqual(previous);
    expect(JSON.parse(result.stdout)).toEqual({
      action: "restore",
      ...previousMcpRuntime,
      publishedAt: expect.any(String),
      durable: true,
    });
  } finally {
    server.stop(true);
  }
});

test.each([
  "fresh", "failed-next", "failed-prepare", "failed-preload", "failed-bare", "outgoing-fenced",
  "healthy-with-fence-log", "fence-log-with-503", "unrelated-500", "changed-fence-during-http", "pending-promotion-stop",
  "changed-fence", "changed-target", "changed-container", "changed-generation",
  "recreate", "recreate-lost", "recreate-interrupted", "recreate-unrelated",
  "recreate-confirmed", "recreate-confirmed-interrupted", "recreate-unconfirmed", "recreate-failed",
  "recreate-failed-inspection",
  "changed-fence-during-inspect", "changed-target-during-reinspect", "changed-fence-during-restart", "logs-unavailable", "unverifiable",
] as const)(
  "rollback handles an incumbent with %s startup evidence", async (scenario) => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-fenced-incumbent-"));
    mirrorSandboxes.push(sandbox);
    const state = path.join(sandbox, "state");
    const bootFile = path.join(state, "incumbent-boot.json");
    const fixture = path.join(sandbox, "docker.fixture.ts");
    const id = "b".repeat(64);
    const bootFailure = "hot-state cutover cannot replace an active rollback fence";
    const server = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch(request) {
      const boot = fs.existsSync(bootFile) ? JSON.parse(fs.readFileSync(bootFile, "utf8")) : null;
      const pathname = new URL(request.url).pathname;
      if (!boot?.ready && scenario !== "healthy-with-fence-log") {
        if (scenario === "changed-fence-during-http" && pathname === "/" && readHotStateAuthority(state)?.mode === "sqlite") {
          publishHotStateAuthority(state, "fencing", sqliteIncumbent.revision);
        }
        const status = scenario === "fence-log-with-503" ? 503 : 500;
        return new Response(scenario === "unrelated-500" ? "Internal Server Error" : bootFailure, { status });
      }
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true });
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
      return new Response('<script src="/_next/static/app.js"></script>');
    } });
    try {
      const recreate = scenario.startsWith("recreate");
      const previous = { ...sqliteIncumbent, endpoint: server.url.origin, ...(recreate ? { artifactEvidence: true } : {}) };
      const candidate = sqliteCandidate("3".repeat(40), "deploy-fenced-incumbent");
      const proof = path.join(state, "deployments", "artifact-evidence", artifactKey(previous.container));
      const promotionStop = path.join(path.dirname(proof), artifactKey(candidate.container) + ".promote-stop.json");
      const imageId = "sha256:" + "d".repeat(64);
      fs.writeFileSync(fixture, `
        import fs from "node:fs";
        const [action, subcommand, ...args] = process.argv.slice(2);
        const state = process.env.LLV_STATE_DIR;
        const file = state + "/incumbent-boot.json";
        const authorityFile = state + "/hot-state-authority.json";
        const targetFile = state + "/viewer-release.json";
        const previous = ${JSON.stringify(previous)};
        const id = ${JSON.stringify(id)};
        const scenario = ${JSON.stringify(scenario)};
        const failure = ${JSON.stringify(bootFailure)};
        const authority = JSON.parse(fs.readFileSync(authorityFile, "utf8"));
        const target = JSON.parse(fs.readFileSync(targetFile, "utf8"));
        const boot = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
        const generations = ["0001-01-01T00:00:00Z", "2026-01-01T00:00:00.000000001Z", "2026-01-01T00:00:00.000000002Z"];
        const identity = { id, image: previous.image, revision: previous.revision, managed: "1",
          status: boot ? (scenario === "recreate-failed" ? "created" : "running") : "exited", startedAt: generations[boot?.number ?? 0] };
        if (process.env.FAKE_DOCKER_LOG) fs.appendFileSync(process.env.FAKE_DOCKER_LOG, process.argv.slice(2).join(" ") + "\\n");
        if (scenario.startsWith("recreate") && action === "run") {
          const argv = [subcommand, ...args];
          const flag = argv.indexOf("--cidfile");
          if (flag !== -1) fs.writeFileSync(argv[flag + 1], id);
          fs.writeFileSync(file, JSON.stringify({ ready: true, number: 1 }));
          if (scenario.startsWith("recreate-failed")) { console.error("Docker could not start the standby because the mount failed"); process.exit(1); }
          if (scenario === "recreate-lost") { console.error("unexpected EOF"); process.exit(1); }
          console.log(id);
        } else if (scenario.startsWith("recreate") && action === "image" && subcommand === "inspect") {
          console.log(${JSON.stringify(imageId)});
        } else if (action === "seed" || action === "start" || action === "restart") {
          if (action !== "seed") {
            fs.appendFileSync(state + "/docker-start.jsonl", JSON.stringify({
              action, container: [subcommand, ...args].at(-1), authority: authority.mode, epoch: authority.epoch,
              revision: authority.releaseRevision, target: target.revision,
            }) + "\\n");
          }
          if (action === "restart" && ![subcommand, ...args].includes(id)) process.exit(1);
          if (action === "start" && boot) process.exit(0);
          const ready = scenario === "outgoing-fenced" || (authority.mode === "sqlite"
            && authority.releaseRevision === previous.revision && target.revision === previous.revision);
          fs.writeFileSync(file, JSON.stringify({ ready, number: (boot?.number ?? 0) + 1 }));
          if (scenario === "changed-fence-during-restart" && action === "restart") changeFence();
        } else if (action === "container" && subcommand === "wait" && scenario === "pending-promotion-stop") {
          if (args[0] !== id || authority.mode !== "fencing") process.exit(1);
          fs.unlinkSync(file);
          console.log("137");
        } else if (action === "container" && subcommand === "inspect") {
          if (scenario.startsWith("recreate")) {
            if (!boot || args.at(-1) === "a".repeat(64)) { console.error("No such container: " + args.at(-1)); process.exit(1); }
            if (scenario === "recreate-failed-inspection") { console.error("Docker is unavailable"); process.exit(1); }
            if (args[1] === "{{.Image}}") { console.log(${JSON.stringify(imageId)}); process.exit(0); }
          }
          if (args[0] !== "--format") process.exit(0);
          if (scenario === "unverifiable") { console.log("{}"); process.exit(0); }
          if (scenario === "changed-fence-during-inspect") changeFence();
          if (fs.existsSync(state + "/logs-read")) {
            if (scenario === "changed-container") identity.id = "e".repeat(64);
            if (scenario === "changed-generation") identity.startedAt = generations[2];
            if (scenario === "changed-target-during-reinspect") changeTarget();
          }
          console.log(JSON.stringify(identity));
        } else if (action === "inspect") {
          console.log(identity.status);
        } else if (action === "logs" || (action === "container" && subcommand === "logs")) {
          const argv = [subcommand, ...args];
          if (!argv.includes(id) || argv[argv.indexOf("--since") + 1] !== identity.startedAt) process.exit(1);
          if (scenario === "logs-unavailable") process.exit(1);
          fs.writeFileSync(state + "/logs-read", "");
          if (scenario === "changed-fence") changeFence();
          if (scenario === "changed-target") changeTarget();
          if (!boot?.ready) {
            const wrapped = "Error: An error occurred while loading instrumentation hook: " + failure;
            const line = {
              "failed-prepare": "Failed to prepare server " + wrapped,
              "failed-preload": "⨯ Failed to preload entries: " + wrapped,
              "failed-bare": failure,
              "unrelated-500": "Error: unrelated startup failure",
            }[scenario] ?? wrapped;
            console.error(line + "\\n    at async registerInstrumentation (instrumentation-globals.external.js:143:27)");
          }
        } else process.exit(1);
        function changeFence() {
          fs.writeFileSync(authorityFile, JSON.stringify({ ...authority, mode: "fencing", epoch: authority.epoch + 1 }));
        }
        function changeTarget() {
          fs.writeFileSync(targetFile, JSON.stringify({ ...target, container: "other-viewer" }));
        }
      `);
      const options = {
        action: "rollback" as const,
        input: { previous, candidate, previousMcpRuntime: {
          source: "legacy", revision: previous.revision, releaseId: null, artifactDigest: "a".repeat(64), stagedAt: null,
        } },
        sandbox, preserveSandbox: true,
        snapshots: [previous.container],
        environment: { LLV_ROLLBACK_READINESS_TIMEOUT_MS: "1500" },
        dockerScript: `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
      };
      const alreadyFailed = scenario !== "fresh" && scenario !== "outgoing-fenced" && !recreate;
      const result = await runAction({ ...options, setupState: (directory) => {
        const outgoing = scenario === "outgoing-fenced" ? candidate : previous;
        initializeHotStateFixture(directory, outgoing);
        publishHotStateAuthority(directory, "fencing", outgoing.revision, {
          ...(scenario === "pending-promotion-stop" || scenario.includes("confirmed")
            ? { activationOwner: { pid: 2_147_483_647, startIdentity: "2147483647:1" } } : {}),
          checkpoint: { acknowledgedAt: "2026-01-01T00:00:01Z", revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
        });
        if (recreate) {
          fs.mkdirSync(path.dirname(proof), { recursive: true });
          fs.writeFileSync(proof + ".json", JSON.stringify({ containerId: "a".repeat(64), candidateImage: imageId }));
          if (scenario.includes("confirmed")) {
            fs.writeFileSync(promotionStop, JSON.stringify({
              id: "a".repeat(64), deadlineMs: Date.now() - 1000, refused: false,
              ...(scenario === "recreate-unconfirmed" ? {} : { exitConfirmed: true }),
              ...(scenario.endsWith("interrupted") ? { restartAdmitted: true } : {}),
            }));
          }
          if (scenario.endsWith("interrupted") || scenario === "recreate-unrelated") {
            fs.writeFileSync(bootFile, JSON.stringify({ ready: true, number: 1 }));
            if (scenario.endsWith("interrupted")) fs.writeFileSync(proof + ".rollback.cid", id);
          }
        }
        if (alreadyFailed) {
          if (scenario === "pending-promotion-stop") {
            const store = path.join(directory, "deployments", "artifact-evidence");
            fs.mkdirSync(store, { recursive: true });
            fs.writeFileSync(path.join(store, artifactKey(candidate.container) + ".promote-stop.json"), JSON.stringify({ id, deadlineMs: Date.now() + 30_000, refused: false }));
          }
          const seeded = Bun.spawnSync([process.execPath, fixture, "seed"], {
            env: { LLV_STATE_DIR: directory }, stdout: "pipe", stderr: "pipe",
          });
          expect(seeded.exitCode).toBe(0);
          expect(JSON.parse(fs.readFileSync(bootFile, "utf8"))).toEqual({ ready: false, number: 1 });
        }
      } });
      const dockerStartFile = path.join(state, "docker-start.jsonl");
      if (recreate) {
        if (scenario.startsWith("recreate-failed")) {
          expect(result.code).toBe(1);
          const failure = adapterFailureReason(result.stderr);
          expect(failure).toContain("mount failed");
          if (scenario === "recreate-failed-inspection") {
            expect(failure).toMatch(/mount failed.*rollback incumbent identity is unverifiable/);
            expect(JSON.parse(fs.readFileSync(proof + ".json", "utf8")).containerId).toBe("a".repeat(64));
          } else expect(JSON.parse(fs.readFileSync(proof + ".json", "utf8")).containerId).toBe(id);
          return;
        }
        if (scenario === "recreate-unrelated" || scenario === "recreate-unconfirmed") {
          expect(result.code).toBe(1);
          expect(JSON.parse(fs.readFileSync(proof + ".json", "utf8")).containerId).toBe("a".repeat(64));
          expect(result.dockerCalls.some(line => /^(?:run|start|restart|container stop) /.test(line))).toBeFalse();
          return;
        }
        expectAdapterSuccess(result);
        expect(JSON.parse(fs.readFileSync(proof + ".json", "utf8"))).toMatchObject({ containerId: id, candidateImage: imageId });
        expect(fs.existsSync(proof + ".rollback.cid")).toBeFalse();
        const replay = await runAction(options);
        expectAdapterSuccess(replay);
        expect(replay.dockerCalls.filter(line => line.startsWith("run "))).toHaveLength(scenario.endsWith("interrupted") ? 0 : 1);
        expect(replay.dockerCalls.some(line => /^container (stop|wait) /.test(line))).toBeFalse();
        if (scenario.includes("confirmed")) {
          expect(JSON.parse(fs.readFileSync(promotionStop, "utf8"))).toMatchObject({
            id: "a".repeat(64), exitConfirmed: true, restartAdmitted: true, recreatedId: id,
          });
        }
        const observed = { id, revision: previous.revision, managed: "1", image: previous.image, startedAt: "2026-01-01T00:00:00Z" };
        const next = { ...candidate, container: "viewer-next" };
        const sweep = await runAction({
          action: "retain-only", sandbox, preserveSandbox: true, input: { releases: [next, previous] },
          setupState: directory => fs.writeFileSync(path.join(directory, "viewer-release.json"), JSON.stringify(next)),
          dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${id} ${previous.container}" ;;
  "container inspect")
    if [ -e "$FAKE_DOCKER_LOG.stopped" ]; then echo '${JSON.stringify({ ...observed, status: "exited" })}';
    else echo '${JSON.stringify({ ...observed, status: "running" })}'; fi ;;
  "container stop") touch "$FAKE_DOCKER_LOG.stopped" ;;
  *) exit 1 ;;
esac
`,
        });
        expectAdapterSuccess(sweep);
        expect(sweep.dockerCalls.filter(line => line.startsWith("container stop"))).toEqual([`container stop -t 10 ${id}`]);
      } else if (scenario === "pending-promotion-stop") {
        expectAdapterSuccess(result);
        const actions = (calls: string[]) => calls.filter(call => /^(container (wait|stop)|start|restart) /.test(call));
        expect(actions(result.dockerCalls)).toEqual([`container wait ${id}`, `start ${id}`]);
        const replay = await runAction(options);
        expectAdapterSuccess(replay);
        expect(actions(replay.dockerCalls)).toEqual(actions(result.dockerCalls));
      } else if (scenario === "healthy-with-fence-log") {
        expectAdapterSuccess(result);
        expect(fs.existsSync(dockerStartFile)).toBe(false);
        const replay = await runAction(options);
        expectAdapterSuccess(replay);
        expect(fs.existsSync(dockerStartFile)).toBe(false);
      } else if (scenario === "fresh" || scenario.startsWith("failed-") || scenario === "outgoing-fenced") {
        expectAdapterSuccess(result);
        const expected = scenario === "outgoing-fenced" ? {
          action: "start", container: id,
          authority: "fencing", epoch: 2, revision: candidate.revision, target: candidate.revision,
        } : {
          action: alreadyFailed ? "restart" : "start", container: id,
          authority: "sqlite", epoch: 3, revision: previous.revision, target: previous.revision,
        };
        const starts = () => fs.readFileSync(dockerStartFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        expect(starts()).toEqual([expected]);
        const replay = await runAction(options);
        expectAdapterSuccess(replay);
        expect(starts()).toEqual([expected]);
      } else if (scenario === "fence-log-with-503" || scenario === "unrelated-500") {
        expect(result.code).toBe(1);
        expect(adapterFailureReason(result.stderr)).toContain(scenario === "fence-log-with-503" ? "HTTP 503" : "HTTP 500");
        expect(fs.existsSync(dockerStartFile)).toBe(false);
      } else {
        expect(result.code).toBe(1);
        expect(adapterFailureReason(result.stderr)).toContain(
          scenario.startsWith("changed-fence") ? "rollback authority changed"
            : scenario.startsWith("changed-target") ? "rollback target changed"
              : "rollback incumbent identity",
        );
        if (scenario === "changed-fence-during-restart") {
          expect(JSON.parse(fs.readFileSync(dockerStartFile, "utf8"))).toEqual({
            action: "restart", container: id, authority: "sqlite", epoch: 3,
            revision: previous.revision, target: previous.revision,
          });
          expect(result.dockerCalls.some(call => call.startsWith("inspect "))).toBe(false);
        } else {
          expect(fs.existsSync(dockerStartFile)).toBe(false);
        }
      }
    } finally {
      server.stop(true);
    }
  }, 15_000,
);

test("rollback checkpoints hot state before publishing a legacy target", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json(
          { capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true },
          { headers: { connection: "close" } },
        );
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true", { headers: { connection: "close" } });
      return new Response('<script src="/_next/static/app.js"></script>', {
        headers: { connection: "close", "content-type": "text/html" },
      });
    },
  });
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND };
  const previous = {
    ...release,
    revision: "9".repeat(40),
    container: "viewer-legacy",
    image: "viewer:legacy",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  const previousMcpRuntime = {
    source: "legacy",
    revision: previous.revision,
    releaseId: null,
    artifactDigest: "9".repeat(64),
    stagedAt: null,
  };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime },
      snapshots: [previous.container],
      setupState: (state) => {
        initializeHotStateFixture(state, candidate);
      },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`,
    });
    expectAdapterSuccess(result);
    expect(result.target).toEqual(previous);
    expect(result.authority).toMatchObject({
      mode: "legacy",
      releaseRevision: previous.revision,
      checkpoint: {
        revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 },
      },
    });
  } finally {
    server.stop(true);
  }
});

test("rollback completes an unacknowledged incumbent fence before serving that release", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-retained-fence-recovery-"));
  mirrorSandboxes.push(sandbox);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite" }, { headers: { connection: "close" } });
      }
      if (new URL(request.url).pathname === "/_next/static/app.js") return new Response("self.__viewer=true", { headers: { connection: "close" } });
      return new Response('<script src="/_next/static/app.js"></script>', { headers: { connection: "close", "content-type": "text/html" } });
    },
  });
  const previous = { ...release, revision: "6".repeat(40), container: "viewer-retained-fence", image: "viewer:retained-fence",
    endpoint: `http://127.0.0.1:${server.port}`, hotStateBackend: HOT_STATE_BACKEND };
  const candidate = { ...release, revision: "7".repeat(40), container: "viewer-failed-candidate", image: "viewer:failed-candidate",
    hotStateBackend: HOT_STATE_BACKEND };
  const previousMcpRuntime = { source: "legacy" as const, revision: previous.revision, releaseId: null,
    artifactDigest: "6".repeat(64), stagedAt: null };
  try {
    const first = await runAction({
      action: "rollback", input: { previous, candidate, previousMcpRuntime }, snapshots: [previous.container], sandbox, preserveSandbox: true,
      setupState: state => {
        initializeHotStateFixture(state, previous);
        let authority = readHotStateAuthority(state)!;
        authority = publishHotStateAuthority(state, "sqlite", previous.revision, {
          expectedCurrent: authority, activationReadyAt: "2026-01-01T00:00:00.000Z",
          activationOwner: { pid: 2_147_483_647, startIdentity: "retired-owner", bootEpoch: "retired-boot" },
        });
        publishHotStateAuthority(state, "fencing", previous.revision, {
          expectedCurrent: authority, retirementOwner: captureProcessIdentity(process.pid),
        });
        fs.mkdirSync(path.join(state, "flows.json"));
      },
      dockerScript: `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then
  printf '%s\\n' '${JSON.stringify({ id: "6".repeat(64), image: previous.image, revision: previous.revision, managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" })}'
  exit 0
fi
if [ "$1" = "inspect" ]; then printf 'running\\n'; exit 0; fi
if [ "$1" = "logs" ]; then exit 0; fi
exit 1
`,
    });
    expect(first.code).toBe(1);
    expect(adapterFailureReason(first.stderr)).toContain("collection=flows");
    expect(first.target).toEqual(previous);
    expect(first.authority).toMatchObject({ mode: "fencing", releaseRevision: previous.revision });
    expect(first.authority?.checkpoint).toBeUndefined();
    expect(fs.statSync(path.join(first.state, "flows.json")).isDirectory()).toBe(true);
    fs.rmSync(path.join(first.state, "flows.json"), { recursive: true, force: true });
    const result = await runAction({
      action: "rollback", input: { previous, candidate, previousMcpRuntime }, snapshots: [previous.container],
      sandbox, preserveSandbox: true,
      dockerScript: `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then
  printf '%s\\n' '${JSON.stringify({ id: "6".repeat(64), image: previous.image, revision: previous.revision, managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" })}'
  exit 0
fi
if [ "$1" = "inspect" ]; then printf 'running\\n'; exit 0; fi
if [ "$1" = "logs" ]; then exit 0; fi
exit 1
`,
    });
    expect(result.code, `${result.stderr}\n${result.dockerCalls.join("\n")}`).toBe(0);
    expect(result.target).toEqual(previous);
    expect(result.authority).toMatchObject({ mode: "sqlite", releaseRevision: previous.revision, checkpoint: { acknowledgedAt: expect.any(String) } });
  } finally { server.stop(true); }
}, 90_000);

test("rollback publishes destination authority before changing the stable target", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true });
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
      return new Response('<script src="/_next/static/app.js"></script>', { headers: { "content-type": "text/html" } });
    },
  });
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND };
  const previous = {
    ...release,
    revision: "5".repeat(40),
    container: "viewer-legacy-crash",
    image: "viewer:legacy-crash",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  const previousMcpRuntime = {
    source: "legacy" as const,
    revision: previous.revision,
    releaseId: null,
    artifactDigest: "5".repeat(64),
    stagedAt: null,
  };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime },
      snapshots: [previous.container],
      environment: { NODE_ENV: "test", LLV_TEST_EXIT_AFTER_HOT_STATE_AUTHORITY: "1" },
      setupState: (state) => { initializeHotStateFixture(state, candidate); },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`,
    });
    expect(result.code).toBe(86);
    expect(result.target).toEqual(candidate);
    expect(result.authority).toMatchObject({
      mode: "legacy",
      releaseRevision: previous.revision,
      checkpoint: { revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
    });
  } finally {
    server.stop(true);
  }
});

test("rollback resumes after a crash between destination authority and target publication", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true });
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
      return new Response('<script src="/_next/static/app.js"></script>', { headers: { "content-type": "text/html" } });
    },
  });
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND };
  const previous = {
    ...release,
    revision: "4".repeat(40),
    container: "viewer-legacy-retry",
    image: "viewer:legacy-retry",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  const previousMcpRuntime = {
    source: "legacy" as const,
    revision: previous.revision,
    releaseId: null,
    artifactDigest: "4".repeat(64),
    stagedAt: null,
  };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime },
      snapshots: [previous.container],
      setupState: (state) => {
        initializeHotStateFixture(state, candidate);
        publishHotStateAuthority(state, "legacy", previous.revision, {
          checkpoint: {
            acknowledgedAt: "2026-08-06T00:00:00.000Z",
            revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 },
          },
        });
      },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`,
    });
    expectAdapterSuccess(result);
    expect(result.target).toEqual(previous);
    expect(result.authority).toMatchObject({ mode: "legacy", releaseRevision: previous.revision });
  } finally {
    server.stop(true);
  }
});

test("SQLite rollback recovers an interrupted promotion before health and keeps the candidate fenced", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-sqlite-promotion-recovery-"));
  const state = path.join(sandbox, "state");
  const targetFile = path.join(state, "viewer-release.json");
  let previousWriterReady = () => false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json(
          { capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true },
          { status: previousWriterReady() ? 200 : 503 },
        );
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
      return new Response('<script src="/_next/static/app.js"></script>', {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const previous = {
    ...release,
    endpoint: server.url.origin,
    hotStateBackend: HOT_STATE_BACKEND,
    revision: "2".repeat(40),
  };
  const candidate = {
    ...release,
    container: "viewer-interrupted-candidate",
    endpoint: "http://127.0.0.1:19991",
    image: "viewer:interrupted-candidate",
    hotStateBackend: HOT_STATE_BACKEND,
    revision: "3".repeat(40),
    mcpRuntime: {
      source: "managed" as const,
      revision: "3".repeat(40),
      releaseId: "deploy-interrupted-candidate",
      artifactDigest: "3".repeat(64),
      stagedAt: "2026-08-09T00:00:00.000Z",
    },
  };
  const previousMcpRuntime = {
    source: "managed" as const,
    revision: previous.revision,
    releaseId: "deploy-previous",
    artifactDigest: "2".repeat(64),
    stagedAt: "2026-08-08T00:00:00.000Z",
  };
  const writerReady = (revision: string) => hotStateSqliteWriterReady(state, {
    LLV_VIEWER_DEPLOY_TARGET: targetFile,
    [HOT_STATE_RELEASE_REVISION_ENV]: revision,
  });
  previousWriterReady = () => writerReady(previous.revision);
  const dockerScript = `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then
  if [ "$3" = "--format" ]; then
    printf '%s\n' '${JSON.stringify({
      id: "2".repeat(64), image: previous.image, revision: previous.revision, managed: "1", status: "running",
      startedAt: "2026-01-01T00:00:00Z",
    })}'
  fi
  exit 0
fi
if [ "$1" = "logs" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`;
  try {
    let originalAuthority: ReturnType<typeof readHotStateAuthority> = null;
    const crashed = await runAction({
      action: "promote",
      input: { candidate },
      sandbox,
      preserveSandbox: true,
      snapshots: [previous.container],
      environment: { NODE_ENV: "test", LLV_TEST_EXIT_AFTER_HOT_STATE_AUTHORITY: "1" },
      setupState: (directory) => {
        initializeHotStateFixture(directory, previous);
        const authority = readHotStateAuthority(directory)!;
        const ready = markViewerReleaseReady(
          directory,
          markHotStateActivationReady(directory, authority),
        );
        // Model a predecessor whose release authority was durable before the
        // process exited. Its dead owner lets the adapter finish the owned
        // rollback-mirror checkpoint in this crash-recovery fixture.
        originalAuthority = publishHotStateAuthority(directory, "sqlite", previous.revision, {
          activationReadyAt: ready.activationReadyAt,
          releaseReadyAt: ready.releaseReadyAt,
          activationOwner: { pid: 2_147_483_647, startIdentity: null, bootEpoch: null },
        });
      },
      dockerScript,
    });
    expect(crashed.code, crashed.stderr).toBe(86);
    expect(crashed.target).toEqual(previous);
    expect(crashed.authority).toMatchObject({ mode: "sqlite", releaseRevision: candidate.revision });
    expect(crashed.releaseSwitchIntentExists).toBe(true);
    expect(writerReady(previous.revision)).toBe(false);
    expect(writerReady(candidate.revision)).toBe(false);

    const handoffPath = path.join(crashed.state, "deployments", "artifact-evidence", `${artifactKey(candidate.container)}.handoff.json`);
    fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
    const intent = JSON.parse(fs.readFileSync(path.join(crashed.state, "viewer-release-switch-intent.json"), "utf8"));
    const handoff = fs.existsSync(handoffPath) ? JSON.parse(fs.readFileSync(handoffPath, "utf8")) : {
      revision: candidate.revision, predecessor: previous, census: { hosts: {}, pendingMarkers: {} }, fenced: true,
      fenceEpoch: intent.previousAuthority.epoch,
    };
    handoff.fenced = true;
    handoff.fenceEpoch = intent.previousAuthority.epoch;
    handoff.predecessor = previous;
    handoff.census ??= { hosts: {}, pendingMarkers: {} };
    handoff.census.pendingMarkers ??= {};
    handoff.census.pendingMarkers["codex:recovered-witness"] = 4;
    handoff.markerSources = { markers: { "codex:recovered-witness": {} } };
    fs.writeFileSync(handoffPath, JSON.stringify(handoff));

    expect(previousWriterReady()).toBe(false);
    const recovered = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime },
      sandbox,
      preserveSandbox: true,
      dockerScript,
    });
    expectAdapterSuccess(recovered);
    expect(recovered.target).toEqual(previous);
    expect(recovered.releaseSwitchIntentExists).toBe(false);
    expect(recovered.authority).toMatchObject({
      mode: "sqlite",
      releaseRevision: previous.revision,
      activationReadyAt: originalAuthority!.activationReadyAt,
      releaseReadyAt: originalAuthority!.releaseReadyAt,
    });
    const recoveredHandoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    expect(recoveredHandoff.markerSources.markers).toHaveProperty("codex:recovered-witness");
    expect(recoveredHandoff.fenceEpoch).toBe(intent.previousAuthority.epoch);
    expect(previousWriterReady()).toBe(true);
    expect(writerReady(candidate.revision)).toBe(false);
  } finally {
    server.stop(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("rollback retains the SQLite target when mirror checkpointing fails", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/runtime/deployments/capabilities/v1") {
        return Response.json(
          { capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true },
          { headers: { connection: "close" } },
        );
      }
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true", { headers: { connection: "close" } });
      return new Response('<script src="/_next/static/app.js"></script>', {
        headers: { connection: "close", "content-type": "text/html" },
      });
    },
  });
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND };
  const previous = {
    ...release,
    revision: "8".repeat(40),
    container: "viewer-legacy",
    image: "viewer:legacy",
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  const previousMcpRuntime = {
    source: "legacy",
    revision: previous.revision,
    releaseId: null,
    artifactDigest: "8".repeat(64),
    stagedAt: null,
  };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime },
      snapshots: [previous.container],
      setupState: (state) => {
        initializeHotStateFixture(state, candidate);
        const mirror = path.join(state, "flows.json");
        fs.rmSync(mirror, { force: true });
        fs.mkdirSync(mirror);
      },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`,
    });
    expect(result.code).toBe(1);
    // The recorded refusal names the checkpoint and the worker's own cause.
    expect(adapterFailureReason(result.stderr)).toStartWith(`hot-state fence checkpoint for release ${candidate.revision.slice(0, 12)} failed: `);
    expect(adapterFailureReason(result.stderr)).toContain("collection=flows");
    expect(result.target).toEqual(candidate);
    expect(result.authority).toMatchObject({ mode: "sqlite", releaseRevision: candidate.revision });
    expect(result.authority?.checkpoint).toBeUndefined();
  } finally {
    server.stop(true);
  }
});

/* #2761: the image rehearsal has two halves; a candidate passes only when the
   runtime host held and the performance gate ran and passed. */
test("the candidate verdict requires the runtime-host rehearsal and the performance gate to pass", () => {
  const host = {
    checkedAt: "2026-10-11T21:00:00.000Z",
    runtime: "bun 1.4.0",
    succession: { predecessorReadyMs: 1_400, successorTookOverMs: 2_100, completed: true },
    listener: { windowMs: 15_000, polls: 30, answered: 30, abandoned: 15 },
    socket: { polls: 30, answered: 30, abandoned: 15 },
    ok: true,
  };
  const gate = {
    checkedAt: "2026-10-11T21:01:00.000Z",
    runtime: "bun 1.4.0",
    bounds: CANDIDATE_PERFORMANCE_BOUNDS,
    measurements: null,
    breaches: [] as string[],
    ok: true,
  };
  expect(candidateRehearsalVerdict(host, gate)).toEqual({ ok: true });
  expect(candidateRehearsalVerdict(host, null)).toEqual({ ok: false, detail: "candidate performance gate did not run" });
  expect(candidateRehearsalVerdict(host, { ...gate, ok: false, breaches: ["scope request max 25809.9ms exceeds 10000ms"] })).toEqual({
    ok: false,
    detail: "candidate performance gate refused the release: scope request max 25809.9ms exceeds 10000ms",
  });
  expect(candidateRehearsalVerdict({ ...host, ok: false, detail: "the stable listener stopped answering" }, gate))
    .toEqual({ ok: false, detail: "the stable listener stopped answering" });
});

/* #2761: the gate runs in the candidate's own gate image, the one built from
   the candidate's revision, and that image is removed once the gate ran. A
   gate image of another revision is no gate image: the gate then runs in the
   candidate's image, where no browser is found. */
test("the performance gate runs in the gate image built from the candidate's revision and removes it", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-gate-image-"));
  const bin = path.join(sandbox, "bin");
  const dockerLog = path.join(sandbox, "docker.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "image inspect" ]; then printf '%s\\n' "$FAKE_GATE_REVISION"; exit 0; fi
if [ "$1 $2" = "image rm" ]; then exit 0; fi
if [ "$1" = "run" ]; then printf 'no report\\n'; exit 1; fi
exit 1
`, { mode: 0o755 });
  const candidate = { image: "viewer:deploy-candidate", container: "viewer-candidate", endpoint: "http://127.0.0.1:19312", revision: "c".repeat(40) };
  const previous = { PATH: process.env.PATH, FAKE_DOCKER_LOG: process.env.FAKE_DOCKER_LOG, FAKE_GATE_REVISION: process.env.FAKE_GATE_REVISION };
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  process.env.FAKE_DOCKER_LOG = dockerLog;
  try {
    const calls = () => fs.readFileSync(dockerLog, "utf8").trim().split("\n");
    process.env.FAKE_GATE_REVISION = candidate.revision;
    const refused = await measureCandidatePerformance(candidate);
    expect(refused).toMatchObject({ ok: false, measurements: null });
    expect(refused.detail).toStartWith("the candidate performance gate did not report");
    const run = calls().find((line) => line.startsWith("run "));
    expect(run?.split(" ")).toContain("viewer:deploy-candidate-gate");
    expect(calls().at(-1)).toBe("image rm viewer:deploy-candidate-gate");

    fs.rmSync(dockerLog);
    process.env.FAKE_GATE_REVISION = "d".repeat(40);
    await measureCandidatePerformance(candidate);
    const stale = calls().find((line) => line.startsWith("run "))!.split(" ");
    expect(stale).toContain("viewer:deploy-candidate");
    expect(stale).not.toContain("viewer:deploy-candidate-gate");
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test.each([
  { stop: "ok", wait: null, failure: null },
  { stop: "refused", wait: null, failure: "stop refused" },
  { stop: "timeout", wait: "ok", failure: null },
  { stop: "timeout", wait: "timeout", failure: "timed out waiting for Docker" },
  { stop: "timeout", wait: "refused", failure: "wait refused" },
  { stop: "timeout", wait: null, failure: "fence expired" },
])("managed Viewer stop $stop and confirmation $wait ($failure)", async ({ stop, wait, failure }) => {
  const id = "a".repeat(64);
  const calls: string[][] = [];
  const clock = confirmationClock();
  const stopped = stopManagedViewer(id, ceiling => {
    if (calls.length && !wait) throw new Error("fence expired");
    return Math.min(ceiling, 25_000 - clock.now());
  }, async (argv, options) => {
    calls.push(argv);
    expect(options?.timeoutMs).toBe(calls.length === 1 ? 20_000 : 2_500);
    if (argv[2] === "inspect") return { code: 1, stdout: "", stderr: "No such container", timedOut: false };
    const outcome = calls.length === 1 ? stop : wait;
    if (outcome === "timeout") await clock.sleep(options!.timeoutMs!);
    return { code: outcome === "ok" ? 0 : 1, timedOut: outcome === "timeout",
      stdout: argv[2] === "wait" ? "137" : id, stderr: outcome === "refused" ? argv[2] + " refused" : "" };
  }, undefined, 5, { clock });
  if (failure) await expect(stopped).rejects.toThrow(failure);
  else await stopped;
  const commands = [["docker", "container", "stop", "-t", "5", id]];
  if (wait) commands.push(["docker", "container", "wait", id]);
  if (wait === "timeout") commands.push(["docker", "container", "inspect", "--format", "{{.Id}} {{.State.Status}}", id]);
  expect(calls).toEqual(commands);
});

test("managed Viewer stop reports a lost response and the failed observation together", async () => {
  const calls: string[] = [];
  await expect(stopManagedViewer("f".repeat(64), limit => limit, async argv => {
    calls.push(argv[2]!);
    if (argv[2] === "inspect") return { code: 1, stdout: "", stderr: "No such container", timedOut: false };
    return { code: 1, stdout: "", stderr: argv[2] === "stop" ? "unexpected EOF" : "", timedOut: argv[2] === "wait" };
  })).rejects.toThrow(/unexpected EOF.*timed out waiting/);
  expect(calls).toEqual(["stop", "wait", "inspect"]);
});

test("managed Viewer stop confirms exit in the same attempt after reading the reply throws", async () => {
  const calls: string[] = [];
  const id = "b".repeat(64);
  await stopManagedViewer(id, limit => limit, async (argv, options) => {
    expect(argv.at(-1)).toBe(id);
    calls.push(argv[2]!);
    if (argv[2] === "stop") throw new Error("response stream closed");
    expect(options?.timeoutMs).toBeGreaterThan(0);
    expect(options?.timeoutMs).toBeLessThanOrEqual(30_000);
    return { code: 0, stdout: "137", stderr: "", timedOut: false };
  });
  expect(calls).toEqual(["stop", "wait"]);
});

test.each(["unexpected EOF", "net/http: timeout awaiting response headers", "failed to read the server response",
  "unexpected EOF\nError response from daemon: permission denied"])(
  "an early disconnect leaves time to observe a thirteen second managed stop (%#)", async detail => {
    const calls: string[] = [];
    const clock = confirmationClock();
    await stopManagedViewer("b".repeat(64), limit => limit, async (argv, options) => {
      calls.push(argv[2]!);
      if (argv[2] === "stop") return { code: 1, stderr: detail, stdout: "", timedOut: false };
      expect(options?.timeoutMs).toBe(25_000);
      await clock.sleep(13_000);
      return { code: 0, stderr: "", stdout: "137", timedOut: options!.timeoutMs! < 13_000 };
    }, undefined, 5, { clock });
    expect(clock.now()).toBe(13_000);
    expect(calls).toEqual(["stop", "wait"]);
  },
);

function confirmationClock() {
  let elapsed = 0;
  return { now: () => elapsed, wall: () => 1_800_000_000_000 + elapsed, sleep: async (ms: number) => { elapsed += ms; } };
}

test.each(["exited", "running", "replaced"] as const)("managed Viewer stop checks the original ID after a hung wait (%s)", async status => {
  const id = "b".repeat(64);
  const calls: string[] = [];
  const clock = confirmationClock();
  const attempt = stopManagedViewer(id, limit => limit, async (argv, options) => {
    expect(argv.at(-1)).toBe(id);
    calls.push(argv[2]!);
    const budget = options!.timeoutMs!;
    if (argv[2] !== "inspect") {
      await clock.sleep(budget);
      return { code: 137, stdout: "", stderr: "lost response", timedOut: true };
    }
    expect(budget).toBeGreaterThan(0);
    expect(clock.now() + budget).toBeLessThanOrEqual(30_000);
    return { code: 0, stdout: status === "replaced" ? "a".repeat(64) + " exited" : id + " " + status, stderr: "", timedOut: false };
  }, undefined, 5, { clock });
  if (status === "exited") await attempt;
  else await expect(attempt).rejects.toThrow(status === "running" ? "Timed out observing" : "identity is unverifiable");
  expect(calls.slice(0, 3)).toEqual(["stop", "wait", "inspect"]);
  expect(calls.slice(2).every(command => command === "inspect")).toBeTrue();
  expect(clock.now()).toBe(status === "running" ? 30_000 : 25_000);
});

test.each(["unexpected EOF", "failed to read the server response", "connection reset by peer"])(
  "managed Viewer stop observes delayed exit after both replies disconnect (%s)", async detail => {
    const id = "b".repeat(64);
    const calls: string[] = [];
    const clock = confirmationClock();
    await stopManagedViewer(id, limit => Math.min(2500, limit), async (argv, options) => {
      expect(argv.at(-1)).toBe(id);
      expect(options?.timeoutMs).toBeLessThanOrEqual(2500);
      calls.push(argv[2]!);
      if (argv[2] !== "inspect") return { code: 1, stdout: "", stderr: detail, timedOut: false };
      return { code: 0, stdout: id + (calls.length === 3 ? " running" : " exited"), stderr: "", timedOut: false };
    }, undefined, 5, { clock });
    expect(clock.now()).toBe(250);
    expect(calls).toEqual(["stop", "wait", "inspect", "inspect"]);
  },
);

test("managed Viewer stop cannot renew an expired confirmation window while the original ID is running", async () => {
  const id = "c".repeat(64);
  const calls: string[] = [];
  const clock = confirmationClock();
  await expect(stopManagedViewer(id, limit => Math.min(limit, 150), async (argv, options) => {
    calls.push(argv[2]!);
    if (argv[2] !== "inspect") throw new Error("connection lost");
    expect(options?.timeoutMs).toBeLessThanOrEqual(150);
    return { code: 0, timedOut: false, stderr: "", stdout: `${id} running` };
  }, undefined, 5, { clock })).rejects.toThrow("Timed out observing the original container");
  expect(clock.now()).toBe(150);
  expect(calls).toEqual(["stop", "wait", "inspect"]);
});

const stopFlagWarning = "Flag --time has been deprecated, use --timeout instead\n";
test.each(["", stopFlagWarning, "WARNING: unable to load optional client settings\n", 'time="2026-01-01T00:00:00Z" level=warning msg="client warning"\n'])(
  "an explicit daemon refusal leaves the writer eligible to resume (%#)", async warning => {
    const id = "a".repeat(64);
    const calls: string[] = [];
    await expect(stopManagedViewer(id, limit => Math.min(500, limit), async argv => {
      calls.push(argv[2]!);
      return { code: 1, stdout: "", stderr: warning + `Error response from daemon: cannot stop container: ${id}: permission denied`, timedOut: false };
    })).rejects.toThrow("permission denied");
    expect(calls).toEqual(["stop"]);
  },
);

test.each(["refused", "uncertain", "lost-response"] as const)(
  "a rollback retry observes the original managed stop (%s)", async fault => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "managed-stop-recovery-"));
    mirrorSandboxes.push(sandbox);
    const receipt = path.join(sandbox, "stop.json");
    const id = "d".repeat(64);
    const calls: string[][] = [];
    let retry = false;
    const attempt = () => stopManagedViewer(id, ceiling => ceiling, async argv => {
      calls.push(argv);
      if (argv[2] === "wait" && retry) return { code: 0, timedOut: false, stderr: "", stdout: "137" };
      if (argv[2] === "inspect") return { code: 1, timedOut: false, stderr: "No such container", stdout: "" };
      if (fault === "lost-response") throw new Error("connection lost");
      return { code: 1, timedOut: fault === "uncertain", stderr: "stop refused", stdout: "" };
    }, receipt);
    await expect(attempt()).rejects.toThrow(fault === "refused" ? "stop refused"
      : fault === "uncertain" ? "timed out waiting" : "connection lost");
    retry = true;
    if (fault === "refused") await expect(attempt()).rejects.toThrow("refused");
    else await attempt();
    expect(calls.filter(args => args[2] === "stop")).toHaveLength(1);
    expect(calls.filter(args => args[2] === "wait")).toHaveLength(fault === "refused" ? 0 : 2);
    expect(calls.every(args => args.at(-1) === id)).toBe(true);
    await expect(stopManagedViewer("e".repeat(64), ceiling => ceiling, async () => {
      throw new Error("a replacement must never reach Docker");
    }, receipt)).rejects.toThrow("managed Viewer stop identity changed");
  },
);

test.each([1, 2])("a stop refused before dispatch leaves admission open for a renewed fence (check %d)", async refusal => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stop-admission-"));
  mirrorSandboxes.push(dir);
  const receipt = path.join(dir, "attempt.json");
  const id = "e".repeat(64);
  const calls: string[] = [];
  const run = async (argv: string[]) => {
    calls.push(argv[2]!);
    return { stdout: id, stderr: "", timedOut: false, code: 0 };
  };
  let checks = 0;
  await expect(stopManagedViewer(id, ceiling => {
    if (++checks === refusal) throw new Error("expired");
    return ceiling;
  }, run, receipt)).rejects.toThrow("expired");
  expect(fs.existsSync(receipt)).toBe(false);
  await stopManagedViewer(id, ceiling => ceiling, run, receipt);
  expect(calls).toEqual(["stop"]);
});

test.each(["matched", "replaced", "restarted", "cooperative", "cooperative-replaced", "cooperative-unbound"] as const)(
  "retirement cleanup checks the exact stopped candidate (%s)", async state => {
    const id = "a".repeat(64);
    const cooperative = state.startsWith("cooperative");
    const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: cooperative };
    const observation = { id: state.endsWith("replaced") ? "b".repeat(64) : id, revision: candidate.revision,
      managed: "1", image: candidate.image, startedAt: "2026-01-01T00:00:00Z", status: state === "restarted" || cooperative ? "running" : "exited" };
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "managed-replay-"));
    mirrorSandboxes.push(sandbox);
    const result = await runAction({
      sandbox, preserveSandbox: true,
      action: "retire", input: { release: candidate },
      setupState: directory => {
        const store = path.join(directory, "deployments", "artifact-evidence");
        fs.mkdirSync(store, { recursive: true });
        const key = path.join(store, artifactKey(candidate.container));
        if (cooperative) {
          fs.writeFileSync(key + ".json", JSON.stringify(state === "cooperative-unbound" ? {} : { containerId: id }));
          fs.writeFileSync(key + ".promote-stop.json", JSON.stringify({ id: "e".repeat(64), deadlineMs: Date.now() + 30_000, refused: false }));
        } else fs.writeFileSync(key + ".rollback-stop.json", JSON.stringify({ id, deadlineMs: Date.now() + 30_000, refused: false }));
      },
      dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; fi
exit 0
`,
    });
    const matched = state === "matched" || state === "cooperative";
    const expectedRemovals = matched ? [`container rm ${cooperative ? "-f " : ""}${id}`] : [];
    expect(result.code).toBe(matched ? 0 : 1);
    expect(result.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(expectedRemovals);
    if (matched) {
      // The coordinator can lose its terminal write after retire returns.
      // Replay in a new adapter after someone else took the container name.
      const replay = await runAction({
        sandbox, preserveSandbox: true, action: "retire", input: { release: candidate },
        dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify({ ...observation, id: "b".repeat(64), status: "running" })}'; fi
exit 0
`,
      });
      expectAdapterSuccess(replay);
      expect(replay.dockerCalls).toEqual(result.dockerCalls);
    }
    if (matched || state.endsWith("replaced") || state === "cooperative-unbound") {
      const sweep = await runAction({
        sandbox, action: "retain-only", input: { releases: [
          { ...release, container: "viewer-serving" }, { ...release, container: "viewer-backup" },
        ] },
        dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container ls" ]; then echo '${"b".repeat(64)} ${candidate.container}'; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then
  for last do :; done
  if [ "$last" = "viewer-backup" ]; then echo "No such container: viewer-backup" >&2; exit 1; fi
  if [ "$4" = "{{.Id}}" ]; then echo '${"b".repeat(64)}'; else echo 'viewer:replacement'; fi
  exit 0
fi
if [ "$1 $2" = "container rm" ] || [ "$1 $2" = "image rm" ]; then exit 0; fi
exit 1
`,
      });
      expectAdapterSuccess(sweep);
      expect(sweep.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(expectedRemovals);
    }
  },
);

test("retention removes an artifact-bound obsolete release by ID once", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "retention-bound-"));
  mirrorSandboxes.push(sandbox);
  const id = "d".repeat(64);
  const old = { id, revision: "b".repeat(40), image: "viewer:old", managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" };
  const name = "viewer-old";
  const file = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(name));
  const sweep = (reported: string) => runAction({
    sandbox, preserveSandbox: true, action: "retain-only", input: { releases: [release, { ...release, container: "viewer-backup" }] },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${reported} ${name}" ;;
  "container inspect")
    for last do :; done
    if [ "$last" = "viewer-backup" ]; then echo "No such container: viewer-backup" >&2; exit 1; fi
    case "$4" in
      "{{.Config.Image}}") echo "${old.image}" ;;
      "{{index "*) echo "${old.revision}" ;;
      *) echo '${JSON.stringify(old)}' ;;
    esac ;;
  "image rm"|"container rm") exit 0 ;;
  *) exit 1 ;;
esac
`,
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".json", JSON.stringify({ containerId: id }));
  const first = await sweep(id);
  expectAdapterSuccess(first);
  expect(first.dockerCalls.filter(call => call.startsWith("container rm"))).toEqual([`container rm -f ${id}`]);
  const second = await sweep("e".repeat(64));
  expectAdapterSuccess(second);
  expect(second.dockerCalls.filter(call => call.startsWith("container rm"))).toEqual([`container rm -f ${id}`]);
});

test.each(["late", "lost", "resume", "present"] as const)("retirement cleanup reconciles the original ID after a %s removal reply", async mode => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "removed-candidate-"));
  mirrorSandboxes.push(sandbox);
  const id = "f".repeat(64);
  const candidate = { ...release, artifactEvidence: true, hotStateBackend: HOT_STATE_BACKEND };
  const old = { id, image: candidate.image, revision: candidate.revision, managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" };
  const file = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(candidate.container));
  const clock = path.join(sandbox, "clock.ts");
  const timed = mode === "late" || mode === "present";
  // Only charge the removal once the fake daemon has seen it. No part
  // of the adapter's simulated deadline depends on scheduling the shell.
  if (timed) fs.writeFileSync(clock, `
    import fs from "node:fs";
    const log = process.env.FAKE_DOCKER_LOG;
    const spawn = Bun.spawn.bind(Bun), schedule = globalThis.setTimeout;
    let elapsed = 0, removing = false;
    Object.defineProperty(performance, "now", { value: () => elapsed });
    Bun.sleep = async ms => { elapsed += ms; };
    Bun.spawn = (argv, options) => {
      removing = Array.isArray(argv) && argv.includes("container") && argv.includes("rm");
      return spawn(argv, options);
    };
    globalThis.setTimeout = (expire, ms, ...args) => {
      if (!removing) return schedule(expire, ms, ...args);
      removing = false;
      const admit = () => {
        if (!fs.existsSync(log + ".waiting")) return schedule(admit, 5);
        fs.writeFileSync(log + ".timeout", String(ms));
        elapsed += ms;
        expire(...args);
      };
      return schedule(admit, 0);
    };
  `);
  const dockerScript = `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") exit 0 ;;
  "container inspect")
    for last do :; done
    if [ -e "$FAKE_DOCKER_LOG.removed" ] && [ "${mode}" = "late" ] && [ ! -e "$FAKE_DOCKER_LOG.seen" ]; then
      touch "$FAKE_DOCKER_LOG.seen"
      echo '${JSON.stringify(old)}'
      exit 0
    fi
    if [ -e "$FAKE_DOCKER_LOG.removed" ] || [ "$last" = "viewer-backup" ]; then
      echo "Error: No such container: $last" >&2
      exit 1
    fi
    echo '${JSON.stringify(old)}' ;;
  "container rm")
    if [ "${mode}" != "present" ]; then touch "$FAKE_DOCKER_LOG.removed"; fi
    ${timed ? 'touch "$FAKE_DOCKER_LOG.waiting"; exec sleep 60' : "echo 'unexpected EOF' >&2; exit 1"} ;;
  "image rm") exit 0 ;;
  *) exit 1 ;;
esac
`;
  const setupState = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + ".json", JSON.stringify({ containerId: id }));
    if (mode === "resume") {
      fs.writeFileSync(file + ".retirement.json", JSON.stringify({ ...candidate, id, retired: false }));
      fs.writeFileSync(path.join(sandbox, "docker.log.removed"), "");
    }
  };
  const result = await runAction({
    sandbox, preserveSandbox: true, dockerScript, setupState,
    environment: { LLV_DEPLOYMENT_ADAPTER_ACTION_DEADLINE_MS: "12500", ...(timed ? { BUN_OPTIONS: `--preload=${clock}` } : {}) },
    action: mode === "resume" ? "retain-only" : "retire",
    input: mode === "resume" ? { releases: [
      { ...release, container: "viewer-serving", image: "viewer:other" }, { ...release, container: "viewer-backup", image: "viewer:old" },
    ] } : { release: candidate },
  });
  expect(result.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(mode === "resume" ? [] : [`container rm -f ${id}`]);
  if (timed) expect(fs.readFileSync(path.join(sandbox, "docker.log.timeout"), "utf8")).toBe("2500");
  if (mode === "present") {
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("timed out");
    expect(fs.existsSync(file + ".json")).toBeTrue();
    expect(JSON.parse(fs.readFileSync(file + ".retirement.json", "utf8"))).toMatchObject({ id, retired: false });
    return;
  }
  expectAdapterSuccess(result);
  if (mode === "late") expect(fs.existsSync(path.join(sandbox, "docker.log.seen"))).toBeTrue();
  expect(fs.existsSync(file + ".json")).toBeFalse();
  expect(JSON.parse(fs.readFileSync(file + ".retirement.json", "utf8"))).toMatchObject({ id, retired: true });
}, 20_000);

test.each(["interrupted", "replaced", "stopped", "renamed", "renamed-live"] as const)("retention revisits only an unfinished retirement of the same container (%s)", async state => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "failed-retirement-"));
  mirrorSandboxes.push(sandbox);
  const id = "c".repeat(64);
  const candidate = { ...release, container: "viewer-retiring", image: "viewer:retiring", hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  const observation = { id, name: "/" + candidate.container, image: candidate.image, revision: candidate.revision, managed: "1",
    startedAt: "2026-01-01T00:00:00Z", status: state === "stopped" || state === "renamed" ? "exited" : "running" };
  const failed = await runAction({
    action: "retire", sandbox, preserveSandbox: true, input: { release: candidate },
    setupState: directory => {
      const store = path.join(directory, "deployments", "artifact-evidence");
      fs.mkdirSync(store, { recursive: true });
      const key = path.join(store, artifactKey(candidate.container));
      fs.writeFileSync(key + ".json", JSON.stringify({ containerId: id }));
      if (state === "stopped" || state === "renamed") fs.writeFileSync(key + ".rollback-stop.json", JSON.stringify({ id, deadlineMs: Date.now(), refused: false }));
    },
    dockerScript: `#!/bin/sh
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; exit 0; fi
echo "cannot remove container" >&2
exit 1
`,
  });
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("cannot remove container");
  const renamed = state === "renamed" || state === "renamed-live";
  if (renamed) {
    const replay = await runAction({
      action: "retire", sandbox, preserveSandbox: true, input: { release: candidate },
      dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then
  for last do :; done
  if [ "$last" = "${candidate.container}" ]; then echo 'No such container' >&2; exit 1; fi
  echo '${JSON.stringify({ ...observation, name: "/renamed-retiring", status: "running" })}'
fi
exit 0
`,
    });
    expect(replay.code).toBe(1);
    expect(replay.dockerCalls.some(line => /^(container|image) rm /.test(line))).toBeFalse();
  }
  const actual = state === "replaced" ? "b".repeat(64) : id;
  const sweep = () => runAction({
    action: "retain-only", sandbox, preserveSandbox: true,
    input: { releases: [release, { ...release, container: "viewer-backup" }] },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo '${actual} ${renamed ? "renamed-retiring" : candidate.container}' ;;
  "container inspect")
    for last do :; done
    if [ "$last" = "viewer-backup" ]; then echo "No such container" >&2; exit 1; fi
    case "$4" in
      "{{.Id}}") echo ${actual} ;;
      "{{.Config.Image}}") echo ${candidate.image} ;;
      *) echo '${JSON.stringify({ ...observation, id: actual, ...(state === "renamed" ? { status: "running" } : {}) })}' ;;
    esac ;;
  "container rm"|"image rm") exit 0 ;;
  *) exit 1 ;;
esac
`,
  });
  const completed = await sweep();
  expectAdapterSuccess(completed);
  const expected = state === "replaced" || renamed ? [] : [`container rm ${state === "stopped" ? "" : "-f "}${id}`];
  expect(completed.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(expected);
  const repeated = await sweep();
  expectAdapterSuccess(repeated);
  expect(repeated.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(expected);
  if (renamed) {
    const key = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(candidate.container));
    expect(JSON.parse(fs.readFileSync(key + ".retirement.json", "utf8"))).toMatchObject({ id, retired: false });
    expect(fs.existsSync(key + ".json")).toBeTrue();
  }
});

test.each(["created", "replacement"] as const)("retirement cleanup uses Docker's ID after a failed start (%s)", async state => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "partial-launch-"));
  mirrorSandboxes.push(sandbox);
  const id = "d".repeat(64);
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") });
  const candidate = { ...release, endpoint: port.url.origin, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  await port.stop(true);
  const store = path.join(sandbox, "state", "deployments", "artifact-evidence");
  const artifact = path.join(store, artifactKey(candidate.container) + ".json");
  const created = await runAction({
    sandbox, preserveSandbox: true, action: "start-candidate", input: { candidate }, snapshots: [candidate.container],
    environment: { LLV_RUNTIME_JOURNAL: path.join(sandbox, "custom.sqlite") },
    setupState: () => {
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(artifact, JSON.stringify({ candidateImage: "sha256:" + "a".repeat(64) }));
    },
    dockerScript: `#!/bin/sh
if [ "$1 $2" = "container inspect" ]; then echo 'No such container' >&2; exit 1; fi
if [ "$1" = "run" ]; then
  for value do
    case "$value" in
      LLV_RUNTIME_JOURNAL=*) printf '%s' "$value" > "$FAKE_DOCKER_LOG.journal" ;;
    esac
  done
  while [ "$#" -gt 1 ]; do
    if [ "$1" = "--cidfile" ]; then printf '%s' '${id}' > "$2"; break; fi
    shift
  done
  echo 'failed to start after creation' >&2
fi
exit 1
`,
  });
  expect(created.code).toBe(1);
  expect(created.stderr).toContain("failed to start after creation");
  expect(fs.readFileSync(path.join(sandbox, "docker.log.journal"), "utf8")).toBe("LLV_RUNTIME_JOURNAL=" + path.join(sandbox, "custom.sqlite"));
  const observation = { id: state === "created" ? id : "e".repeat(64), status: "created", managed: "1",
    image: candidate.image, revision: candidate.revision, startedAt: "0001-01-01T00:00:00Z" };
  const result = await runAction({
    sandbox, preserveSandbox: true, action: "retire", input: { release: candidate },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; fi
exit 0
`,
  });
  expect(result.code).toBe(state === "created" ? 0 : 1);
  expect(result.dockerCalls.filter(line => line.startsWith("container rm"))).toEqual(
    state === "created" ? [`container rm -f ${id}`] : [],
  );
  expect(fs.existsSync(artifact)).toBe(state !== "created");
});

test("retirement cleanup preserves a bound candidate that survived under another name", async () => {
  const id = "f".repeat(64);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "renamed-candidate-"));
  mirrorSandboxes.push(sandbox);
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  const key = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(candidate.container));
  const result = await runAction({
    sandbox, preserveSandbox: true, action: "retire", input: { release: candidate },
    setupState: () => {
      fs.mkdirSync(path.dirname(key), { recursive: true });
      fs.writeFileSync(key + ".json", JSON.stringify({ containerId: id }));
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
for last do :; done
if [ "$last" = "${candidate.container}" ]; then echo "No such container: $last" >&2; exit 1; fi
if [ "$last" = "${id}" ]; then echo running; fi
exit 0
`,
  });
  expect(result.code).toBe(1);
  expect(result.dockerCalls.some(line => /^(container|image) rm/.test(line))).toBeFalse();
  expect(fs.existsSync(key + ".json")).toBeTrue();
  expect(fs.existsSync(key + ".retirement.json")).toBeFalse();
  const retained = await runAction({
    sandbox, preserveSandbox: true, action: "retain-only", input: { releases: [
      { ...release, container: "viewer-serving" }, { ...release, container: "viewer-backup" },
    ] },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "container ls") echo "${id} under-a-different-name" ;;
  "container inspect")
    for last do :; done
    if [ "$last" = "viewer-backup" ]; then echo "No such container" >&2; exit 1; fi
    echo "viewer:renamed" ;;
  *) exit 0 ;;
esac
`,
  });
  expectAdapterSuccess(retained);
  expect(retained.dockerCalls.some(line => /^(container|image) rm/.test(line))).toBeFalse();
  expect(fs.existsSync(key + ".json")).toBeTrue();
});

test("retirement cleanup clears staged artifacts after candidate creation failed", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "unstarted-candidate-"));
  mirrorSandboxes.push(sandbox);
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  const artifact = path.join(sandbox, "state", "deployments", "artifact-evidence", artifactKey(candidate.container) + ".json");
  const result = await runAction({
    sandbox, preserveSandbox: true, action: "retire", input: { release: candidate }, snapshots: [candidate.container],
    setupState: () => {
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, JSON.stringify({ candidateImage: "sha256:" + "f".repeat(64) }));
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then echo "No such container: ${candidate.container}" >&2; exit 1; fi
exit 0
`,
  });
  expectAdapterSuccess(result);
  expect(result.dockerCalls.some(call => call.startsWith("container rm"))).toBeFalse();
  expect(result.dockerCalls).toContain(`image rm ${candidate.image}`);
  expect(fs.existsSync(artifact)).toBeFalse();
  expect(fs.existsSync(path.join(sandbox, "state", "deployments", "compose", viewerComposeSnapshotName(candidate.container)))).toBeFalse();
});

test.each(["absent", "removing"] as const)("retirement cleanup resumes from the original ID after losing the artifact file (%s)", async state => {
  const id = "c".repeat(64);
  const candidate = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  const removing = { id, name: "/" + candidate.container, status: "removing", managed: "1", image: candidate.image, revision: candidate.revision, startedAt: "2026-01-01T00:00:00Z" };
  const result = await runAction({
    action: "retire", input: { release: candidate },
    setupState: directory => {
      const store = path.join(directory, "deployments", "artifact-evidence");
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, artifactKey(candidate.container) + ".retirement.json"),
        JSON.stringify({ id, image: candidate.image, revision: candidate.revision, retired: false }));
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then
  for last do :; done
  if [ "${state}" = "removing" ] && [ ! -e "$FAKE_DOCKER_LOG.seen" ]; then
    touch "$FAKE_DOCKER_LOG.seen"
    echo '${JSON.stringify(removing)}'
    exit 0
  fi
  if [ "$last" = "${id}" ]; then echo "No such container: $last" >&2; exit 1; fi
  exit 0
fi
exit 0
`,
  });
  expectAdapterSuccess(result);
  expect(result.dockerCalls.filter(line => line.startsWith("container inspect")).map(line => line.split(" ").at(-1)))
    .toEqual(state === "removing" ? [id, id] : [id]);
  expect(result.dockerCalls.some(line => line.startsWith("container rm"))).toBeFalse();
});

test.each(["restored", "other-owner", "other-image", "later-container", "original-survives", "no-restore",
  "interrupted", "interrupted-replacement", "interrupted-missing", "interrupted-image", "interrupted-owner",
  "interrupted-original", "interrupted-other-target"] as const)(
  "promotion recovery checks the previous adapter's recreated standby (%s)", async scenario => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-standby-"));
    mirrorSandboxes.push(sandbox);
    const state = path.join(sandbox, "state");
    const store = path.join(state, "deployments", "artifact-evidence");
    const bin = path.join(sandbox, "bin");
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(bin);
    const owner = captureProcessIdentity(process.pid);
    const current = { ...sqliteCandidate("a".repeat(40), "legacy-release"), artifactEvidence: true };
    const old = "a".repeat(64);
    const id = "b".repeat(64);
    const digest = "sha256:" + "f".repeat(64);
    const artifact = path.join(store, artifactKey(current.container) + ".json");
    fs.writeFileSync(artifact, JSON.stringify({ containerId: old, candidateImage: digest }));
    const interrupted = scenario.startsWith("interrupted");
    const cid = path.join(store, artifactKey(current.container) + ".rollback.cid");
    if (interrupted && scenario !== "interrupted-missing") {
      fs.writeFileSync(cid, scenario === "interrupted-replacement" ? "e".repeat(64) : id);
    }
    const snapshot = path.join(state, "deployments", "compose", viewerComposeSnapshotName(current.container));
    fs.mkdirSync(path.dirname(snapshot));
    fs.writeFileSync(snapshot, composeSnapshot());
    initializeHotStateFixture(state, current);
    const base = Date.now() - 10_000;
    const instant = (offset: number) => new Date(base + offset).toISOString();
    publishHotStateAuthority(state, "sqlite", current.revision, {
      activationOwner: owner, activationReadyAt: instant(5000), releaseReadyAt: instant(6000),
    });
    let now = base;
    const journal = new RuntimeJournal(path.join(state, "runtime-events.sqlite"), { now: () => now, structuredHosts: true });
    try {
      const revision = "d".repeat(40);
      const receipt = journal.admitViewerDeployment({ idempotencyKey: "fixture", requestedRevision: revision, revision }, owner);
      if (receipt.state !== "accepted") throw new Error("fixture refused");
      now = base + 7000;
      journal.updateViewerDeployment(receipt.deploymentId, {
        phase: interrupted ? "failed" : "rolled-back", terminal: true,
        previous: scenario === "interrupted-other-target" ? { ...current, container: "other-standby" } : current,
        mcpRuntime: { candidate: null, previous: current.mcpRuntime, health: [],
          publications: interrupted || scenario === "no-restore" ? []
            : [{ ...current.mcpRuntime, action: "restore", durable: true, publishedAt: instant(4000) }] },
      });
    } finally { journal.close(); }
    const actual = { id, name: "/" + current.container, revision: current.revision, image: current.image, managed: "1", status: "running",
      created: instant(scenario === "later-container" ? 8500 : 3000), startedAt: instant(3500),
      pid: scenario === "other-owner" || scenario === "interrupted-owner" ? owner.pid + 1 : owner.pid,
      imageId: scenario === "other-image" || scenario === "interrupted-image" ? "sha256:" + "e".repeat(64) : digest };
    fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
for last do :; done
if [ "$1 $2" = "image inspect" ]; then echo '${digest}'; exit 0; fi
if [ "$1 $2" != "container inspect" ]; then touch "$LLV_STATE_DIR/side-effect"; exit 1; fi
if [ "$last" = "${old}" ] && [ "${scenario}" != "original-survives" ] && [ "${scenario}" != "interrupted-original" ]; then echo "No such container: $last" >&2; exit 1; fi
echo '${JSON.stringify(actual)}'
`, { mode: 0o755 });
    const preflight = () => Bun.spawnSync([process.execPath, "-e",
      'import { preflightCandidateRollback } from "./scripts/runtime-host-viewer-adapter"; await preflightCandidateRollback();'], {
      cwd: root, env: { ...process.env, HOME: sandbox, PATH: bin + ":" + process.env.PATH,
        LLV_STATE_DIR: state, LLV_RUNTIME_JOURNAL: path.join(state, "runtime-events.sqlite") },
      stdout: "pipe", stderr: "pipe",
    });
    const result = preflight();
    const valid = scenario === "restored" || scenario === "interrupted";
    expect(result.exitCode, result.stderr.toString()).toBe(valid ? 0 : 1);
    expect(JSON.parse(fs.readFileSync(artifact, "utf8")).containerId).toBe(valid ? id : old);
    expect(fs.existsSync(cid)).toBe(interrupted && !valid && scenario !== "interrupted-missing");
    if (valid) expect(preflight().exitCode).toBe(0);
    else expect(result.stderr.toString()).toContain("rollback incumbent identity");
    expect(fs.existsSync(path.join(state, "side-effect"))).toBeFalse();
  }, 15_000,
);

test("promotion recovery refuses a different artifact-bound incumbent before fencing", async () => {
  const from = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true };
  const revision = "2".repeat(40);
  const candidate = { ...release, container: "viewer-incoming", image: "viewer:incoming", revision,
    mcpRuntime: { source: "managed", revision, releaseId: "deploy-incoming", artifactDigest: "2".repeat(64),
      stagedAt: "2026-01-01T00:00:00Z" } };
  const observation = { id: "b".repeat(64), image: from.image, revision: from.revision,
    managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" };
  const result = await runAction({
    action: "promote", input: { candidate }, snapshots: [from.container],
    setupState: directory => {
      initializeHotStateFixture(directory, from);
      publishHotStateAuthority(directory, "sqlite", from.revision, {
        activationOwner: { pid: 2_147_483_647, startIdentity: null, bootEpoch: null },
      });
      const store = path.join(directory, "deployments", "artifact-evidence");
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, artifactKey(from.container) + ".json"), JSON.stringify({ containerId: "a".repeat(64) }));
    },
    dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; exit 0; fi
exit 1
`,
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("rollback incumbent identity");
  expect(result.target).toEqual(from);
  expect(result.authority).toMatchObject({ mode: "sqlite", epoch: 2, releaseRevision: from.revision });
  expect(result.dockerCalls.some(line => /^(?:container stop|container rm|restart) /.test(line))).toBeFalse();
});

test.each(["late", "changed-id", "live-owner", "missing-stop", "not-fenced", "outside-health"] as const)(
  "promotion recovery checks a stop that completed after rollback failed (%s)", async scenario => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "managed-stop-late-"));
    mirrorSandboxes.push(sandbox);
    const from = { ...release, hotStateBackend: HOT_STATE_BACKEND, artifactEvidence: true } as const;
    const candidate = sqliteCandidate("2".repeat(40), "deploy-later");
    const id = "d".repeat(64);
    const owner = scenario === "live-owner" ? captureProcessIdentity(process.pid)
      : { ...captureProcessIdentity(process.pid), pid: 2_147_483_647, startIdentity: "2147483647:1" };
    const activation = artifactKey(JSON.stringify([from.container, from.revision, owner.bootEpoch, owner.pid, owner.startIdentity]));
    const observation = { id: scenario === "changed-id" ? "e".repeat(64) : id, name: "/" + from.container,
      revision: from.revision, image: from.image, managed: "1", status: "exited", startedAt: "2026-01-01T00:00:00Z" };
    const dockerScript = `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "inspect" ]; then echo exited; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; exit 0; fi
exit 1
`;
    const directory = path.join(sandbox, "state");
    const evidence = path.join(directory, "deployments", "artifact-evidence");
    const setupState = () => {
      initializeHotStateFixture(directory, from);
      publishHotStateAuthority(directory, scenario === "not-fenced" ? "sqlite" : "fencing", from.revision, { activationOwner: owner });
      fs.mkdirSync(evidence, { recursive: true });
      fs.writeFileSync(path.join(evidence, artifactKey(from.container) + ".json"), JSON.stringify({ containerId: id }));
      if (scenario !== "missing-stop") fs.writeFileSync(path.join(evidence, artifactKey("earlier") + ".promote-stop.json"),
        JSON.stringify({ id, activation, deadlineMs: Date.now() - 10_000, refused: false }));
      const journal = new RuntimeJournal(path.join(directory, "runtime-events.sqlite"), { structuredHosts: true });
      try {
        const receipt = journal.admitViewerDeployment({ idempotencyKey: "later", requestedRevision: candidate.revision,
          revision: candidate.revision }, captureProcessIdentity(process.pid));
        if (receipt.state !== "accepted") throw new Error("fixture not admitted");
        journal.updateViewerDeployment(receipt.deploymentId, {
          phase: scenario === "outside-health" ? "rolling-back" : "candidate-health", candidate,
        });
      } finally { journal.close(); }
    };
    const current = await runAction({ sandbox, preserveSandbox: true, action: "current-release", input: {}, dockerScript, setupState });
    expect(current.code, current.stderr).toBe(scenario === "late" ? 0 : 1);
    expect(current.target).toEqual(from);
    if (scenario !== "not-fenced") expect(current.authority?.mode).toBe("fencing");
    if (scenario !== "late") return;
    expect(JSON.parse(current.stdout)).toEqual(from);
    const next = await runAction({
      sandbox, preserveSandbox: true, action: "promote", input: { candidate }, dockerScript,
      environment: { LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "5000", LLV_HOT_STATE_ACTIVATION_POLL_MS: "10" },
      observe: async (state, child) => {
        let ended = false;
        void child.exited.then(() => { ended = true; });
        while (!ended) {
          const authority = readHotStateAuthority(state);
          if (authority?.mode === "sqlite" && authority.releaseRevision === candidate.revision) {
            const file = path.join(evidence, artifactKey(candidate.container) + ".promote-stop.json");
            expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ id, activation, exitConfirmed: true });
            markHotStateActivationReady(state, authority);
            break;
          }
          await Bun.sleep(10);
        }
      },
    });
    expectAdapterSuccess(next);
    expect(next.target).toEqual(candidate);
    expect(next.dockerCalls.some(call => /^container (stop|wait|rm) /.test(call))).toBeFalse();
    expect(JSON.parse(fs.readFileSync(path.join(evidence, artifactKey(candidate.container) + ".promote-stop.json"), "utf8")))
      .toMatchObject({ id, activation, exitConfirmed: true });
  }, 20_000,
);

test.each(["exited", "late", "wait-lost", "wait-hung", "wait-replaced", "replacement", "running", "refused-exited", "refused-running"] as const)(
  "promotion recovery reconciles a prior stop even after activation owner death (%s)", async state => {
    const from = { ...release, hotStateBackend: HOT_STATE_BACKEND };
    const revision = "2".repeat(40);
    const candidate = { ...release, container: "viewer-incoming", image: "viewer:incoming", revision,
      mcpRuntime: { source: "managed", revision, releaseId: "deploy-incoming", artifactDigest: "2".repeat(64),
        stagedAt: "2026-01-01T00:00:00Z" } };
    const id = "a".repeat(64);
    const observation = { id: state === "replacement" ? "b".repeat(64) : id, revision: from.revision,
      managed: "1", image: from.image, startedAt: "2026-01-01T00:00:00Z", status: state.endsWith("running") || state === "late" || state.startsWith("wait-") ? "running" : "exited" };
    let exitConfirmed = false;
    const hung = state === "wait-hung";
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-replay-"));
    mirrorSandboxes.push(sandbox);
    const preload = path.join(sandbox, "wait-clock.ts");
    const budget = path.join(sandbox, "wait-budget");
    if (hung) fs.writeFileSync(preload, `
      import fs from "node:fs";
      const spawn = Bun.spawn.bind(Bun), schedule = globalThis.setTimeout;
      let elapsed = 0, waiting = false;
      Date.now = () => ${confirmationClock().wall()} + elapsed;
      Object.defineProperty(performance, "now", { value: () => elapsed });
      Bun.spawn = (argv, options) => {
        waiting = Array.isArray(argv) && argv.includes("container") && argv.includes("wait");
        return spawn(argv, options);
      };
      globalThis.setTimeout = (expire, ms, ...args) => {
        if (!waiting) return schedule(expire, ms, ...args);
        waiting = false;
        const done = () => {
          if (!fs.existsSync(process.env.FAKE_DOCKER_LOG + ".done")) return schedule(done, 10);
          elapsed += ms;
          fs.writeFileSync(${JSON.stringify(budget)}, String(elapsed));
          expire(...args);
        };
        return schedule(done, 0);
      };
    `);
    const result = await runAction({
      action: "promote", input: { candidate },
      sandbox, preserveSandbox: true, environment: hung ? { BUN_OPTIONS: `--preload=${preload}` } : {},
      observe: async (directory, child) => {
        await child.exited;
        const file = path.join(directory, "deployments", "artifact-evidence", artifactKey(candidate.container) + ".promote-stop.json");
        exitConfirmed = JSON.parse(fs.readFileSync(file, "utf8")).exitConfirmed === true;
      },
      setupState: async directory => {
        initializeHotStateFixture(directory, from);
        publishHotStateAuthority(directory, "sqlite", from.revision, {
          activationOwner: { pid: 2_147_483_647, startIdentity: null, bootEpoch: null },
        });
        const store = path.join(directory, "deployments", "artifact-evidence");
        fs.mkdirSync(store, { recursive: true });
        // The first adapter loses its reply. The real promotion runs in a
        // fresh process, with only the on-disk request to identify the stop.
        await expect(stopManagedViewer(id, (ceiling, step) => {
          if (step.includes("confirmation")) throw new Error("adapter interrupted");
          return ceiling;
        }, async argv => {
          fs.appendFileSync(path.join(directory, "..", "docker.log"), argv.slice(1).join(" ") + "\n");
          if (state.startsWith("refused")) return { stdout: "", stderr: "stop refused", code: 1, timedOut: false };
          throw new Error("reply lost");
        }, path.join(store, artifactKey(candidate.container) + ".promote-stop.json"), 5,
        hung ? { clock: confirmationClock() } : {})).rejects.toThrow(state.startsWith("refused") ? "stop refused" : "reply lost");
      },
      dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ] && [ -f "$FAKE_DOCKER_LOG.done" ]; then
  if [ "$4" = "{{.Id}} {{.State.Status}}" ]; then echo "${state === "wait-replaced" ? "b".repeat(64) : id} exited"; exit 0; fi
  echo '${JSON.stringify({ ...observation, status: state === "late" || state.startsWith("wait-") ? "exited" : observation.status })}'; exit 0
fi
if [ "$1 $2" = "container inspect" ]; then echo '${JSON.stringify(observation)}'; exit 0; fi
if [ "$1 $2" = "container wait" ]; then
  touch "$FAKE_DOCKER_LOG.done"
  if [ "${hung}" = "true" ]; then exec sleep 60; fi
  if [ "${state.startsWith("wait-")}" = "true" ]; then echo "unexpected EOF" >&2; exit 1; fi
  echo 137; exit 0
fi
exit 1
`,
    });
    const completed = state === "exited" || state === "late" || state === "wait-lost" || hung;
    if (hung) {
      expect(fs.readFileSync(budget, "utf8")).toBe("25000");
      expect(result.dockerCalls.filter(line => line.includes("{{.Id}} {{.State.Status}}"))).toEqual([
        `container inspect --format {{.Id}} {{.State.Status}} ${id}`,
      ]);
    }
    expect(exitConfirmed).toBe(completed);
    expect(result.code).toBe(completed ? 0 : 1);
    expect(result.target).toEqual(completed ? candidate : from);
    if (!completed) expect(result.authority?.mode).toBe(state.startsWith("refused") ? "sqlite" : "fencing");
    if (state.startsWith("refused")) expect(result.stderr).toContain("already refused");
    else expect(result.dockerCalls.some(line => line.startsWith("container inspect"))).toBe(true);
    expect(result.dockerCalls.filter(line => line.startsWith("container stop"))).toEqual([`container stop -t 5 ${id}`]);
    expect(result.dockerCalls.filter(line => line.startsWith("container wait"))).toEqual(
      state === "running" || state === "late" || state.startsWith("wait-") ? [`container wait ${id}`] : [],
    );
  },
);

test("managed Viewer stop confirmation inherits the first adapter's deadline", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stop-deadline-"));
  mirrorSandboxes.push(directory);
  const receipt = path.join(directory, "stop.json");
  const id = "d".repeat(64);
  const clock = confirmationClock();
  const before = clock.wall();
  const calls: string[] = [];
  await expect(stopManagedViewer(id, ms => ms, async argv => {
    calls.push(argv[2]!);
    if (argv[2] === "inspect") return { code: 1, timedOut: false, stderr: "No such container", stdout: "" };
    throw new Error("reply lost");
  }, receipt, 5, { clock })).rejects.toThrow("reply lost");
  expect(calls).toEqual(["stop", "wait", "inspect"]);
  const { deadlineMs } = JSON.parse(fs.readFileSync(receipt, "utf8"));
  expect(deadlineMs).toBe(before + 30_000);
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { stopManagedViewer } from "./scripts/runtime-host-viewer-adapter";
    const run = async (argv, options) => {
      console.log(argv[2], options.timeoutMs);
      return { code: 0, timedOut: false, stdout: "137", stderr: "" };
    };
    for (const remaining of [1000, 1, 0, -1]) {
      const clock = { wall: () => ${deadlineMs} - remaining, now: () => 0, sleep: async () => {} };
      try {
        await stopManagedViewer(${JSON.stringify(id)}, ms => ms, run, ${JSON.stringify(receipt)}, 5, { clock });
      } catch (error) {
        if (remaining > 0 || !error.message.includes("timed out waiting")) throw error;
        console.log("expired");
      }
    }
  `], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString().trim().split("\n")).toEqual(["wait 500", "wait 1", "expired", "expired"]);
});

test("managed Viewer stop carries an outstanding request across deployment IDs for the same activation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activation-stop-"));
  mirrorSandboxes.push(dir);
  const first = path.join(dir, artifactKey("first") + ".promote-stop.json");
  const second = path.join(dir, artifactKey("second") + ".promote-stop.json");
  const id = "e".repeat(64);
  const activation = artifactKey("held-writer");
  const clock = confirmationClock();
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args[2]!);
    if (args[2] === "inspect") return { code: 1, stdout: "", stderr: "No such container", timedOut: false };
    return { code: 1, stdout: "", stderr: "unexpected EOF", timedOut: args[2] === "wait" };
  };
  await expect(stopManagedViewer(id, ms => ms, run, first, 5, { activation, clock })).rejects.toThrow("timed out waiting");
  const original = JSON.parse(fs.readFileSync(first, "utf8"));
  const deadlineMs = original.deadlineMs;
  expect(calls).toEqual(["stop", "wait", "inspect"]);
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { stopManagedViewer } from "./scripts/runtime-host-viewer-adapter";
    const run = async (args, options) => {
      console.log(args[2], options.timeoutMs);
      return { code: 0, timedOut: false, stderr: "", stdout: "137" };
    };
    for (const remaining of [4000, -100]) {
      const clock = { wall: () => ${deadlineMs} - remaining, now: () => 0, sleep: async () => {} };
      try {
        await stopManagedViewer(${JSON.stringify(id)}, ms => ms, run, ${JSON.stringify(second)}, 5,
          { activation: ${JSON.stringify(activation)}, clock });
      } catch (error) {
        if (remaining > 0 || !error.message.includes("timed out waiting")) throw error;
        console.log("expired");
      }
    }
  `], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString().trim().split("\n")).toEqual(["wait 2000", "expired"]);
  expect(JSON.parse(fs.readFileSync(second, "utf8"))).toMatchObject({ id, deadlineMs });
});

test.skipIf(process.platform !== "linux").each(["match", "changed-container", "changed-owner"] as const)(
  "managed retirement resumes the verified incumbent after an interrupted refusal (%s)", async scenario => {
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
    const owner = captureProcessIdentity(child.pid);
    const held = () => fs.readFileSync(`/proc/${owner.pid}/status`, "utf8").includes("T (stopped)");
    const id = "b".repeat(64);
    const from = { ...release, hotStateBackend: HOT_STATE_BACKEND };
    const candidate = sqliteCandidate("3".repeat(40), "deploy-refused");
    const activation = artifactKey(JSON.stringify([from.container, from.revision, owner.bootEpoch, owner.pid, owner.startIdentity]));
    const observed = { id: scenario === "changed-container" ? "c".repeat(64) : id, image: from.image, revision: from.revision,
      managed: "1", status: "running", startedAt: "2026-01-01T00:00:00Z" };
    try {
      expect(signalFixtureIdentity(owner, "SIGSTOP")).toBeTrue();
      for (let n = 0; !held() && n < 100; n++) await Bun.sleep(5);
      expect(held()).toBeTrue();
      const result = await runAction({
        action: "promote", input: { candidate },
        setupState: async directory => {
          initializeHotStateFixture(directory, from);
          publishHotStateAuthority(directory, "fencing", from.revision, {
            activationOwner: owner, activationReadyAt: "2026-01-01T00:00:00Z", releaseReadyAt: "2026-01-01T00:00:01Z",
          });
          const file = path.join(directory, "deployments", "artifact-evidence", artifactKey(candidate.container) + ".promote-stop.json");
          await expect(stopManagedViewer(id, limit => limit, async () =>
            ({ code: 1, timedOut: false, stderr: "stop refused", stdout: "" }), file, 5,
            { activation: scenario === "changed-owner" ? artifactKey("foreign") : activation })).rejects.toThrow("stop refused");
        },
        dockerScript: `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1 $2" = "container inspect" ]; then
  if [ "$4" = "{{.State.Pid}}" ]; then echo ${owner.pid}; else echo '${JSON.stringify(observed)}'; fi
  exit 0
fi
exit 1
`,
      });
      expect(result.code).toBe(1);
      expect(result.target).toEqual(from);
      expect(result.dockerCalls.some(call => /^container (stop|wait|rm) /.test(call))).toBeFalse();
      expect(held()).toBe(scenario !== "match");
      expect(result.authority).toMatchObject({ mode: scenario === "match" ? "sqlite" : "fencing", activationOwner: owner });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  },
);

test.skipIf(process.platform !== "linux").each(["refused", "lost", "spawn-failed", "sync-failed", "missing-client", "inner-exec", "deprecated-flag"] as const)(
  "managed retirement resumes a held writer only after a definitive refusal (%s)", async fault => {
    const { retireFencedManagedViewer } = await import("../src/runtime-host/managedRetirement");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "retirement-stop-"));
    mirrorSandboxes.push(directory);
    const receipt = path.join(directory, "stop.json");
    const outstanding = fault === "lost";
    const stopCalls: string[] = [];
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
    const identity = captureProcessIdentity(child.pid);
    const held = () => fs.readFileSync(`/proc/${identity.pid}/status`, "utf8").includes("T (stopped)");
    const id = "b".repeat(64);
    try {
      await expect(retireFencedManagedViewer(release, identity, {
        inspect: async () => ({ id, image: release.image, revision: release.revision, managed: "1", running: true }),
        ownsContainer: () => true, fenceStands: () => true,
        preserveNativeProcesses: async () => {
          expect(signalFixtureIdentity(identity, "SIGSTOP")).toBe(true);
          for (let n = 0; !held() && n < 100; n++) await Bun.sleep(5);
          expect(held()).toBe(true);
        },
        recordBoundary: async () => {},
        stop: async selected => {
          if (fault === "deprecated-flag") {
            await stopManagedViewer(selected, ms => Math.min(500, ms), async args => {
              stopCalls.push(args[2]!);
              return { code: 1, stdout: "", timedOut: false,
                stderr: stopFlagWarning + `Error response from daemon: cannot stop container: ${selected}: permission denied` };
            }, receipt);
            return;
          }
          if (fault === "inner-exec") {
            await stopManagedViewer(selected, limit => Math.min(limit, 200), async args => {
              if (args[2] !== "stop") throw new Error("unexpected wait");
              return { code: 127, stdout: "", stderr: "sh: line 1: /usr/bin/docker: No such file or directory", timedOut: false };
            }, receipt);
            return;
          }
          if (fault === "missing-client") {
            // Launch the actual setsid/setpriv wrapper with no Docker binary.
            const saved = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
            process.env.PATH = directory;
            process.env.DOCKER_HOST = "unix://" + path.join(directory, "missing.sock");
            try { await stopManagedViewer(selected, limit => limit, undefined, receipt); }
            finally {
              for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
              }
            }
            return;
          }
          if (fault === "sync-failed") {
            const sync = fs.fsyncSync;
            const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
              if (fs.existsSync(receipt) && fs.fstatSync(fd).isDirectory()) throw new Error("stop did not complete");
              sync(fd);
            });
            const run = async () => { throw new Error("Docker must not start after a failed sync"); };
            try { await stopManagedViewer(selected, limit => limit, run, receipt); }
            finally { flush.mockRestore(); }
            return;
          }
          if (fault !== "spawn-failed") throw new Error("stop did not complete");
          const spawn = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("cannot spawn Docker"); });
          try { await stopManagedViewer(selected, limit => limit, undefined, receipt); }
          finally { spawn.mockRestore(); }
        },
        stopOutstanding: () => outstanding || (fs.existsSync(receipt) && !JSON.parse(fs.readFileSync(receipt, "utf8")).refused),
      })).rejects.toThrow(fault === "spawn-failed" ? "cannot spawn Docker"
        : fault === "missing-client" ? "failed to execute docker" : fault === "inner-exec" ? "/usr/bin/docker"
          : fault === "deprecated-flag" ? "permission denied" : "stop did not complete");
      for (let n = 0; !outstanding && held() && n < 100; n++) await Bun.sleep(5);
      expect(held()).toBe(outstanding);
      if (fault === "deprecated-flag") {
        expect(stopCalls).toEqual(["stop"]);
        expect(JSON.parse(fs.readFileSync(receipt, "utf8"))).toMatchObject({ id, refused: true });
      } else expect(fs.existsSync(receipt)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  },
);

test.each([false, true])("managed fallback preserves queue keys and a native worker (owner exits at boundary=%s)", async ownerExitsAtBoundary => {
  const { retireFencedManagedViewer } = await import("../src/runtime-host/managedRetirement");
  const { captureProcessIdentity, processIdentityStatus } = await import("../src/lib/processIdentity");
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const worker = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(owner.pid);
  const workerIdentity = captureProcessIdentity(worker.pid);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "managed-retirement-"));
  const queue = path.join(directory, "original-queue.json");
  const original = JSON.stringify({ operationId: "original-message-key", state: "delivery-uncertain", text: "Continue the original task" });
  fs.writeFileSync(queue, original);
  const id = "a".repeat(64);
  let running = true;
  let boundary = false;
  const order: string[] = [];
  try {
    await retireFencedManagedViewer(release, identity, {
      inspect: async selected => {
        expect([release.container, id]).toContain(selected);
        order.push("inspect");
        return { id, image: release.image, revision: release.revision, managed: "1", running };
      },
      ownsContainer: (current, container) => current.pid === owner.pid && container === id,
      preserveNativeProcesses: async () => { order.push("preserve"); },
      fenceStands: () => true,
      recordBoundary: async () => {
        order.push("boundary");
        fs.writeFileSync(path.join(directory, "boundary.json"), JSON.stringify({ owner: identity, operationId: "original-message-key" }));
        boundary = true;
        if (ownerExitsAtBoundary) { owner.kill(); await owner.exited; running = false; }
      },
      stop: async selected => {
        order.push("stop");
        expect(boundary).toBe(true);
        expect(selected).toBe(id);
        owner.kill();
        await owner.exited;
        running = false;
      },
    });
    expect(order).toEqual(ownerExitsAtBoundary ? ["inspect", "preserve", "boundary", "inspect"] : ["inspect", "preserve", "boundary", "inspect", "stop", "inspect"]);
    expect(processIdentityStatus(identity)).toBe("dead");
    expect(processIdentityStatus(workerIdentity)).toBe("alive");
    expect(fs.readFileSync(queue, "utf8")).toBe(original);
  } finally {
    if (owner.exitCode === null) owner.kill();
    worker.kill();
    await Promise.all([owner.exited, worker.exited]);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["unknown-owner", "wrong-container", "new-fence", "new-container", "preservation-refused", "boundary-refused", "stop-refused", "owner-survives"] as const)(
  "managed fallback refuses %s without claiming a checkpoint", async fault => {
    const { retireFencedManagedViewer } = await import("../src/runtime-host/managedRetirement");
    const id = "a".repeat(64);
    let boundary = false;
    let stops = 0;
    await expect(retireFencedManagedViewer(release, { pid: 123, startIdentity: "recorded-owner" }, {
      inspect: async () => ({ id: fault === "new-container" && boundary ? "b".repeat(64) : id,
        image: release.image, revision: release.revision, managed: "1", running: stops === 0 }),
      ownerStatus: () => fault === "unknown-owner" ? "unverified" : "alive",
      ownsContainer: () => fault !== "wrong-container",
      preserveNativeProcesses: async () => { if (fault === "preservation-refused") throw new Error("native preservation refused"); },
      fenceStands: () => !(fault === "new-fence" && boundary),
      recordBoundary: async () => { if (fault === "boundary-refused") throw new Error("boundary refused"); boundary = true; },
      stop: async () => { stops++; if (fault === "stop-refused") throw new Error("stop refused"); },
    })).rejects.toThrow();
    expect(stops).toBe(fault === "stop-refused" || fault === "owner-survives" ? 1 : 0);
  },
);

test.each(["new-fence", "new-container", "running", "unknown-state", "unverified-owner"] as const)(
  "managed fallback rejects %s after the stop completes", async fault => {
    const { retireFencedManagedViewer } = await import("../src/runtime-host/managedRetirement");
    const id = "a".repeat(64);
    let stopped = false;
    await expect(retireFencedManagedViewer(release, { pid: 123, startIdentity: "recorded-owner" }, {
      inspect: async () => ({
        id: stopped && fault === "new-container" ? "b".repeat(64) : id,
        image: release.image, revision: release.revision, managed: "1",
        running: stopped && fault === "unknown-state" ? JSON.parse("null") : !stopped || fault === "running",
      }),
      ownerStatus: () => !stopped ? "alive" : fault === "unverified-owner" ? "unverified" : "dead",
      ownsContainer: () => true,
      preserveNativeProcesses: async () => {},
      recordBoundary: async () => {},
      fenceStands: () => !(stopped && fault === "new-fence"),
      stop: async () => { stopped = true; },
    })).rejects.toThrow("no positive activation-owner death proof");
    expect(stopped).toBe(true);
  },
);

const managedDockerImage = process.env.LLV_MANAGED_DOCKER_TEST_IMAGE;
for (const legacyGuard of [false, true]) {
(managedDockerImage && (!legacyGuard || process.env.LLV_LEGACY_ADAPTER_FIXTURE) ? test : test.skip)(
  legacyGuard ? "a busy candidate's guard lets the actual legacy adapter roll back without stopping a native engine"
    : "rollback contains a busy managed container and preserves its candidate-created native engine", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const docker = promisify(execFile);
  const { AgentRegistry } = await import("../src/lib/agent/registry");
  const { buildRegistryPerformanceDataset } = await import("../src/lib/agent/registryPerformanceDataset");
  const { Database } = await import("bun:sqlite");
  const { captureProcessIdentity, processIdentityStatus } = await import("../src/lib/processIdentity");
  const name = `delegatus-retirement-fixture-${crypto.randomUUID().slice(0, 8)}`;
  const image = managedDockerImage!;
  let container: string | null = null;
  let rollbackStarted = 0;
  let retainedBefore: string[] = [];
  const retainedRows = (state: string) => {
    const db = new Database(path.join(state, "agent-registry.sqlite"), { readonly: true });
    try {
      return db.query<{ value_json: string }, []>(`SELECT value_json FROM registry_records
        WHERE collection='heldDeliveries' OR collection='receipts' AND json_extract(value_json,'$.state')='path-pending'
        ORDER BY collection,row_key`).all().map(row => row.value_json);
    } finally { db.close(); }
  };
  let nativeIdentity: ReturnType<typeof captureProcessIdentity> | null = null;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "managed-docker-rollback-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/api/runtime/deployments/capabilities/v1") return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", servingActivationReady: true });
    if (new URL(request.url).pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
    return new Response('<script src="/_next/static/app.js"></script>');
  } });
  try {
    // Materialize the exact CLI shim installed by the production Dockerfile.
    const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
    const shim = dockerfile.match(/make_nsenter_shim\(\) \{[\s\S]*?<<WRAPPER\n([\s\S]*?)\nWRAPPER/)![1]!
      .replaceAll("\\$", "$").replaceAll("$host_path", "/usr/bin/sleep");
    fs.writeFileSync(path.join(sandbox, "native-shim"), shim, { mode: 0o755 });
    container = (await docker("/usr/bin/docker", ["run", "-d", "--name", name, "--network", "none", "--read-only", "--memory", "512m", "--cpus", "0.5", "--pid", "host", "--privileged",
      "--user", `${process.getuid!()}:${process.getgid!()}`,
      ...(legacyGuard ? ["--restart", "unless-stopped"] : []),
      "--label", "dev.live-log-viewer.managed=1", "--label", `dev.live-log-viewer.revision=${release.revision}`,
      "--env", `HOME=${sandbox}`,
      "--volume", `${root}:${root}:ro`, "--volume", `${process.execPath}:/fixture-bun:ro`,
        "--volume", `${process.execPath}:/usr/local/bin/bun-container:ro`,
        "--volume", `${sandbox}:${sandbox}`, "--workdir", root,
      image, "/fixture-bun", "-e", `
        import fs from "node:fs";
        import { startManagedRetirementGuard } from "./src/lib/state/managedRetirementGuard.ts";
        const directory = ${JSON.stringify(path.join(sandbox, "state"))};
        const native = Bun.spawn([${JSON.stringify(path.join(sandbox, "native-shim"))}, "120"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        fs.writeFileSync(${JSON.stringify(path.join(sandbox, "native.pid"))}, String(native.pid));
        while (!fs.existsSync(directory + "/configured")) await Bun.sleep(20);
        if (${legacyGuard}) await startManagedRetirementGuard(directory, ${JSON.stringify(release.revision)});
        fs.writeFileSync(directory + "/guard-ready", "ready");
        while (true) {}
      `], { timeout: 20_000 })).stdout.trim();
    const ownerPid = Number((await docker("/usr/bin/docker", ["inspect", "--format", "{{.State.Pid}}", container])).stdout.trim());
    const owner = captureProcessIdentity(ownerPid);
    const nativeDeadline = Date.now() + 5_000;
    while (!fs.existsSync(path.join(sandbox, "native.pid")) && Date.now() < nativeDeadline) await Bun.sleep(20);
    nativeIdentity = captureProcessIdentity(Number(fs.readFileSync(path.join(sandbox, "native.pid"), "utf8")));
    expect(processIdentityStatus(nativeIdentity)).toBe("alive");
    expect(fs.readFileSync(`/proc/${nativeIdentity.pid}/cgroup`, "utf8")).toBe(fs.readFileSync(`/proc/${owner.pid}/cgroup`, "utf8"));
    const candidate = { ...release, container: name, image, hotStateBackend: HOT_STATE_BACKEND };
    const previous = { ...release, revision: "9".repeat(40), container: "fixture-retained-web", image: "fixture:retained", endpoint: `http://127.0.0.1:${server.port}` };
    const result = await runAction({
      sandbox, preserveSandbox: true, action: "rollback", snapshots: [previous.container],
      environment: { HOME: sandbox, XDG_CONFIG_HOME: path.join(sandbox, "config") },
      adapterPath: legacyGuard ? process.env.LLV_LEGACY_ADAPTER_FIXTURE : process.env.LLV_ADAPTER_UNDER_TEST,
      input: { candidate, previous, previousMcpRuntime: { source: "legacy", revision: previous.revision, releaseId: null, artifactDigest: "9".repeat(64), stagedAt: null } },
      setupState: async state => {
        initializeHotStateFixture(state, candidate);
        publishHotStateAuthority(state, "sqlite", candidate.revision, { activationOwner: owner });
        const dataset = buildRegistryPerformanceDataset(state);
        expect(dataset.receipts.total).toBe(10971);
        const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
        const conversation = registry.ensureConversation("codex", "/sessions/native-fixture.jsonl", null);
        const held = registry.holdDelivery(conversation.id, "Original task remains uncertain", "original-message-key");
        registry.upsert({ key: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
          artifactPath: "/sessions/native-fixture.jsonl", cwd: "/repo", accountId: null, launchProfile: conversation.generations.at(-1)!.launchProfile,
          status: "live", host: null, structuredHost: { kind: "codex-app-server", endpoint: "stdio:fixture", process: nativeIdentity,
            eventCursor: 1, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: "original-turn", pendingAttention: [], activeFlags: [] },
          claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(owner)}`, pendingAction: null });
        registry.recordDeliveryOutcome(held.id, "delivery-uncertain", "prior send has no terminal proof");
        registry.close();
        retainedBefore = retainedRows(state);
        expect(retainedBefore).toHaveLength(687); // 666 retained + 20 pending + this uncertain message.
        fs.writeFileSync(path.join(state, "configured"), "ready");
        {
          const deadline = Date.now() + 10_000;
          while (!fs.existsSync(path.join(state, "guard-ready")) && Date.now() < deadline) await Bun.sleep(20);
          expect(fs.existsSync(path.join(state, "guard-ready"))).toBe(true);
          if (legacyGuard) {
            publishHotStateAuthority(state, "fencing", candidate.revision, { retirementOwner: captureProcessIdentity(process.pid) });
            await Bun.sleep(8_500);
            expect(processIdentityStatus(owner)).toBe("alive");
            publishHotStateAuthority(state, "sqlite", candidate.revision, { activationOwner: owner });
          }
        }
        rollbackStarted = performance.now();
      },
      dockerScript: `#!/bin/sh
set -eu
if [ "$1 $2" = "container inspect" ] && [ "$3" = "--format" ]; then exec /usr/bin/docker "$@"; fi
if [ "$1 $2" = "container stop" ]; then
  echo "$*" >> "$FAKE_DOCKER_LOG"
  /usr/bin/docker "$@"
  # Lose the acknowledgement after the real stop. Only a read may follow.
  exec sleep 60
fi
if [ "$1 $2" = "container wait" ]; then
  echo "$*" >> "$FAKE_DOCKER_LOG"
  exec /usr/bin/docker "$@"
fi
if [ "$1" = exec ]; then exec /usr/bin/docker "$@"; fi
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = inspect ]; then echo running; exit 0; fi
if [ "$1" = start ]; then exit 0; fi
exit 1
`,
    });
    console.info(JSON.stringify({ managedRollback: { legacyGuard, adapterMs: performance.now() - rollbackStarted,
      exit: result.code, owner: processIdentityStatus(owner), native: processIdentityStatus(nativeIdentity) } }));
    if (result.code !== 0) {
      console.error(result.stderr);
      console.error((await docker("/usr/bin/docker", ["logs", container!], { timeout: 2_000 })).stderr);
    }
    expectAdapterSuccess(result);
    if (!legacyGuard) expect(result.dockerCalls).toEqual([`container stop -t 5 ${container}`, `container wait ${container}`]);
    expect(result.target).toEqual(previous);
    expect(result.authority?.checkpoint).toBeDefined();
    expect(retainedRows(result.state)).toEqual(retainedBefore);
    expect(processIdentityStatus(owner)).toBe("dead");
    expect(processIdentityStatus(nativeIdentity)).toBe("alive");
    const boundaries = fs.readdirSync(path.join(result.state, "deployments")).filter(file => file.startsWith("retirement-"));
    expect(boundaries).toHaveLength(1);
    const boundary = JSON.parse(fs.readFileSync(path.join(result.state, "deployments", boundaries[0]!), "utf8"));
    expect(boundary.hosts).toHaveLength(1);
    expect(boundary.deliveries).toMatchObject([{ clientMessageId: "original-message-key", state: "delivery-uncertain" }]);
    const retained = new AgentRegistry(path.join(result.state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    try { expect(Object.values(retained.readOnlySnapshot().heldDeliveries).find(row => row.clientMessageId === "original-message-key")).toMatchObject({ clientMessageId: "original-message-key", text: "Original task remains uncertain", state: "delivery-uncertain" }); }
    finally { retained.close(); }
  } finally {
    if (nativeIdentity && processIdentityStatus(nativeIdentity) === "alive") process.kill(nativeIdentity.pid, "SIGKILL");
    if (container) await docker("/usr/bin/docker", ["container", "rm", "-f", container], { timeout: 10_000 });
    await server.stop(true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 90_000);
}

/* The deploy of 2026-11-26: the fence checkpoint ran past its budget, and the
   record held the worker's lock diagnostics in place of that refusal. */
test("a refused promote records the refusal behind the diagnostics its checkpoint printed", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-promote-refusal-"));
  mirrorSandboxes.push(sandbox);
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  initializeHotStateFixture(state, sqliteIncumbent);
  fs.writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const diagnostics = [
    "[state lease-hold] {", "  collection: \"pipelines_archive\",", "  operation: \"pipelines_archive.mutation\",", "  heldMs: 4579,", "}",
    ...["tasks", "board", "accounts"].map((subject) => `[blocking-wait] ${JSON.stringify({ site: "state-write-lock",
      stateWait: { callSite: "state.mirror.demotion", reason: "sqlite", outcome: "success", attempts: 1 },
      role: "runtime-host", durationMs: 883.8, synchronous: false, subject })}`),
  ].join("\n");
  expect(diagnostics.length).toBeGreaterThan(500);
  const wrapper = path.join(sandbox, "adapter.sh");
  fs.writeFileSync(wrapper, `#!/bin/sh
export HOME='${sandbox}' XDG_CONFIG_HOME='${path.join(sandbox, "config")}' LLV_STATE_DIR='${state}' LLV_VIEWER_PORT=1
export PATH='${bin}':"$PATH"
cat >&2 <<'DIAGNOSTICS'
${diagnostics}
DIAGNOSTICS
exec '${process.execPath}' '${adapter}' "$1"
`, { mode: 0o700 });
  const host = HostCommandViewerDeploymentAdapter.fromExecutable(wrapper, {
    stateFile: path.join(sandbox, "adapter-process.json"), log: () => {},
  });
  /* A writer that does not let go keeps the checkpoint worker waiting. */
  const holder = new Database(path.join(state, "state.sqlite"));
  try {
    holder.exec("BEGIN IMMEDIATE");
    const refusal = await host.promote(sqliteCandidate("3".repeat(40), "deploy-refusal"))
      .then(() => "promoted", (error: Error) => error.message);
    expect(refusal).toStartWith(`hot-state fence checkpoint for release ${sqliteIncumbent.revision.slice(0, 12)} failed: `
      + "the backup worker ran past 25000 ms and was stopped");
    expect(refusal).toMatch(/origin=adapter-fallback collection=flows elapsed=\d+ms prior-bytes=unknown outcome=timeout$/);
  } finally {
    holder.close();
  }
  expect(readHotStateAuthority(state)).toMatchObject({ mode: "sqlite", releaseRevision: sqliteIncumbent.revision });
}, 60_000);

/* Rollback readiness against a previous release that is restarting. */
async function rollbackAgainst(options: {
  healthyAfterRounds: number;
  releaseReady?: boolean;
  servingActivationReady?: boolean;
  dockerScript?: string;
  environment?: Record<string, string>;
}) {
  let rounds = 0;
  const candidate = sqliteCandidate("b".repeat(40), "deploy-rollback-source");
  let startingAuthority: ReturnType<typeof readHotStateAuthority>;
  let stateDirectory: string;
  let changedDuringProbe = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!hotStateSqliteWriterReady(stateDirectory, { [HOT_STATE_RELEASE_REVISION_ENV]: candidate.revision })
        || readHotStateAuthority(stateDirectory)?.epoch !== startingAuthority?.epoch
        || JSON.parse(fs.readFileSync(path.join(stateDirectory, "viewer-release.json"), "utf8")).mcpRuntime?.revision !== candidate.revision) {
        changedDuringProbe = true;
      }
      const pathname = new URL(request.url).pathname;
      const capability = pathname === "/api/runtime/deployments/capabilities/v1";
      if (capability) rounds += 1;
      const headers = { connection: "close" };
      if (rounds <= options.healthyAfterRounds) return new Response("Internal Server Error", { status: 500, headers });
      if (capability) return Response.json({ capability: "viewer-deployments", version: 1,
        registryBackendMode: "sqlite", releaseReady: options.releaseReady ?? true,
        servingActivationReady: options.servingActivationReady ?? true }, { headers });
      if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true", { headers });
      return new Response('<script src="/_next/static/app.js"></script>', { headers: { ...headers, "content-type": "text/html" } });
    },
  });
  const previous = { ...release, container: "viewer-restarting", image: "viewer:restarting", endpoint: `http://127.0.0.1:${server.port}` };
  try {
    const result = await runAction({
      action: "rollback",
      input: { previous, candidate, previousMcpRuntime: {
        source: "legacy", revision: "8".repeat(40), releaseId: null, artifactDigest: "8".repeat(64), stagedAt: null,
      } },
      snapshots: [previous.container],
      setupState: state => {
        initializeHotStateFixture(state, candidate);
        stateDirectory = state;
        startingAuthority = readHotStateAuthority(state);
      },
      environment: options.environment,
      dockerScript: options.dockerScript ?? `#!/bin/sh
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then printf 'running\n'; exit 0; fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
`,
    });
    return { ...result, candidate, startingAuthority: startingAuthority!, rounds, changedDuringProbe };
  } finally {
    server.stop(true);
  }
}

test("rollback waits past 30 attempts for the previous release to finish restarting", async () => {
  const result = await rollbackAgainst({ healthyAfterRounds: 34 });
  expectAdapterSuccess(result);
  expect(JSON.parse(result.stdout)).toMatchObject({ action: "restore", durable: true });
}, 90_000);

test("rollback keeps waiting while the supervisor restarts an exited previous release", async () => {
  /* Running when it is started, exited for the next two looks, then back. */
  const result = await rollbackAgainst({ healthyAfterRounds: 0, dockerScript: `#!/bin/sh
if [ "$1 $2" = "container inspect" ]; then exit 0; fi
if [ "$1" = "inspect" ]; then
  echo look >> "$FAKE_DOCKER_LOG"
  case $(grep -c look "$FAKE_DOCKER_LOG") in 2|3) printf 'restarting\n' ;; *) printf 'running\n' ;; esac
  exit 0
fi
if [ "$1" = "start" ]; then exit 0; fi
exit 1
` });
  expectAdapterSuccess(result);
  expect(result.dockerCalls.filter((call) => call === "look").length).toBeGreaterThanOrEqual(4);
}, 30_000);

test("rollback of an unhealthy standby preserves traffic, MCP and writer authority", async () => {
  const result = await rollbackAgainst({
    healthyAfterRounds: Number.MAX_SAFE_INTEGER,
    environment: { LLV_ROLLBACK_READINESS_TIMEOUT_MS: "1500" },
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("candidate readiness timed out");
  expect(result.stderr).toContain("HTTP 500");
  expect(result.rounds).toBeGreaterThan(0);
  expect(result.changedDuringProbe).toBe(false);
  // The target carries both stable traffic and the managed MCP publication.
  expect(result.target).toEqual(result.candidate);
  expect(result.authority).toEqual(result.startingAuthority);
  expect(result.releaseSwitchIntentExists).toBe(false);
}, 30_000);

test("rollback refuses a standby whose serving activation is incomplete", async () => {
  const result = await rollbackAgainst({
    healthyAfterRounds: 0,
    // A passive port can report releaseReady=true; only serving activation
    // proves the stateful startup ran before rollback publication.
    releaseReady: true,
    servingActivationReady: false,
    environment: { LLV_ROLLBACK_READINESS_TIMEOUT_MS: "1500" },
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("serving activation is incomplete");
  expect(result.changedDuringProbe).toBe(false);
  expect(result.target).toEqual(result.candidate);
  expect(result.authority).toEqual(result.startingAuthority);
  expect(result.releaseSwitchIntentExists).toBe(false);
}, 30_000);
