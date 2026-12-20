import { flowStateCollectionSeed } from "../flows/store";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "../processIdentity";
import { signalFixtureIdentity } from "../testing/fixtureProcess";
import { HOT_STATE_BACKEND, HOT_STATE_RELEASE_REVISION_ENV, markHotStateActivationReady, publishHotStateAuthority, readHotStateAuthority } from "../state/hotStateAuthority";
import { initializeStateCollections } from "../state/sqliteStateStore";
import { workflowStateCollectionSeed } from "../workflows/store";
import type { ViewerReleaseIdentity } from "../runtime/contracts";
import { viewerComposeSnapshotName } from "../../runtime-host/deploymentArtifacts";
import { ViewerDeploymentCoordinator } from "../../runtime-host/deployment";
import { FakeDeploymentAdapter, healthy } from "../../runtime-host/fixtures/fakeDeploymentAdapter";
import { RuntimeJournal } from "../../runtime-host/journal";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { settlePipelineStopReadLanes } from "./controllerStopRead";
import { BUILD_ONLY, createPipelineFromRequest, expect, fs, path, realWorktreeLane, spyOn, test } from "./engine.fixture";
import { latch, until, withControllerAuditState } from "./fixtures/ownedStageControl";
import { findControllerPipeline, pipelineStateCollectionSeeds, withPipelineMutation } from "./store";
import { settleProvisioningJobsForTests } from "./provisioningJob";
import type { ProvisionControllerFixture } from "./fixtures/provisionControllerProcess";
import { driveProvisioning, fixtureLaunchCount, incompleteInstallerCensusRetryAt, replaceFixtureFile, startFixtureController, waitForFixture } from "./fixtures/provisioningJob.fixture";
import { removeProvisioningFixture, seedProvisioningPackage } from "../../../scripts/verify-provisioning-release.mjs";

const legacyTree = process.env.LLV_PROVISION_LEGACY_TREE;
const legacyRevision = "3027b5bfc739eb3fcb996dba66ffa5f018815c65";
const activeRevision = "b".repeat(40);

function fixtureRelease(revision: string, endpoint: string, source: "managed" | "legacy"): ViewerReleaseIdentity {
  return {
    revision, container: `viewer-${source}`, image: `viewer:${source}`, endpoint, hotStateBackend: HOT_STATE_BACKEND,
    mcpRuntime: { revision, source, releaseId: source === "managed" ? "fixture-managed" : null, artifactDigest: revision[0]!.repeat(64),
      stagedAt: source === "managed" ? "2026-01-01T00:00:00.000Z" : null },
  };
}

function switchFixture(root: string, current: ViewerReleaseIdentity, standby: ViewerReleaseIdentity, docker: string) {
  const state = process.env.LLV_STATE_DIR!;
  initializeStateCollections(path.join(state, "state.sqlite"), [flowStateCollectionSeed(), ...pipelineStateCollectionSeeds(), workflowStateCollectionSeed()]);
  const target = path.join(state, "viewer-release.json");
  fs.writeFileSync(target, JSON.stringify(current));
  const authority = publishHotStateAuthority(state, "sqlite", current.revision);
  const bin = path.join(root, "deploy-commands");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "docker"), docker, { mode: 0o700 });
  const compose = path.join(state, "deployments", "compose");
  fs.mkdirSync(compose, { recursive: true });
  fs.writeFileSync(path.join(compose, viewerComposeSnapshotName(standby.container)), JSON.stringify({ services: { viewer: {
    build: null, command: null, entrypoint: null, environment: {}, group_add: [], image: standby.image, labels: {},
    network_mode: "host", pid: "host", privileged: false, profiles: [], restart: "unless-stopped",
    "user": "1000:1000", volumes: [], working_dir: "/app",
  } } }));
  return {
    state, target, authority,
    readTarget: () => JSON.parse(fs.readFileSync(target, "utf8")) as ViewerReleaseIdentity,
    run(action: "promote" | "rollback", options: { preload?: string; env?: NodeJS.ProcessEnv } = {}) {
      const input = action === "promote" ? { candidate: standby }
        : { previous: standby, candidate: current, previousMcpRuntime: standby.mcpRuntime };
      const child = Bun.spawn([process.execPath, "--no-env-file", ...(options.preload ? ["--preload", options.preload] : []),
        "scripts/runtime-host-viewer-adapter.ts", action], {
        env: { ...process.env, ...options.env, PATH: bin + path.delimiter + process.env.PATH,
          LLV_DEPLOYMENT_ADAPTER_PROTOCOL: "1", LLV_VIEWER_DEPLOY_TARGET: target, LLV_VIEWER_PORT: "1",
          LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS: "1000", LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS: "8000",
          LLV_ROLLBACK_READINESS_TIMEOUT_MS: "4000",
        },
        stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "pipe", timeout: 28_000,
      });
      const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { child, result };
    },
  };
}

test.skipIf(process.platform !== "linux" || !legacyTree).each([
  "crash before launcher", "initializing registration", "launcher timeout without Viewer",
  "Viewer command timeout", "Viewer step expiry", "Viewer step expiry then forward restart", "launcher output limit",
  "suspended launcher", "escaped descendant", "wall-clock jump", "adapter past rollback deferral",
] as const)("add writer rollback cut: %s", cut => withControllerAuditState(async () => {
  const { h, git, repo, root } = await realWorktreeLane("add-writer-rollback", BUILD_ONLY as never);
  const { patchPipeline } = await import("./engine");
  const { settleProvisioningJobsForTests } = await import("./provisioningJob");
  const writerEntries = path.join(root, "writer-entries");
  const escapedEntry = path.join(root, "escaped-entry");
  const release = path.join(root, "release-add");
  const produceOutput = path.join(root, "produce-output");
  const launches = path.join(root, "first-children");
  const end = path.join(root, "controller-end");
  const wallFile = path.join(root, "wall-time");
  const monotonicFile = path.join(root, "monotonic-time");
  const commands = path.join(root, "commands");
  const setWall = (ms: number) => replaceFixtureFile(wallFile, new Date(ms).toISOString());
  const setMono = (ms: number) => replaceFixtureFile(monotonicFile, String(ms));
  const entries = () => fs.existsSync(writerEntries) ? fs.readFileSync(writerEntries, "utf8").trim().split("\n").filter(Boolean) : [];
  const controllers: ReturnType<typeof startFixtureController>[] = [];
  const nativeGit = Bun.which("git", { PATH: "/usr/bin:/bin" })!;
  fs.mkdirSync(commands);
  fs.writeFileSync(path.join(commands, "git"), `#!/bin/bash
set -eu
if [[ " $* " != *" worktree add "* || " $* " != *" $FIXTURE_CHECKOUT "* ]]; then
  exec "$FIXTURE_GIT" "$@"
fi
if [[ -s "$FIXTURE_WRITERS" ]]; then
  printf '%s %s\\n' "$$" "$PPID" >> "$FIXTURE_WRITERS"
  [[ -e "$FIXTURE_RELEASE_ADD" ]] || exit 91
  exec "$FIXTURE_GIT" "$@"
fi
if [[ "$FIXTURE_ADD_CUT" == "initializing registration" ]]; then
  "$FIXTURE_GIT" "$@" --no-checkout
  "$FIXTURE_GIT" worktree lock --reason initializing "$FIXTURE_CHECKOUT"
fi
if [[ "$FIXTURE_ADD_CUT" == "escaped descendant" ]]; then
  setsid /bin/bash -c '
    printf "%s\\n" "$$" > "$FIXTURE_ESCAPED"
    end=$((SECONDS + 75))
    until [[ -e "$FIXTURE_RELEASE_ADD" ]]; do
      [[ $SECONDS -lt $end ]] || exit 81
      sleep 0.05
    done' </dev/null >/dev/null 2>&1 &
fi
printf '%s %s\\n' "$$" "$PPID" >> "$FIXTURE_WRITERS"
end=$((SECONDS + 75))
until [[ -e "$FIXTURE_RELEASE_ADD" ]]; do
  [[ $SECONDS -lt $end ]] || exit 82
  if [[ -e "$FIXTURE_PRODUCE_OUTPUT" ]]; then head -c 9000000 /dev/zero; exit 83; fi
  sleep 0.05
done
[[ "$FIXTURE_ADD_CUT" != "initializing registration" ]] || exit 81
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
  const lane = (await createPipelineFromRequest({ task: "Reconcile the admitted worktree writer after a release cut",
    repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
  const env = { PATH: commands + path.delimiter + process.env.PATH!, FIXTURE_GIT: nativeGit, FIXTURE_CHECKOUT: lane.worktreeDir,
    FIXTURE_WRITERS: writerEntries, FIXTURE_RELEASE_ADD: release, FIXTURE_ADD_CUT: cut, FIXTURE_ESCAPED: escapedEntry,
    FIXTURE_PRODUCE_OUTPUT: produceOutput };
  const start = (input: Partial<Omit<ProvisionControllerFixture, "state">> = {}, tree?: string) => {
    const controller = startFixtureController({ lane: lane.id, launches, end, wallFile, ...input }, tree, env);
    controllers.push(controller);
    return controller;
  };
  const read = () => findControllerPipeline(lane.id);
  const longTimer = cut === "launcher timeout without Viewer" || cut === "Viewer command timeout";
  const stepExpiry = cut.startsWith("Viewer step expiry");
  const parkFirst = cut === "suspended launcher" || cut === "escaped descendant" || cut === "wall-clock jump";
  let launcher: number | undefined;
  let launcherStart: string | undefined;
  // Job-control signals reach the launcher only while it is the recorded process.
  let launcherIdentity: ProcessIdentity | undefined;
  let gitPid: number | undefined;
  let gitStart: string | undefined;
  let descendant: number | undefined;
  let descendantStart: string | undefined;
  let fence = "";
  const fenceFree = () => Bun.spawnSync(["flock", "-n", fence, "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  try {
    setWall(cut === "adapter past rollback deferral" ? 1_800_000_000_000 : Date.now());
    setMono(0);
    const first = start({ monotonicFile, timeoutMs: longTimer ? 76_000 : 28_000,
      ...(cut === "crash before launcher" ? { crashBeforeAdd: true } : {}) });
    const outgoingOwner = captureProcessIdentity(first.child.pid);
    if (cut === "crash before launcher") expect(await first.child.exited, await first.output).toBe(84);
    else {
      await waitForFixture(() => entries().length === 1, "native Git entry");
      [gitPid, launcher] = entries()[0]!.split(" ").map(Number);
      launcherStart = processStart(launcher!);
      launcherIdentity = captureProcessIdentity(launcher!);
      gitStart = processStart(gitPid!);
      expect(launcherStart).toBeTruthy();
      expect(gitStart).toBeTruthy();
    }
    const observedWriterAt = performance.now();
    const admitted = (await read())!;
    const add = admitted.provisioningJob!.admittedAdd!;
    const rollbackWait = admitted.provisioningWait!;
    const horizon = Date.parse(rollbackWait.retryAfter);
    expect(horizon - add.since).toBe(300_000);
    expect(admitted.runs[0]?.attempts).toHaveLength(0);
    fence = path.join(process.env.LLV_STATE_DIR!, "controller-locks", "add", String(add.stripe));
    expect(fenceFree()).toBe(cut === "crash before launcher");
    if (cut === "crash before launcher") {
      expect(entries()).toEqual([]);
      expect(fs.existsSync(lane.worktreeDir)).toBe(false);
    }
    if (cut === "initializing registration") {
      expect(await git(repo, "worktree", "list", "--porcelain")).toContain("locked initializing");
      expect(fs.existsSync(path.join(lane.worktreeDir, ".gitignore"))).toBe(false);
    }
    if (cut === "escaped descendant") {
      await waitForFixture(() => fs.existsSync(escapedEntry) && fs.statSync(escapedEntry).size > 0, "escaped writer identity");
      descendant = Number(fs.readFileSync(escapedEntry, "utf8"));
      descendantStart = processStart(descendant);
      expect(descendantStart).toBeTruthy();
    }
    if (cut === "suspended launcher" || cut === "Viewer command timeout") expect(signalFixtureIdentity(launcherIdentity!, "SIGSTOP")).toBe(true);
    if (stepExpiry || cut === "escaped descendant") setMono(60_000);
    if (cut === "launcher output limit") fs.writeFileSync(produceOutput, "");
    if (stepExpiry || cut === "escaped descendant" || cut === "Viewer command timeout" || cut === "launcher output limit") {
      await waitForFixture(() => processStart(gitPid!) !== gitStart && processStart(launcher!) !== launcherStart,
        "Viewer reaps its launcher's Git group", longTimer ? 68_000 : 5_000);
    }
    if (cut === "Viewer step expiry") {
      await waitForFixture(async () => (await read())?.provisioningJob?.admittedAdd?.previousWait?.rounds === 1,
        "expired step records a transient retry alongside the rollback deferral");
    }
    await first.stop("SIGKILL");
    if (cut === "launcher timeout without Viewer") {
      expect(processStart(gitPid!)).toBe(gitStart);
      expect(fenceFree()).toBe(false);
      await waitForFixture(() => fenceFree(), "autonomous add launcher timeout", 68_000);
      expect(processStart(gitPid!)).not.toBe(gitStart);
      expect(processStart(launcher!)).not.toBe(launcherStart);
    }
    if (stepExpiry || longTimer || cut === "launcher output limit") expect(fenceFree()).toBe(true);
    if (longTimer) {
      expect(performance.now() - observedWriterAt).toBeGreaterThan(57_000);
      expect(performance.now() - observedWriterAt).toBeLessThan(65_000);
    }
    if (cut === "adapter past rollback deferral") {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/api/runtime/deployments/capabilities/v1") {
          return Response.json({ capability: "viewer-deployments", version: 1, registryBackendMode: "sqlite", releaseReady: true, servingActivationReady: true });
        }
        if (pathname === "/_next/static/app.js") return new Response("self.__viewer=true");
        return new Response('<script src="/_next/static/app.js"></script>');
      } });
      try {
        const previous = fixtureRelease(legacyRevision, server.url.origin, "legacy");
        const candidate = fixtureRelease(activeRevision, "http://127.0.0.1:1", "managed");
        const incumbent = { id: "d".repeat(64), image: previous.image, revision: previous.revision, managed: "1",
          startedAt: "2026-01-01T00:00:00.000Z", status: "running" };
        const deployment = switchFixture(root, candidate, previous, `#!/bin/sh
set -eu
case "$1 $2" in
  "container inspect") if [ "\${3:-}" = --format ]; then printf '%s\\n' '${JSON.stringify(incumbent)}'; fi ;;
  "inspect --format") printf 'running\\n' ;;
  "logs "*) ;;
  *) exit 1 ;;
esac
`);
        publishHotStateAuthority(deployment.state, "sqlite", candidate.revision, { activationOwner: outgoingOwner });
        expect(processIdentityStatus(outgoingOwner)).toBe("dead");
        setWall(horizon + 60_000);
        const refused = await deployment.run("rollback").result;
        expect(refused[0], refused[2]).toBe(1);
        expect(refused[2]).toContain("native provisioning writer holds the add fence");
        expect(deployment.readTarget()).toEqual(candidate);
        expect(readHotStateAuthority(deployment.state)).toMatchObject({ mode: "fencing", releaseRevision: candidate.revision });
        expect(fenceFree()).toBe(false);
        expect(entries()).toHaveLength(1);
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);

        fs.writeFileSync(release, "");
        await waitForFixture(fenceFree, "native add exit before retrying rollback");
        const restored = await deployment.run("rollback").result;
        expect(restored[0], restored[2]).toBe(0);
        expect(deployment.readTarget()).toEqual(previous);
        // Rollback publication only restores authority. The legacy controller
        // remains responsible for its own adoption dispatch after startup.
        expect(entries()).toHaveLength(1);
        const old = startFixtureController({ lane: lane.id, launches, end, wallFile }, legacyTree!, {
          ...env, [HOT_STATE_RELEASE_REVISION_ENV]: previous.revision,
        });
        controllers.push(old);
        expect(await old.child.exited, await old.output).toBe(0);
        await waitForFixture(() => entries().length === 2, "legacy controller adoption dispatch");
        expect(entries()).toHaveLength(2);
        expect((await read())?.runs[0]?.attempts).toHaveLength(1);
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
      } finally { server.stop(true); }
      return;
    }
    if (cut === "escaped descendant") {
      expect(processStart(descendant!)).toBe(descendantStart);
      expect(fenceFree()).toBe(false);
    }
    if (cut === "wall-clock jump") setWall(add.since + 180_000);
    const peer = (await createPipelineFromRequest({ task: "Launch another lane during the add deferral",
      repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    const old = start({ lane: peer.id }, legacyTree!);
    expect(await old.child.exited, await old.output).toBe(0);
    expect(fixtureLaunchCount(launches, peer.worktreeDir)).toBe(1);
    expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
    expect(entries()).toHaveLength(cut === "crash before launcher" ? 0 : 1);
    expect((await read())?.provisioningWait?.retryAfter).toBe(rollbackWait.retryAfter);
    if (parkFirst) {
      if (process.env.LLV_PROVISION_UNSAFE_ROLLBACK_CONTROL === "1") {
        setWall(horizon);
        const unsafe = start({}, legacyTree!);
        await waitForFixture(() => entries().length >= 2, "pre-v1 dispatch past the deferral");
        expect(entries()).toHaveLength(1);
        await unsafe.stop();
        return;
      }
      if (cut !== "wall-clock jump") setWall(add.since + 64_999);
      const forward = start();
      if (cut !== "wall-clock jump") {
        await waitForFixture(async () => (await read())?.provisioningJob?.status === "waiting", "writer wait just before its cutoff");
        expect((await read())?.provisioningJob).toMatchObject({
          step: "waitingForCheckoutWriter", since: add.since, deadlineAt: add.since + 65_000,
        });
        setWall(add.since + 65_000);
      }
      await waitForFixture(async () => (await read())?.state === "needs_decision", "park while native writer remains");
      expect((await read())?.stateDetail).toBe("checkout-writer-unverified");
      expect(fenceFree()).toBe(false);
      await forward.stop();
      setWall(horizon);
      const peerAfterPark = (await createPipelineFromRequest({ task: "Launch a peer during supported rollback",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      const rollback = start({ lane: peerAfterPark.id }, legacyTree!);
      expect(await rollback.child.exited, await rollback.output).toBe(0);
      expect(fixtureLaunchCount(launches, peerAfterPark.worktreeDir)).toBe(1);
      expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
      expect(entries()).toHaveLength(1);
    }
    let initializingSuccessor: ReturnType<typeof startFixtureController> | undefined;
    if (cut === "initializing registration") {
      initializingSuccessor = start();
      await waitForFixture(async () => (await read())?.provisioningJob?.step === "waitingForCheckoutWriter",
        "forward reader preserves the live initializing registration");
      expect((await read())?.provisioningJob?.since).toBe(add.since);
      expect(await git(repo, "worktree", "list", "--porcelain")).toContain("locked initializing");
      expect(entries()).toHaveLength(1);
    }
    fs.writeFileSync(release, "");
    if (cut === "suspended launcher") signalFixtureIdentity(launcherIdentity!, "SIGCONT");
    await waitForFixture(() => fenceFree(), "independent add exit proof");
    if (parkFirst) {
      const retried = await patchPipeline(lane.id, { action: "retry-stage" }, h.ports);
      expect(retried.pipeline?.state).toBe("provisioning");
    }
    const useLegacy = longTimer || cut === "Viewer step expiry" || cut === "launcher output limit";
    if (useLegacy) setWall(horizon);
    if (cut === "Viewer step expiry then forward restart") setWall((await read())?.provisioningJob?.retryAt ?? add.since);
    if (initializingSuccessor) setWall(add.since + 5_000);
    const last = initializingSuccessor ?? start({}, useLegacy ? legacyTree : undefined);
    expect(await last.child.exited, await last.output).toBe(0);
    if (useLegacy) {
      expect((await read())?.provisioningWait).toBeUndefined();
      delete h.ports.provisionExec;
      await driveProvisioning(h.ports, async () => (await read())?.provisioningJob === undefined);
    }
    expect((await read())?.provisioningJob).toBeUndefined();
    expect((await read())?.provisioningWait).toBeUndefined();
    expect((await read())?.runs[0]?.attempts).toHaveLength(1);
    expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
    expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(admitted.baseRef);
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("locked initializing");
    expect(entries()).toHaveLength(useLegacy || cut === "escaped descendant" || cut === "Viewer step expiry then forward restart" ? 2 : 1);
  } finally {
    fs.writeFileSync(release, "");
    fs.writeFileSync(end, "");
    if (launcherIdentity !== undefined) signalFixtureIdentity(launcherIdentity, "SIGCONT");
    for (const controller of controllers) await controller.stop();
    if (fence) await waitForFixture(fenceFree, "fixture add fence cleanup");
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 105_000);

test.skipIf(process.platform !== "linux" || !legacyTree)("installed host retires pre-v1 before admitting provisioning", () =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("release-switch-install", BUILD_ONLY as never);
    const previous = fixtureRelease(legacyRevision, "http://127.0.0.1:1", "legacy");
    const candidate = fixtureRelease(activeRevision, "http://127.0.0.1:2", "managed");
    const launches = path.join(root, "first-children");
    const end = path.join(root, "controller-end");
    const held = path.join(root, "installer-held");
    const release = path.join(root, "installer-release");
    const dispatched = path.join(root, "legacy-installer-dispatches");
    const stopRequested = path.join(root, "docker-stop-requested");
    const stopped = path.join(root, "docker-stopped");
    const container = { id: "d".repeat(64), revision: previous.revision, image: previous.image, managed: "1" };
    let supplier: (() => Promise<void>) | undefined;
    let old: ReturnType<typeof startFixtureController> | undefined;
    let peer: ReturnType<typeof startFixtureController> | undefined;
    let promote: ReturnType<ReturnType<typeof switchFixture>["run"]> | undefined;
    let hostJournal: RuntimeJournal | undefined;
    try {
      supplier = await seedProvisioningPackage(repo, root, process.env, process.execPath, undefined, "fixture-private");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "Legacy private install fixture");
      await git(repo, "push", "origin", "main");
      const lane = (await createPipelineFromRequest({ task: "Hold the original release before installer dispatch",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      const deployment = switchFixture(root, previous, candidate, `#!/bin/sh
set -eu
case "$1 $2" in
  "container inspect")
    if [ "\${3:-}" = --format ]; then
      running=true
      [ ! -e "$FIXTURE_STOPPED" ] || running=false
      printf '%s,"running":%s}\\n' '${JSON.stringify(container).slice(0, -1)}' "$running"
    fi
    ;;
  "container stop")
    : > "$FIXTURE_STOP_REQUESTED"
    while [ ! -e "$FIXTURE_STOPPED" ]; do sleep 0.02; done
    ;;
  "exec --user") ;;
  "inspect --format") printf 'exited\\n' ;;
  *) exit 1 ;;
esac
`);
      const { AgentRegistry } = await import("../agent/registry");
      const registry = new AgentRegistry(path.join(deployment.state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
      try { registry.ensureConversation("codex", "/fixtures/retirement.jsonl", null); }
      finally { registry.close(); }
      old = startFixtureController({ lane: lane.id, launches, end,
        legacyInstallBarrier: { checkout: lane.worktreeDir, held, release, dispatched } }, legacyTree!, {
        [HOT_STATE_RELEASE_REVISION_ENV]: previous.revision, BUN_INSTALL_CACHE_DIR: path.join(root, "legacy-cache"),
      });
      await waitForFixture(() => fs.existsSync(held), "pre-v1 install held at the exec boundary");
      const owner = captureProcessIdentity(old.child.pid);
      publishHotStateAuthority(deployment.state, "sqlite", previous.revision,
        { activationReadyAt: deployment.authority.updatedAt, activationOwner: owner });

      // The Docker boundary is controlled, including its cgroup lookup. All
      // controller execution, the authority file and process exit are real.
      const preload = path.join(root, "docker-cgroup.ts");
      fs.writeFileSync(preload, `
        import fs from "node:fs";
        const read = fs.readFileSync;
        fs.readFileSync = (file, ...args) => file === "/proc/${owner.pid}/cgroup"
          ? "0::/docker-${container.id}.scope\\n" : read(file, ...args);
      `);
      // Drive the held install through the installed host coordinator. The
      // untracked pre-v1 host must hand off to the matching successor before
      // any promotion adapter can publish the candidate.
      hostJournal = new RuntimeJournal(path.join(root, "runtime-host.sqlite"));
      const hostAdapter = new FakeDeploymentAdapter();
      hostAdapter.current = previous;
      hostAdapter.currentMcp = previous.mcpRuntime!;
      const fakePromote = hostAdapter.promote.bind(hostAdapter);
      hostAdapter.buildCandidate = async () => candidate;
      hostAdapter.verifyCandidate = async value => healthy(value.endpoint);
      hostAdapter.promote = async value => {
        promote = deployment.run("promote", { preload, env: { NODE_ENV: "test", FIXTURE_STOP_REQUESTED: stopRequested, FIXTURE_STOPPED: stopped } });
        await waitForFixture(() => fs.existsSync(stopRequested) || promote!.child.exitCode !== null,
          "installed host adapter holds retirement before publication");
        expect(fs.existsSync(stopRequested)).toBe(true);
        expect(readHotStateAuthority(deployment.state)?.checkpoint).toMatchObject({ revisions: expect.any(Object) });
        expect(readHotStateAuthority(deployment.state)?.checkpoint?.provisioningStopped).toBeUndefined();
        expect(deployment.readTarget()).toEqual(previous);
        expect(processIdentityStatus(owner)).toBe("alive");
        expect(fs.existsSync(dispatched)).toBe(false);
        await old!.stop("SIGKILL");
        expect(processIdentityStatus(owner)).toBe("dead");
        fs.writeFileSync(stopped, "");
        await waitForFixture(() => deployment.readTarget().revision === candidate.revision, "candidate target publication");
        markHotStateActivationReady(deployment.state, readHotStateAuthority(deployment.state)!);
        const promoted = await promote!.result;
        expect(promoted[0], promoted[2]).toBe(0);
        return fakePromote(value);
      };
      const predecessor = new ViewerDeploymentCoordinator(hostJournal, hostAdapter, { pid: 10, startIdentity: "10:predecessor" }, {
        hostGeneration: () => ({ image: previous.image, revision: null }),
      });
      const receipt = await predecessor.requestViewerDeployment({ idempotencyKey: "pre-v1-installed-host-forward", revision: candidate.revision });
      if (receipt.state !== "accepted") throw new Error("pre-v1 deployment was not accepted");
      await predecessor.waitForDeployment(receipt.deploymentId);
      expect(hostJournal.viewerDeployment(receipt.deploymentId)).toMatchObject({ phase: "promoting", terminal: false });
      expect(hostAdapter.calls.some(call => call.startsWith("promote:"))).toBe(false);
      expect(hostAdapter.calls.some(call => call.startsWith("stage-host-successor:"))).toBe(true);
      expect(processIdentityStatus(owner)).toBe("alive");
      expect(fs.existsSync(dispatched)).toBe(false);

      const successor = new ViewerDeploymentCoordinator(hostJournal, hostAdapter, { pid: 11, startIdentity: "11:successor" }, {
        ownerAlive: () => false,
        hostGeneration: () => ({ image: candidate.image, revision: candidate.revision }),
      });
      await successor.recover();
      await successor.waitForDeployment(receipt.deploymentId);
      expect(hostAdapter.calls.filter(call => call.startsWith("promote:"))).toHaveLength(1);
      expect(fs.existsSync(dispatched)).toBe(false);

      const peerLane = (await createPipelineFromRequest({ task: "Start a peer on the promoted release",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      peer = startFixtureController({ lane: peerLane.id, launches, end }, undefined,
        { [HOT_STATE_RELEASE_REVISION_ENV]: candidate.revision });
      expect(await peer.child.exited, await peer.output).toBe(0);
      fs.writeFileSync(release, "");
      expect(fixtureLaunchCount(launches, peerLane.worktreeDir)).toBe(1);
      expect(fs.existsSync(dispatched)).toBe(false);
    } finally {
      await old?.stop("SIGKILL");
      await peer?.stop();
      fs.writeFileSync(stopped, "");
      await promote?.result;
      hostJournal?.close();
      await supplier?.();
      await settleProvisioningJobsForTests();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 75_000);

test.skipIf(!legacyTree).each(["no private tree", "partial private tree"] as const)(
  "pre-v1 reads the committed plan after origin moves with %s",
  privateTree =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("legacy-plan-readback", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    const held = latch(), release = latch();
    let predecessor: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    try {
      const partial = privateTree === "partial private tree";
      if (partial) {
        fs.appendFileSync(path.join(repo, ".gitignore"), "node_modules\n");
        fs.writeFileSync(path.join(repo, "package.json"), '{"name":"fixture-private","dependencies":{"local":"file:./missing-local"}}\n');
        await git(repo, "add", ".");
        await git(repo, "commit", "-m", "checkout-relative fixture inputs before rollback");
        await git(repo, "push", "origin", "main");
      }
      delete h.ports.provisionExec;
      h.ports.now = () => new Date().toISOString();
      const lane = (await createPipelineFromRequest({ task: "Use the committed checkout plan across releases", repoDir: repo,
        publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      h.ports.provisionToolchainReply = async (id, phase) => {
        if (id !== lane.id || phase !== "ready") return;
        held.resolve();
        await release.promise;
      };
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.worker !== undefined);
      await until(held.promise);
      await settleProvisioningJobsForTests();
      release.resolve();
      const stopped = (await findControllerPipeline(lane.id))!;
      expect(stopped.provisioningJob?.admittedAdd).toBeUndefined();
      expect(stopped.provisioningWait).toBeUndefined();
      const planned = stopped.provisioningJob?.plan?.expectedHead;
      expect(stopped.baseRef).toBe(planned!);
      const modules = path.join(lane.worktreeDir, "node_modules");
      const unchecked = path.join(modules, "unfinished");
      if (partial) {
        fs.mkdirSync(modules);
        fs.writeFileSync(unchecked, "partial installation");
      }
      await git(repo, "commit", "--allow-empty", "-m", "move origin after the selected checkout");
      await git(repo, "push", "origin", "main");
      expect(await git(repo, "rev-parse", "HEAD")).not.toBe(planned!);
      const launches = path.join(root, "legacy-first-child");
      predecessor = Bun.spawn([process.execPath, "--no-env-file", "src/lib/pipelines/fixtures/provisionControllerProcess.ts"], {
        cwd: legacyTree!, env: { ...process.env, LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({
          lane: lane.id, state: process.env.LLV_STATE_DIR, launches, end: path.join(root, "end-legacy-controller"),
        }) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000,
      });
      const [code, stdout, stderr] = await Promise.all([predecessor.exited, new Response(predecessor.stdout).text(),
        new Response(predecessor.stderr).text()]);
      expect(code, stderr + stdout).toBe(0);
      expect(stdout.split("\n").filter(line => line.includes('"phase":"git-started","step":"fetch"'))).toHaveLength(0);
      expect(stdout.split("\n").filter(line => line.includes('"phase":"git-finished","step":"worktree-add","status":"failed"'))).toHaveLength(1);
      expect(fs.readFileSync(launches, "utf8").trim()).toBe(lane.worktreeDir);
      expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(planned!);
      if (partial) {
        expect(fs.readFileSync(unchecked, "utf8")).toBe("partial installation");
        expect(fs.existsSync(path.join(modules, ".delegatus-install-receipt.json"))).toBe(false);
        expect(fs.existsSync(path.join(modules, "local"))).toBe(false);
      }
      expect((await findControllerPipeline(lane.id))?.provisioningJob?.token).toBe(stopped.provisioningJob?.token);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob === undefined);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
    } finally {
      release.resolve();
      if (predecessor && predecessor.exitCode === null && predecessor.signalCode === null) {
        predecessor.kill();
        await predecessor.exited;
      }
      await settleProvisioningJobsForTests();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 42_000);

test("a fresh controller applies the original checkout after a refused state admission", () => withControllerAuditState(async () => {
  const { h, git, repo, root } = await realWorktreeLane("apply-admission-refused", BUILD_ONLY as never);
  const { pipeline: lane } = await createPipelineFromRequest({ task: "Keep the verified checkout after apply refusal",
    repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports);
  const end = path.join(root, "controller-end"), launches = path.join(root, "first-children");
  const entered = path.join(root, "apply-verification-exited"), release = path.join(root, "release-verification");
  const start = (holdApply: boolean) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures", "provisionControllerProcess.ts")], {
      env: { ...process.env, LLV_PIPELINE_LOCK_WAIT_MS: "40", LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({
        lane: lane!.id, state: process.env.LLV_STATE_DIR, launches, end, ...(holdApply ? { applyBarrier: { entered, release } } : {}),
      }) }, stdout: "pipe", stderr: "pipe", timeout: 22_000,
    });
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() };
  };
  const held = latch(), unlock = latch();
  const first = start(true);
  let holder: Promise<void> | undefined;
  let second: ReturnType<typeof start> | undefined;
  try {
    const untilBarrier = performance.now() + 7_000;
    while (!fs.existsSync(entered)) {
      if (performance.now() >= untilBarrier) throw new Error("checkout verification did not reach the apply boundary");
      await Bun.sleep(15);
    }
    const pending = (await findControllerPipeline(lane!.id))!;
    expect(pending.provisioningJob?.step).toBe("applyingCheckout");
    expect(pending.runs[0]?.attempts).toHaveLength(0);
    holder = withPipelineMutation(async () => { held.resolve(); await unlock.promise; });
    await until(held.promise);
    fs.writeFileSync(release, "");
    await Bun.sleep(360);
    expect((await findControllerPipeline(lane!.id))?.provisioningJob?.status).toBe("awaitingApply");
    expect(fs.existsSync(launches)).toBe(false);
    first.child.kill("SIGKILL");
    await first.child.exited;
    unlock.resolve();
    await holder;
    expect(await first.stderr).toMatch(/"callSite":"state.lease"[^\n]*"outcome":"timeout"[^\n]*"refused":true/);
    await git(repo, "commit", "--allow-empty", "-m", "move origin after the refused apply");
    await git(repo, "push", "origin", "main");
    second = start(false);
    expect(await second.child.exited, await second.stderr).toBe(0);
    const final = (await findControllerPipeline(lane!.id))!;
    expect(final).toMatchObject({ state: "running", lastPassedCommit: pending.baseRef });
    expect(final.provisioningJob).toBeUndefined();
    expect(final.runs[0]?.attempts).toHaveLength(1);
    expect(await git(lane!.worktreeDir, "rev-parse", "HEAD")).toBe(pending.baseRef);
    expect(fs.readFileSync(launches, "utf8").trim()).toBe(lane!.worktreeDir);
    expect((await second.stdout).split("\n").filter(line => line.includes('"phase":"git-started","step":"worktree-add"'))).toHaveLength(0);
  } finally {
    unlock.resolve();
    await holder;
    fs.writeFileSync(release, "");
    fs.writeFileSync(end, "");
    for (const proc of [first, second]) {
      if (!proc) continue;
      if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill();
      await Promise.all([proc.child.exited, proc.stdout, proc.stderr]);
    }
    await removeProvisioningFixture(root);
  }
}), 32_000);

test("a fresh controller starts one child after the committed apply reply is lost", () => withControllerAuditState(async () => {
  const { h, git, repo, root } = await realWorktreeLane("apply-reply-lost", BUILD_ONLY as never);
  const lane = (await createPipelineFromRequest({ task: "Recover a committed apply after the Viewer exits",
    repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
  const launches = path.join(root, "first-children");
  const input = { lane: lane.id, launches, end: path.join(root, "end-controller") };
  const first = startFixtureController({ ...input, loseApplyReply: true });
  let successor: ReturnType<typeof startFixtureController> | undefined;
  try {
    expect(await first.child.exited, await first.output).toBe(83);
    const consumed = (await findControllerPipeline(lane.id))!;
    expect(consumed.state).toBe("running");
    expect(consumed.provisioningJob).toBeUndefined();
    expect(consumed.provisioningWait).toBeUndefined();
    expect(consumed.runs[0]?.attempts).toHaveLength(0);
    expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
    expect((await first.output).match(/"phase":"git-started","step":"worktree-add"/g)).toHaveLength(1);
    await git(repo, "commit", "--allow-empty", "-m", "move origin after the successful apply");
    await git(repo, "push", "origin", "main");
    successor = startFixtureController(input);
    expect(await successor.child.exited, await successor.output).toBe(0);
    expect(await successor.output).not.toContain('"phase":"git-started","step":"worktree-add"');
    const final = (await findControllerPipeline(lane.id))!;
    expect(final.lastPassedCommit).toBe(consumed.baseRef);
    expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(consumed.baseRef);
    expect(final.runs[0]?.attempts).toHaveLength(1);
    expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
  } finally {
    await first.stop();
    await successor?.stop();
    await removeProvisioningFixture(root);
  }
}), 40_000);

test.skipIf(process.platform !== "linux")("a slotless checkout waits for the live legacy frozen installer before handoff", () =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("live-legacy-installer", BUILD_ONLY as never);
    const requested = latch(), finish = latch();
    let hold = false;
    let supply: (() => Promise<void>) | undefined;
    let installer: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    try {
      supply = await seedProvisioningPackage(repo, root,
        { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "lockfile-cache") }, process.execPath,
        async () => { if (hold) { requested.resolve(); await finish.promise; } }, "fixture-private");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "frozen legacy install inputs");
      await git(repo, "push", "origin", "main");
      const expected = await git(repo, "rev-parse", "HEAD");
      const lane = (await createPipelineFromRequest({ task: "Wait for a legacy installer before writing any dependencies",
        repoDir: repo, baseRef: expected, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await git(repo, "worktree", "add", "-b", lane.branch, lane.worktreeDir, expected);
      const { recordWorktreeProvenance } = await import("./worktreeProvenance");
      expect(recordWorktreeProvenance(lane.worktreeDir, { creator: "pipeline", id: lane.id })).toBe(true);
      expect((await findControllerPipeline(lane.id))?.provisioningJob).toBeUndefined();
      hold = true;
      installer = Bun.spawn([process.execPath, "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile"], {
        cwd: lane.worktreeDir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 16_000,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "legacy-cache") },
      });
      const output = Promise.all([new Response(installer.stdout).text(), new Response(installer.stderr).text()]);
      await until(requested.promise, 5_000);
      delete h.ports.provisionExec;
      let wallOffset = 0;
      h.ports.now = () => new Date(Date.now() + wallOffset).toISOString();
      const advanceTo = (retryAt: number) => { wallOffset = Math.max(wallOffset, retryAt - Date.now()); };
      const drive = (done: (row: Awaited<ReturnType<typeof findControllerPipeline>>) => boolean, timeoutMs?: number) =>
        driveProvisioning(h.ports, async () => {
          const row = await findControllerPipeline(lane.id);
          if (done(row)) return true;
          const retryAt = incompleteInstallerCensusRetryAt(row?.provisioningJob);
          if (retryAt !== undefined) advanceTo(retryAt);
          return false;
        }, timeoutMs);
      const observed: string[] = [];
      h.ports.provisionToolchainReply = async (id, type, detail) => {
        if (id === lane.id && type === "dispatch" && detail) observed.push(detail);
      };
      await drive(row => row?.provisioningJob?.legacyWriter?.pid === installer!.pid);
      const waiting = (await findControllerPipeline(lane.id))!;
      expect(waiting.provisioningJob?.waitReason).toBe("private-install-writer-live (possible-writer)");
      expect(waiting.provisioningJob?.legacyWriter?.pid).toBe(installer.pid);
      expect(waiting.provisioningJob?.legacyWriter?.start).toMatch(/^\d+$/);
      expect(waiting.runs[0]?.attempts).toHaveLength(0);
      expect(observed).not.toContain("private-scratch");
      expect(fs.readdirSync(lane.worktreeDir).some(file => file.startsWith(".delegatus-dependencies-"))).toBe(false);
      hold = false;
      finish.resolve();
      expect(await installer.exited, (await output).join("\n")).toBe(0);
      const local = path.join(lane.worktreeDir, "node_modules");
      const inode = fs.statSync(local, { bigint: true }).ino;
      advanceTo(waiting.provisioningJob!.retryAt!);
      await drive(row => row?.runs[0]?.attempts[0]?.state === "running", 18_000);
      expect(fs.statSync(local, { bigint: true }).ino).toBe(inode);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
      expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(expected);
    } finally {
      finish.resolve();
      if (installer && installer.exitCode === null && installer.signalCode === null) {
        installer.kill();
        await installer.exited;
      }
      await (await import("./provisioningJob")).settleProvisioningJobsForTests();
      await supply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 32_000);

function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return ["Z", "X", "x"].includes(fields[0]!) ? undefined : fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

test.skipIf(process.platform !== "linux" || !legacyTree).each([
  "before directory creation", "after directory creation", "partial after exit", "expires with writer alive",
  "checkout-relative install", "after v1 staged stop and legacy finish", "after v1 staged stop and legacy partial exit",
] as const)("a complete legacy Viewer shutdown with its installer held %s", cut =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("legacy-viewer-shutdown", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    let supplier: (() => Promise<void>) | undefined;
    let old: ReturnType<typeof startFixtureController> | undefined;
    let baseline: ReturnType<typeof startFixtureController> | undefined;
    let initial: ReturnType<typeof startFixtureController> | undefined;
    let writer: number | undefined;
    let writerStart: string | undefined;
    let wall = Date.now();
    const writerLive = () => writer !== undefined && writerStart !== undefined && processStart(writer) === writerStart;
    const release = path.join(root, "release-installer");
    const pidFile = path.join(root, "legacy-installer");
    const afterStagedStop = cut.startsWith("after v1 staged stop");
    const relative = cut === "checkout-relative install";
    const beforeCreate = cut === "before directory creation" || relative;
    const partialExit = cut === "partial after exit" || cut === "after v1 staged stop and legacy partial exit";
    try {
      supplier = await seedProvisioningPackage(repo, root, process.env, process.execPath, undefined, "fixture-private");
      if (relative) {
        const pkg = path.join(repo, "package.json");
        const manifest = JSON.parse(fs.readFileSync(pkg, "utf8"));
        manifest.dependencies["fixture-local"] = "file:./packages/local";
        fs.writeFileSync(pkg, JSON.stringify(manifest));
        fs.mkdirSync(path.join(repo, "packages/local"), { recursive: true });
        fs.writeFileSync(path.join(repo, "packages/local/package.json"), '{"name":"fixture-local","version":"1.0.0"}\n');
        const lock = Bun.spawnSync([process.execPath, "--no-env-file", "install", "--lockfile-only", "--ignore-scripts"],
          { cwd: repo, stdout: "pipe", stderr: "pipe", timeout: 8_000 });
        expect(lock.exitCode, lock.stderr.toString()).toBe(0);
      }
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "legacy fixture package inputs");
      await git(repo, "push", "origin", "main");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      const lane = (await createPipelineFromRequest({ task: "Wait for the exited legacy Viewer's installer",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      const modules = path.join(lane.worktreeDir, "node_modules");
      const partial = path.join(modules, "partial");
      const launches = path.join(root, "first-children");
      const input = { lane: lane.id, launches, end: path.join(root, "end-controller") };
      const spawnAgent = h.ports.spawnAgent;
      h.ports.spawnAgent = async (request, reserve) => {
        const result = await spawnAgent(request, reserve);
        const observer = Bun.spawn([process.execPath, "-e",
          'require("node:fs").appendFileSync(process.argv[1], process.cwd() + "\\n")', launches],
        { cwd: request.cwd, stdout: "ignore", stderr: "ignore", timeout: 5_000 });
        expect(await observer.exited).toBe(0);
        return result;
      };
      if (afterStagedStop) {
        const holdStagedInstall = path.join(root, "staged-install-held");
        initial = startFixtureController({ ...input, holdStagedInstall });
        await waitForFixture(() => fs.existsSync(holdStagedInstall), "v1 stopped after staged scratch creation");
        const slot = (await findControllerPipeline(lane.id))!.provisioningJob!;
        expect(fs.readdirSync(lane.worktreeDir)).toContain(`.delegatus-dependencies-${slot.token}`);
        expect(fs.existsSync(modules)).toBe(false);
        expect(slot.privateReceipt).toBeUndefined();
        await initial.stop("SIGKILL");
        await waitForFixture(() => processStart(slot.worker!.pid) === undefined, "v1 worker reaped at shutdown");
      }
      const commands = path.join(root, "commands");
      fs.mkdirSync(commands);
      fs.writeFileSync(path.join(commands, "bun"), `#!/bin/bash
set -eu
if [[ $PWD == "$FIXTURE_CHECKOUT" && $# -gt 0 && $1 == install ]]; then
  if [[ "$FIXTURE_CREATE" == yes ]]; then
    mkdir node_modules
    printf 'partial installation' > node_modules/partial
  fi
  printf '%s\\n' "$$" > "$FIXTURE_PID"
  stop=$((SECONDS + 24))
  until [[ -s "$FIXTURE_RELEASE" ]]; do
    [[ $SECONDS -lt $stop ]] || exit 82
    sleep 0.02
  done
  [[ $(<"$FIXTURE_RELEASE") == finish ]] || exit 81
  if [[ "$FIXTURE_CREATE" == yes ]]; then rm node_modules/partial; fi
fi
exec "$FIXTURE_BUN" "$@"
`, { mode: 0o700 });
      old = startFixtureController(input, legacyTree!, { PATH: commands + path.delimiter + process.env.PATH!,
        FIXTURE_CHECKOUT: lane.worktreeDir, FIXTURE_CREATE: beforeCreate ? "no" : "yes",
        FIXTURE_PID: pidFile, FIXTURE_RELEASE: release, FIXTURE_BUN: process.execPath,
        BUN_INSTALL_CACHE_DIR: path.join(root, "legacy-cache"),
      });
      await waitForFixture(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, "legacy installer launched by pre-v1");
      writer = Number(fs.readFileSync(pidFile, "utf8"));
      writerStart = processStart(writer);
      expect(writer).toBeGreaterThan(1);
      expect(fs.existsSync(modules)).toBe(!beforeCreate);
      const before = fs.existsSync(modules) ? fs.statSync(modules, { bigint: true }) : undefined;
      const scratches = () => fs.readdirSync(lane.worktreeDir).filter(name => name.startsWith(".delegatus-dependencies-")).sort();
      const priorScratch = scratches();
      await old.stop("SIGKILL");
      expect(old.child.signalCode).toBe("SIGKILL");
      expect(writerLive()).toBe(true);
      expect(!!(await findControllerPipeline(lane.id))?.provisioningJob).toBe(afterStagedStop);
      expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
      if (process.env.LLV_PROVISION_LEGACY_CENSUS_CONTROL === "1") {
        // Compare the same zero-launch assertion with the pre-v1 readiness predicate.
        baseline = startFixtureController(input, legacyTree!);
        expect(await baseline.child.exited, await baseline.output).toBe(0);
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
        return;
      }
      const effects: string[] = [];
      h.ports.provisionToolchainReply = async (id, type, detail) => {
        if (id === lane.id && type === "dispatch" && detail) effects.push(detail);
      };
      const read = () => findControllerPipeline(lane.id);
      await driveProvisioning(h.ports, async () => (await read())?.provisioningJob?.step === "waitingForLegacyInstaller");
      const waiting = (await read())!;
      expect(waiting.provisioningJob).toMatchObject({ legacyWriter: { pid: writer, start: writerStart },
        waitReason: "private-install-writer-live (possible-writer)" });
      expect(waiting.runs[0]?.attempts).toHaveLength(0);
      expect(fs.existsSync(modules)).toBe(!!before);
      if (before) {
        expect(fs.statSync(modules, { bigint: true }).ino).toBe(before.ino);
        expect(fs.readdirSync(modules)).toEqual(["partial"]);
      }
      expect(effects.filter(effect => effect.startsWith("private-"))).toEqual([]);
      expect(scratches()).toEqual(priorScratch);
      if (cut === "expires with writer alive") {
        wall = waiting.provisioningJob!.deadlineAt;
        await driveProvisioning(h.ports, async () => (await read())?.state === "needs_decision");
        expect(writerLive()).toBe(true);
        expect((await read())?.stateDetail).toBe("private-install-writer-live (possible-writer)");
        expect(effects.filter(effect => effect.startsWith("private-"))).toEqual([]);
      } else {
        fs.writeFileSync(release, partialExit ? "stop" : "finish");
        await waitForFixture(() => !writerLive(), "legacy installer exit");
        wall = waiting.provisioningJob!.retryAt!;
        if (relative) {
          const inode = fs.statSync(modules, { bigint: true }).ino;
          await driveProvisioning(h.ports, async () => (await read())?.state === "needs_decision");
          expect((await read())?.stateDetail).toBe("private-install-unverified");
          expect(fs.statSync(modules, { bigint: true }).ino).toBe(inode);
          expect(fs.existsSync(path.join(modules, "fixture-local", "package.json"))).toBe(true);
          expect((await read())?.runs[0]?.attempts).toHaveLength(0);
          return;
        } else if (partialExit) {
          await driveProvisioning(h.ports, async () => (await read())?.state === "needs_decision");
          expect((await read())?.stateDetail).toBe("private-install-unverified");
        } else {
          const inode = fs.statSync(modules, { bigint: true }).ino;
          await driveProvisioning(h.ports, async () => (await read())?.runs[0]?.attempts[0]?.state === "running");
          expect(fs.statSync(modules, { bigint: true }).ino).toBe(inode);
          expect((await read())?.runs[0]?.attempts).toHaveLength(1);
          expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
          expect(scratches()).toEqual([]);
          expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe((await read())!.baseRef);
          return;
        }
      }
      expect((await read())?.runs[0]?.attempts).toHaveLength(0);
      expect(fs.readFileSync(partial, "utf8")).toBe("partial installation");
      expect(fs.statSync(modules, { bigint: true }).ino).toBe(before!.ino);
      if (afterStagedStop && partialExit) {
        const { patchPipeline } = await import("./engine");
        // This is the fixture operator removing the inspected partial tree.
        fs.rmSync(modules, { recursive: true });
        expect((await patchPipeline(lane.id, { action: "retry-stage" }, h.ports)).pipeline?.state).toBe("provisioning");
        await driveProvisioning(h.ports, async () => (await read())?.runs[0]?.attempts[0]?.state === "running");
        expect(fs.existsSync(path.join(modules, ".delegatus-install-receipt.json"))).toBe(true);
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
      }
    } finally {
      fs.writeFileSync(release, "stop");
      await old?.stop();
      await baseline?.stop();
      await initial?.stop();
      await waitForFixture(() => !writerLive(), "fixture installer cleanup");
      await settleProvisioningJobsForTests();
      await supplier?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 29_000);

test.skipIf(process.platform !== "linux")("consume refuses a possible legacy writer with an unreadable working directory", () =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("legacy-at-consume", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    let supplier: (() => Promise<void>) | undefined;
    let writer: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | undefined;
    let wall = Date.now();
    try {
      supplier = await seedProvisioningPackage(repo, root, process.env, process.execPath, undefined, "fixture-private");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for private consume");
      await git(repo, "push", "origin", "main");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      const lane = (await createPipelineFromRequest({ task: "Prove private readiness at consume",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      h.ports.observeProvisioningCheckpoint = async (id, view) => {
        if (id !== lane.id || view?.step !== "applyingCheckout" || writer) return;
        writer = Bun.spawn([process.execPath, "--no-env-file", "-e", `
          import { dlopen, FFIType } from "bun:ffi";
          const libc = dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } });
          if (libc.symbols.prctl(4, 0n, 0n, 0n, 0n) !== 0) process.exit(1);
          console.log("ready");
          for await (const chunk of Bun.stdin.stream()) if (chunk.length) break;
        `, "--", "install"], { cwd: lane.worktreeDir, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 14_000 });
        const reader = writer.stdout.getReader();
        try {
          await until(reader.read().then(frame => {
            expect(new TextDecoder().decode(frame.value)).toBe("ready\n");
          }), 3_000);
          expect(() => fs.readlinkSync(`/proc/${writer!.pid}/cwd`)).toThrow();
        } finally { reader.releaseLock(); }
      };
      const drive = (ready: (row: Awaited<ReturnType<typeof findControllerPipeline>>) => boolean) => driveProvisioning(h.ports, async () => {
        const row = await findControllerPipeline(lane.id);
        if (ready(row)) return true;
        const slot = row?.provisioningJob;
        // An unrelated process can exit during either real census. Let the
        // recorded retry resolve it before judging this fixture's writer.
        if (slot?.step === "waitingForLegacyInstaller" && slot.status === "waiting"
          && !slot.legacyWriter && slot.retryAt !== undefined && slot.retryAt > wall) wall = slot.retryAt;
        return false;
      });
      await drive(row => row?.state === "running"
        || !!writer && row?.provisioningJob?.waitReason === "private-install-writer-live (working-directory)");
      const waiting = (await findControllerPipeline(lane.id))!;
      expect(waiting.provisioningJob).toMatchObject({
        step: "waitingForLegacyInstaller", status: "waiting", waitReason: "private-install-writer-live (working-directory)",
      });
      expect(waiting.runs[0]?.attempts).toHaveLength(0);
      expect(writer).toBeDefined();
      writer!.stdin.end();
      expect(await writer!.exited).toBe(0);
      wall = waiting.provisioningJob!.retryAt!;
      await drive(row => row?.runs[0]?.attempts[0]?.state === "running");
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
    } finally {
      if (writer && writer.exitCode === null && writer.signalCode === null) {
        writer.stdin.end();
        await writer.exited;
      }
      await settleProvisioningJobsForTests();
      await supplier?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 24_000);

test.skipIf(process.platform !== "linux").each(["recovers", "parks at the original cutoff"] as const)(
  "incomplete enumeration %s across a controller restart", outcome => withControllerAuditState(async () => {
    const { h, git, repo, base, root } = await realWorktreeLane("legacy-census-incomplete", BUILD_ONLY as never);
    let supplier: (() => Promise<void>) | undefined;
    const controllers: ReturnType<typeof startFixtureController>[] = [];
    const wallFile = path.join(root, "clock");
    const enumerationFault = path.join(root, "fail-enumeration");
    const end = path.join(root, "controller-end");
    const launches = path.join(root, "first-children");
    const setWall = (ms: number) => replaceFixtureFile(wallFile, new Date(ms).toISOString());
    const now = Date.now();
    setWall(now);
    try {
      // Exercise the real census in the worker and at checkout consumption.
      // Its process list is supplied by the fixture so external process exits
      // cannot introduce a second, unrelated incomplete census at the cutoff.
      const release = path.join(root, "release");
      const census = path.join(release, "census.mjs");
      const bundle = path.join(release, ".next", "server", "provision-toolchain-worker.js");
      fs.mkdirSync(path.dirname(bundle), { recursive: true });
      for (const item of ["src", "bin", "tsconfig.json", "node_modules"]) {
        fs.symlinkSync(path.join(process.cwd(), item), path.join(release, item));
      }
      const worker = path.join(process.cwd(), "src/lib/pipelines/provisionToolchain.worker.ts");
      fs.writeFileSync(census, `
        import { existsSync, promises as fs } from "node:fs";
        const readdir = fs.readdir;
        fs.readdir = async (dir, ...options) => {
          if (dir !== "/proc") return readdir(dir, ...options);
          if (existsSync(${JSON.stringify(enumerationFault)})) {
            throw Object.assign(new Error("fixture enumeration refused"), { code: "EACCES" });
          }
          return [];
        };
      `);
      fs.writeFileSync(bundle, `
        await import(${JSON.stringify(census)});
        await import(${JSON.stringify(worker)});
      `);
      supplier = await seedProvisioningPackage(repo, root, process.env, process.execPath, undefined, "fixture-private");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for the failed census");
      await git(repo, "push", "origin", "main");
      const lane = (await createPipelineFromRequest({ task: "Withhold installs on incomplete enumeration",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      fs.writeFileSync(enumerationFault, "");
      const input = { lane: lane.id, launches, end, wallFile };
      const first = startFixtureController(input, release, {}, census);
      controllers.push(first);
      const read = () => findControllerPipeline(lane.id);
      await waitForFixture(async () => (await read())?.provisioningJob?.step === "waitingForLegacyInstaller", "incomplete enumeration wait");
      const waiting = (await read())!.provisioningJob!;
      expect(waiting).toMatchObject({ status: "waiting", waitReason: "private-install-writer-live (enumeration)" });
      expect(waiting.deadlineAt - waiting.since).toBe(180_000);
      const peer = (await createPipelineFromRequest({ task: "Start an independent lane during the incomplete census",
        repoDir: repo, baseRef: base, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await waitForFixture(() => fixtureLaunchCount(launches, peer.worktreeDir) === 1, "peer first child");
      const assertNoInstall = () => {
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(0);
        expect(fs.existsSync(path.join(lane.worktreeDir, "node_modules"))).toBe(false);
        expect(fs.readdirSync(lane.worktreeDir).some(file => file.startsWith(".delegatus-dependencies-"))).toBe(false);
      };
      assertNoInstall();
      await first.stop("SIGKILL");
      setWall(waiting.since + 179_999);
      const second = startFixtureController(input, release, {}, census);
      controllers.push(second);
      await waitForFixture(async () => {
        const current = (await read())?.provisioningJob;
        return current?.step === "waitingForLegacyInstaller" && current.status === "waiting" && current.token !== waiting.token;
      }, "re-observation after restart");
      expect((await read())?.provisioningJob).toMatchObject({ since: waiting.since, deadlineAt: waiting.deadlineAt });
      assertNoInstall();
      if (outcome === "recovers") fs.unlinkSync(enumerationFault);
      setWall(waiting.deadlineAt);
      if (outcome === "recovers") {
        await waitForFixture(async () => {
          const row = await read();
          expect(row?.state).not.toBe("needs_decision");
          return row?.runs[0]?.attempts[0]?.state === "running";
        }, "recovery at the original cutoff");
        expect(await second.child.exited, await second.output).toBe(0);
        expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
        expect((await read())?.runs[0]?.attempts).toHaveLength(1);
      } else {
        await waitForFixture(async () => (await read())?.state === "needs_decision", "incomplete census park");
        expect((await read())?.stateDetail).toBe("private-install-writer-live (enumeration)");
        expect((await read())?.provisioningJob?.since).toBe(waiting.since);
        assertNoInstall();
      }
    } catch (error) {
      fs.writeFileSync(end, "");
      const diagnostics = await Promise.all(controllers.map(async controller => {
        await controller.stop();
        return (await controller.output).split("\n").slice(-20).join("\n");
      }));
      throw new Error(`${String(error)}\n${diagnostics.join("\n")}`);
    } finally {
      fs.writeFileSync(end, "");
      for (const controller of controllers) await controller.stop();
      await supplier?.();
      await removeProvisioningFixture(root);
    }
  }), 30_000);

test.skipIf(process.platform !== "linux")("a successor does not renew a live foreign claim after a wall-clock step", () =>
  withControllerAuditState(async () => {
    const { h, repo, root } = await realWorktreeLane("foreign-provisioning-clock", BUILD_ONLY as never);
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const { provisioningSubject, settleProvisioningJobsForTests } = await import("./provisioningJob");
    const owner = Bun.spawn([process.execPath, "--no-env-file", "-e", "await Bun.sleep(30_000)"], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000,
    });
    let now = Date.parse("2026-11-24T10:00:00Z"), monotonic = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    const advance = (target: number) => {
      monotonic = target;
      for (const timer of [...timers]) if (timer.at <= monotonic) {
        timers.delete(timer);
        timer.run();
      }
    };
    try {
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(now).toISOString();
      h.ports.provisionClock = {
        wallMs: () => now, monotonicMs: () => monotonic,
        arm(delay, run) {
          const timer = { at: monotonic + delay, run };
          timers.add(timer);
          return () => { timers.delete(timer); };
        },
      };
      const lane = (await createPipelineFromRequest({ task: "Recover a foreign claim with a stepped clock",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      const originalStart = now + 60_000, originalDeadline = originalStart + 10_000;
      const token = "foreign-clock-fixture";
      const identity = captureProcessIdentity(owner.pid);
      expect(identity.startIdentity).toBeTruthy();
      expect(identity.bootEpoch).toBeTruthy();
      await withPipelineMutation(async (rows, persist) => {
        const current = rows.find(row => row.id === lane.id)!;
        current.provisioningJob = {
          version: 1, kind: "provision", subject: provisioningSubject(current), planSubject: "b".repeat(64),
          generation: 1, token, owner: { ...identity, instance: "earlier-controller", release: "unversioned" },
          since: originalStart, deadlineAt: originalDeadline, executionDeadlineAt: originalStart + 360_000,
          status: "running", step: "checkingDependencies",
        };
        await persist([current]);
      });
      await driveProvisioning(h.ports, async () => [...timers].some(timer => timer.at === 10_000));
      now -= 120_000;
      advance(9_999);
      await tickPipelinesController([], h.ports);
      expect((await findControllerPipeline(lane.id))?.provisioningJob?.token).toBe(token);
      expect(owner.exitCode).toBeNull();
      advance(10_000);
      await tickPipelinesController([], h.ports);
      const expired = (await findControllerPipeline(lane.id))!;
      expect(expired.provisioningJob).toMatchObject({ status: "waiting", retryAt: now + 5_000,
        interruption: { step: "checkingDependencies", since: originalStart, deadlineAt: originalDeadline, reason: "provision-step-timeout" } });
      expect(expired.runs[0]?.attempts).toHaveLength(0);
      now = expired.provisioningJob!.retryAt!;
      advance(15_000);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.state === "running");
      const recovered = (await findControllerPipeline(lane.id))!;
      expect(recovered.lastProvisioningInterruption).toMatchObject({
        step: "checkingDependencies", since: originalStart, deadlineAt: originalDeadline, reason: "provision-step-timeout",
      });
      expect(recovered.runs[0]?.attempts).toHaveLength(1);
      expect(owner.exitCode).toBeNull();
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill();
      await owner.exited;
      await settleProvisioningJobsForTests();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 24_000);

test.skipIf(process.platform !== "linux").each(["release before cutoff", "busy at cutoff"] as const)(
  "an unclaimed cache fence survives restart and observes %s",
  atCut => withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("foreign-cache-bound", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    const { patchPipeline } = await import("./engine");
    const fence = path.join(repo, ".git", "delegatus-dependencies", "v4", "owner.lock");
    const wallFile = path.join(root, "successor-clock"), end = path.join(root, "successor-end");
    const launches = path.join(root, "first-children");
    let supply: (() => Promise<void>) | undefined;
    let holder: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | undefined;
    let successor: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    let output: Promise<string[]> | undefined;
    let now = Date.now();
    const probe = () => Bun.spawnSync(["flock", "-n", fence, "true"]).exitCode;
    try {
      supply = await seedProvisioningPackage(repo, root, process.env, process.execPath);
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for cache custody");
      await git(repo, "push", "origin", "main");
      fs.mkdirSync(path.dirname(fence), { recursive: true });
      holder = Bun.spawn(["flock", "-n", fence, "sh", "-c", 'printf "locked\\n"; read -r release'], {
        stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 24_000,
      });
      const reader = holder.stdout.getReader();
      try {
        await until(reader.read().then(frame => expect(new TextDecoder().decode(frame.value)).toBe("locked\n")));
      } finally { reader.releaseLock(); }
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(now).toISOString();
      const lane = (await createPipelineFromRequest({ task: "Observe the unclaimed dependency fence across restart",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.step === "waitingForCache");
      const before = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(before.waitReason).toBe("cache-holder-unclaimed");
      expect(before.deadlineAt - before.since).toBe(180_000);
      const inode = fs.statSync(lane.worktreeDir, { bigint: true }).ino;
      await settleProvisioningJobsForTests();
      const halfway = before.since + 90_000;
      fs.writeFileSync(wallFile, new Date(halfway).toISOString());
      successor = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures", "provisionControllerProcess.ts")], {
        env: { ...process.env, LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({
          lane: lane.id, state: process.env.LLV_STATE_DIR, launches, end, wallFile,
        }) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 18_000,
      });
      output = Promise.all([new Response(successor.stdout).text(), new Response(successor.stderr).text()]);
      await waitForFixture(async () => {
        const current = (await findControllerPipeline(lane.id))?.provisioningJob;
        if (current?.step !== "waitingForCache" || current.retryAt !== halfway + 5_000) return false;
        expect(current).toMatchObject({ since: before.since, deadlineAt: before.deadlineAt, cacheWaitIdentity: before.cacheWaitIdentity });
        return true;
      }, "successor persisted a new probe with the old cache cutoff", 7_000);
      expect(probe()).toBe(1);
      expect(fs.existsSync(launches)).toBe(false);
      fs.writeFileSync(end, "");
      const exit = await successor.exited;
      expect(exit, (await output).join("\n")).toBe(0);
      const early = atCut === "release before cutoff";
      now = before.deadlineAt - (early ? 1 : 0);
      if (!early) {
        await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.state === "needs_decision");
        const parked = (await findControllerPipeline(lane.id))!;
        expect(parked.provisioningJob).toMatchObject({
          step: "waitingForCache", since: before.since, deadlineAt: before.deadlineAt, status: "parked", waitReason: "cache-holder-unclaimed",
        });
        expect(parked.runs[0]?.attempts).toHaveLength(0);
        expect(probe()).toBe(1);
      }
      holder.stdin.write("release\n");
      holder.stdin.end();
      expect(await holder.exited).toBe(0);
      if (!early) {
        const retry = await patchPipeline(lane.id, { action: "retry-stage" }, h.ports);
        expect(retry.pipeline?.state).toBe("provisioning");
      }
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.state === "running");
      expect(fs.statSync(lane.worktreeDir, { bigint: true }).ino).toBe(inode);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
    } finally {
      fs.writeFileSync(end, "");
      if (holder && holder.exitCode === null && holder.signalCode === null) {
        holder.stdin.write("release\n");
        holder.stdin.end();
      }
      await holder?.exited;
      await successor?.exited;
      await output;
      await settleProvisioningJobsForTests();
      await supply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 34_000);

test.skipIf(process.platform !== "linux").each(["missing guardian", "early EOF"] as const)(
  "the source supervisor recovers from %s before the toolchain ready frame",
  fault => withControllerAuditState(async () => {
    const { h, repo, root } = await realWorktreeLane("toolchain-start-fault", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    const previousGuardian = process.env.LLV_HELPER_LEASE_ENTRY;
    const guardian = path.join(root, "fixture-guardian.mjs");
    let wall = Date.now();
    let attempts = 0;
    try {
      // The configuration is private to this fixture. The real supervisor
      // resolves and starts the configured guardian through its normal path.
      if (fault === "early EOF") fs.writeFileSync(guardian, "process.exit(0);\n");
      process.env.LLV_HELPER_LEASE_ENTRY = guardian;
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      h.ports.provisionToolchainReply = async (_id, type) => { if (type === "dispatch") attempts++; };
      const lane = (await createPipelineFromRequest({ task: "Retry the source toolchain after a launch fault",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.status === "waiting");
      const waiting = (await findControllerPipeline(lane.id))!;
      expect(waiting.provisioningJob?.interruption).toMatchObject({ step: "startingToolchain", reason: "toolchain-start-failed" });
      expect(waiting.runs[0]?.attempts).toHaveLength(0);
      expect(attempts).toBe(0);
      const inode = fs.statSync(lane.worktreeDir, { bigint: true }).ino;
      if (previousGuardian === undefined) delete process.env.LLV_HELPER_LEASE_ENTRY;
      else process.env.LLV_HELPER_LEASE_ENTRY = previousGuardian;
      wall = waiting.provisioningJob!.retryAt!;
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.state === "running");
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
      expect(fs.statSync(lane.worktreeDir, { bigint: true }).ino).toBe(inode);
    } finally {
      if (previousGuardian === undefined) delete process.env.LLV_HELPER_LEASE_ENTRY;
      else process.env.LLV_HELPER_LEASE_ENTRY = previousGuardian;
      await settleProvisioningJobsForTests();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 20_000);

test.skipIf(process.platform !== "linux").each(["step permit", "committed go"] as const)(
  "cross-process close orders against a withheld %s",
  heldFrame => withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("close-provisioning-permit", BUILD_ONLY as never);
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    const { processIdentityStatus } = await import("@/lib/processIdentity");
    const held = latch(), release = latch();
    const nativeInterval = setInterval;
    // Hold the control poll so only keyed dispatch can refuse the stale permit.
    const holdControlPoll = ((...args: Parameters<typeof nativeInterval>) => {
      const [callback, delay, ...rest] = args;
      return nativeInterval(callback, delay === 50 ? 30_000 : delay, ...rest);
    }) as typeof setInterval;
    const poll = spyOn(globalThis, "setInterval").mockImplementation(holdControlPoll);
    let supplier: (() => Promise<void>) | undefined;
    let control: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    const admitted: string[] = [];
    const refused: string[] = [];
    try {
      supplier = await seedProvisioningPackage(repo, root, process.env, process.execPath);
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for dispatch ordering");
      await git(repo, "push", "origin", "main");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date().toISOString();
      const lane = (await createPipelineFromRequest({ task: "Close while dependency preparation waits for permission",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      let waiting = false;
      h.ports.provisionToolchainReply = async (id, type, detail) => {
        if (id !== lane.id) return;
        if (type === "dispatch" && detail) admitted.push(detail);
        if (type === "stop" && detail) refused.push(detail);
        const barrier = heldFrame === "step permit" ? type === "step" && detail === "checkingDependencies"
          : type === "dispatch" && detail === "open-cache";
        if (barrier) { waiting = true; held.resolve(); await release.promise; }
      };
      await driveProvisioning(h.ports, async () => waiting);
      await until(held.promise);
      const before = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(before.worker).toBeDefined();
      expect(before.effect?.name === "open-cache").toBe(heldFrame === "committed go");
      const cache = path.join(repo, ".git", "delegatus-dependencies");
      expect(fs.existsSync(cache)).toBe(false);
      control = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures", "provisionControllerProcess.ts")], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 4_000,
        env: { ...process.env, LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({
          lane: lane.id, state: process.env.LLV_STATE_DIR, pauseAndClose: true,
        }) },
      });
      const [code, stdout, stderr] = await Promise.all([control.exited, new Response(control.stdout).text(), new Response(control.stderr).text()]);
      expect(code, stdout + stderr).toBe(0);
      const closed = (await findControllerPipeline(lane.id))!;
      expect(closed.state).toBe("closed");
      expect(closed.provisioningJob?.token).toBe(before.token);
      release.resolve();
      const end = performance.now() + 5_000;
      while (processIdentityStatus(before.worker!) !== "dead") {
        if (performance.now() >= end) throw new Error("the closed lane kept its worker after the reply was delivered");
        await Bun.sleep(15);
      }
      expect(admitted).toEqual(heldFrame === "committed go" ? ["open-cache"] : []);
      expect(refused).toEqual(heldFrame === "step permit" ? ["open-cache"] : []);
      expect(fs.existsSync(cache)).toBe(heldFrame === "committed go");
      expect(fs.existsSync(path.join(lane.worktreeDir, "node_modules"))).toBe(false);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob === undefined);
      const final = (await findControllerPipeline(lane.id))!;
      expect(final.state).toBe("closed");
      expect(final.runs[0]?.attempts).toHaveLength(0);
    } finally {
      release.resolve();
      poll.mockRestore();
      if (control && control.exitCode === null && control.signalCode === null) control.kill();
      await control?.exited;
      await settleProvisioningJobsForTests();
      await supplier?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 23_000);

test.skipIf(process.platform !== "linux")("a live worker recorded under another PID namespace keeps custody until it can be proved gone", () => withControllerAuditState(async () => {
  const { h, repo, root } = await realWorktreeLane("foreign-pidns-worker", BUILD_ONLY as never);
  const { systemBootEpoch, captureProcessIdentity } = await import("@/lib/processIdentity");
  const original = h.ports.provisionExec!;
  const entered = latch(), reply = latch();
  let reads = 0, dispatches = 0;
  h.ports.provisionExec = async (command, args, cwd, signal, options) => {
    if (command === "git" && args.includes("--git-common-dir") && ++reads === 1) {
      entered.resolve();
      await reply.promise;
    } else if (reads > 0 && command === "git") dispatches++;
    return original(command, args, cwd, signal, options);
  };
  const child = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
  try {
    const current = systemBootEpoch()!;
    const foreign = current.replace(/pidns:.*$/, "pidns:pid:[4026539999]");
    expect(foreign).not.toBe(current);
    const lane = (await createPipelineFromRequest({ task: "Keep a foreign-namespace worker", repoDir: repo,
      publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    await tickPipelinesController([], h.ports);
    await until(entered.promise);
    await settleProvisioningJobsForTests();
    const startIdentity = captureProcessIdentity(child.pid).startIdentity!;
    const seed = async (bootEpoch: string) => withPipelineMutation(async (rows, persist) => {
      const row = rows.find(item => item.id === lane.id)!;
      row.provisioningJob = { ...row.provisioningJob!, worker: { pid: child.pid, startIdentity, bootEpoch } };
      await persist([row]);
    });
    await seed(foreign);
    reply.resolve();
    dispatches = 0;
    for (let tick = 0; tick < 5; tick++) { await tickPipelinesController([], h.ports); await Bun.sleep(20); }
    await settleProvisioningJobsForTests();
    const held = await findControllerPipeline(lane.id);
    expect(dispatches).toBe(0);
    expect(held?.runs[0]?.attempts).toHaveLength(0);
    expect(held?.provisioningJob?.worker).toMatchObject({ pid: child.pid, bootEpoch: foreign });
    child.kill("SIGKILL");
    await child.exited;
    await seed(current);
    h.advanceWallClock(60_000);
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.state === "running");
    expect(dispatches).toBeGreaterThan(0);
  } finally {
    child.kill("SIGKILL");
    reply.resolve();
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 30_000);
