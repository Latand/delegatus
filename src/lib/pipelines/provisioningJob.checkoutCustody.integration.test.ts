import { helperLeaseEntry } from "@/lib/helperLease";
import { seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { removeProvisioningFixture, seedProvisioningPackage } from "../../../scripts/verify-provisioning-release.mjs";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { settleProvisioningJobsForTests } from "./provisioningJob";
import { settlePipelineStopReadLanes } from "./controllerStopRead";
import { BUILD_ONLY, createPipelineFromRequest, expect, fs, path, realWorktreeLane, test } from "./engine.fixture";
import { latch, until, withControllerAuditState } from "./fixtures/ownedStageControl";
import { driveProvisioning, replaceFixtureFile } from "./fixtures/provisioningJob.fixture";
import { limitCheckoutCensus } from "./fixtures/provisionCheckoutCensus";
import { commitPipelineStage } from "./git";
import { findControllerPipeline } from "./store";

const fixtureTimeoutMs = 45_000;
const caseTimeoutMs = 60_000;
const linuxInstall = process.platform === "linux" ? test : test.skip;
linuxInstall.each([
  ["file", "unchanged"], ["workspace", "unchanged"], ["file", "replace-before-write"],
  ["file", "resume"], ["file", "replace-on-rerun"], ["file", "replace-during-write"], ["file", "replace-during-rerun"],
  ["workspace", "resume"], ["workspace", "replace-before-write"], ["workspace", "replace-during-write"],
  ["workspace", "replace-before-apply"], ["workspace", "resume-after-receipt"], ["workspace", "remove-workspace-output"],
] as const)("the production %s install preserves checkout custody in %s", (inputKind, mode) =>
  withControllerAuditState(async () => {
    // Share one real deadline across the fixture waits, with time left to
    // drain the owned processes before Bun starts the next case.
    const deadline = performance.now() + fixtureTimeoutMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const { h, git, repo, root } = await realWorktreeLane("relative-install-custody", BUILD_ONLY as never);
    const commonGitDir = (await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
    const commonExclude = path.join(commonGitDir, "info", "exclude");
    const commonExcludeBefore = fs.existsSync(commonExclude) ? fs.readFileSync(commonExclude, "utf8") : "";
    const firstPermit = latch(), release = latch();
    const requestedPackage = latch(), sendPackage = latch();
    const during = mode === "replace-during-write" || mode === "replace-during-rerun";
    const beforeApply = mode === "replace-before-apply";
    const afterReceipt = mode === "resume-after-receipt";
    const removeWorkspaceOutput = mode === "remove-workspace-output";
    const interrupted = afterReceipt || mode === "resume" || mode === "replace-on-rerun" || mode === "replace-during-rerun";
    const replaced = during || beforeApply || mode === "replace-before-write" || mode === "replace-on-rerun";
    let wall = Date.now(), monotonic = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    const advance = (ms: number) => {
      wall += ms;
      monotonic += ms;
      for (const timer of [...timers]) if (timer.at <= monotonic) {
        timers.delete(timer);
        timer.run();
      }
    };
    let installPermits = 0, launches = 0, holdPackage = false;
    let supply: (() => Promise<void>) | undefined;
    let unrelated: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | undefined;
    let permitWriter: typeof unrelated;
    const previousSupervisor = process.env.LLV_PROVISION_FIXTURE_SUPERVISOR;
    const previousGuardian = process.env.LLV_HELPER_LEASE_ENTRY;
    const supervisor = path.join(root, "supervisor");
    const censusPids = path.join(root, "census-pids");
    const recordCensus = () => replaceFixtureFile(censusPids, [unrelated?.pid, permitWriter?.pid].filter(Boolean).join("\n"));
    recordCensus();
    const restoreCensus = limitCheckoutCensus(censusPids);
    const events = path.join(supervisor, "events.ndjson");
    const installsStarted = () => fs.existsSync(events)
      ? fs.readFileSync(events, "utf8").trim().split("\n").filter(line => JSON.parse(line).type === "bound-install-start").length
      : 0;
    try {
      fs.mkdirSync(supervisor, { mode: 0o700 });
      process.env.LLV_PROVISION_FIXTURE_SUPERVISOR = supervisor;
      const preload = path.join(root, "worker-census.mjs");
      const censusModule = path.join(import.meta.dir, "fixtures", "provisionCheckoutCensus.ts");
      fs.writeFileSync(preload, `
        import { limitCheckoutCensus } from ${JSON.stringify(censusModule)};
        limitCheckoutCensus(${JSON.stringify(censusPids)});
      `);
      // Preload just the provisioning worker and keep the real guardian in
      // its original process so lease ownership and the input pipe stay intact.
      const guardian = path.join(root, "fixture-guardian.mjs");
      fs.writeFileSync(guardian, `
        if (process.argv[2] === "provision-toolchain" && process.argv[3] === "--" && process.argv.at(-1) === "prepare") {
          process.argv.splice(5, 0, "--preload", ${JSON.stringify(preload)});
        }
        await import(${JSON.stringify(helperLeaseEntry())});
      `);
      process.env.LLV_HELPER_LEASE_ENTRY = guardian;
      const packageEnv = { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "lockfile-cache") };
      if (during) {
        supply = await seedProvisioningPackage(repo, root, packageEnv, process.execPath, async () => {
          if (!holdPackage) return;
          requestedPackage.resolve();
          await sendPackage.promise;
        }, "fixture-relative");
      }
      fs.mkdirSync(path.join(repo, "packages", "fixture"), { recursive: true });
      const remote = during ? JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).dependencies : {};
      fs.writeFileSync(path.join(repo, "packages", "fixture", "package.json"),
        JSON.stringify({ name: "fixture-local", version: "1.0.0", dependencies: inputKind === "workspace" ? remote : undefined }));
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "fixture-relative",
        dependencies: { ...(inputKind === "file" ? remote : {}), "fixture-local": inputKind === "file" ? "file:./packages/fixture" : "workspace:*" },
        ...(inputKind === "workspace" ? { workspaces: ["packages/*"] } : {}),
      }));
      fs.appendFileSync(path.join(repo, ".gitignore"), "/node_modules/\n");
      const freeze = Bun.spawn([process.execPath, "--no-env-file", "install", "--lockfile-only", "--ignore-scripts"], {
        cwd: repo, env: packageEnv, stdout: "ignore", stderr: "pipe", timeout: 5_000,
      });
      const [code, error] = await Promise.all([freeze.exited, new Response(freeze.stderr).text()]);
      expect(code, error).toBe(0);
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "checkout relative fixture inputs");
      await git(repo, "push", "origin", "main");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      h.ports.provisionClock = { wallMs: () => wall, monotonicMs: () => monotonic,
        arm(delay, run) {
          const timer = { at: monotonic + delay, run };
          timers.add(timer);
          return () => { timers.delete(timer); };
        } };
      const lane = (await createPipelineFromRequest({ task: "Install the checkout-relative fixture", repoDir: repo,
        publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      const read = () => findControllerPipeline(lane.id);
      const rootModules = path.join(lane.worktreeDir, "node_modules");
      const marker = path.join(rootModules, ".delegatus-install-receipt.json");
      const driveInstall = (done: () => Promise<boolean>) => driveProvisioning(h.ports, done, remaining());
      let startsAtReplacement: number | undefined;
      const target = inputKind === "workspace" ? path.join(lane.worktreeDir, "packages", "fixture", "node_modules") : rootModules;
      const launch = h.ports.spawnAgent;
      h.ports.spawnAgent = async (input, reserve) => {
        const result = await launch(input, reserve);
        if (input.cwd === lane.worktreeDir) {
          const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { cwd: input.cwd, stdout: "ignore", stderr: "ignore" });
          expect(await child.exited).toBe(0);
          launches++;
        }
        return result;
      };
      let foreignInode: bigint | undefined;
      let checkoutVerifiedBeforeApply: true | undefined;
      let receiptHeld = false;
      let retainedWorkspaceModulesInode: bigint | undefined;
      let permitsAtWorkspaceRemoval = 0;
      const workspaceProbe = path.join(lane.worktreeDir, "packages", "fixture", "node_modules", ".receipt-probe");
      const replace = () => {
        fs.renameSync(target, target + ".previous");
        fs.mkdirSync(path.join(target, "fixture-local"), { recursive: true });
        fs.writeFileSync(path.join(target, "fixture-local", "package.json"), "foreign bytes");
        foreignInode = fs.statSync(target, { bigint: true }).ino;
      };
      h.ports.provisionToolchainReply = async (id, type, effect) => {
        if (id === lane.id && type === "privateReceipt" && afterReceipt && !receiptHeld) {
          receiptHeld = true;
          firstPermit.resolve();
          await release.promise;
        }
        if (id === lane.id && type === "privateReceipt" && beforeApply && foreignInode === undefined) {
          checkoutVerifiedBeforeApply = (await read())?.checkoutVerified;
          replace();
        }
        if (id === lane.id && type === "privateReceipt" && removeWorkspaceOutput && fs.existsSync(workspaceProbe)) {
          retainedWorkspaceModulesInode = fs.statSync(target, { bigint: true }).ino;
          permitsAtWorkspaceRemoval = installPermits;
          fs.unlinkSync(workspaceProbe);
        }
        if (id === lane.id && type === "ready" && inputKind === "file" && mode === "unchanged" && !unrelated) {
          unrelated = Bun.spawn(["python3", "-c",
            "import ctypes,sys; assert ctypes.CDLL(None).prctl(4,0,0,0,0)==0; print('ready',flush=True); sys.stdin.read(1)"],
          { cwd: lane.worktreeDir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
          recordCensus();
          const reader = unrelated.stdout.getReader();
          try {
            await until(reader.read().then(frame => {
              expect(new TextDecoder().decode(frame.value)).toBe("ready\n");
            }), remaining());
            expect(() => fs.readlinkSync(`/proc/${unrelated!.pid}/cwd`)).toThrow();
          } finally { reader.releaseLock(); }
        }
        if (id !== lane.id || type !== "dispatch" || effect !== "install-in-place") return;
        installPermits++;
        // The census after the permit can defer the install before Bun runs.
        // A replay must keep the original probe and never recreate it after removal.
        if (removeWorkspaceOutput && installPermits === 1) {
          fs.symlinkSync(root, workspaceProbe);
          permitWriter = Bun.spawn([process.execPath, "--no-env-file", "-e",
            'console.log("ready"); for await (const chunk of Bun.stdin.stream()) if (chunk.length) break;', "install"],
          { cwd: lane.worktreeDir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
          recordCensus();
          const reader = permitWriter.stdout.getReader();
          try {
            await until(reader.read().then(frame => {
              expect(new TextDecoder().decode(frame.value)).toBe("ready\n");
            }), remaining());
          } finally { reader.releaseLock(); }
        }
        if (interrupted && !afterReceipt && installPermits === 1) {
          firstPermit.resolve();
          await release.promise;
          return;
        }
        if (replaced && !during && !beforeApply && foreignInode === undefined) replace();
      };
      holdPackage = during;
      let retainedInode: bigint | undefined;
      if (interrupted) {
        await driveInstall(async () => afterReceipt ? receiptHeld : installPermits === 1);
        await until(firstPermit.promise, remaining());
        const slot = (await findControllerPipeline(lane.id))!.provisioningJob!;
        expect(slot.privateIntent?.inode).toBe(String(fs.statSync(rootModules, { bigint: true }).ino));
        expect(fs.existsSync(marker)).toBe(afterReceipt);
        expect(installsStarted()).toBe(afterReceipt ? 1 : 0);
        if (afterReceipt) expect(slot.privateReceipt?.workspaceDigest).toMatch(/^[a-f0-9]{64}$/);
        retainedInode = fs.statSync(target, { bigint: true }).ino;
        advance(slot.deadlineAt - wall);
        await driveInstall(async () => (await read())?.provisioningJob?.status === "waiting");
        const waiting = (await read())!.provisioningJob!;
        expect(waiting.interruption?.reason).toBe("provision-step-timeout");
        release.resolve();
        await settleProvisioningJobsForTests();
        advance(waiting.retryAt! - wall);
      }
      if (during) {
        let reachedBun = false;
        void requestedPackage.promise.then(() => { reachedBun = true; });
        await driveInstall(async () => {
          const row = await read();
          expect(row?.state, row?.stateDetail ?? "").not.toBe("needs_decision");
          return reachedBun;
        });
        startsAtReplacement = installsStarted();
        expect(startsAtReplacement).toBe(1);
        replace();
        sendPackage.resolve();
      }
      if (removeWorkspaceOutput) {
        await driveInstall(async () => {
          const slot = (await read())?.provisioningJob;
          return !!permitWriter && slot?.legacyWriter?.pid === permitWriter.pid;
        });
        const waiting = (await read())!.provisioningJob!;
        expect(waiting).toMatchObject({ status: "waiting", waitReason: "private-install-writer-live (possible-writer)" });
        expect(installPermits).toBe(1);
        expect(installsStarted()).toBe(0);
        permitWriter!.stdin.end();
        expect(await permitWriter!.exited).toBe(0);
        permitWriter = undefined;
        recordCensus();
        advance(waiting.retryAt! - wall);
      }
      await driveInstall(async () => {
        const row = await read();
        return row?.state === "needs_decision" || (launches === 1 && row?.runs[0]?.attempts[0]?.state === "running");
      });
      const row = (await findControllerPipeline(lane.id))!;
      expect(installPermits, row.stateDetail ?? "").toBeGreaterThanOrEqual(interrupted && !afterReceipt ? 2 : 1);
      if (startsAtReplacement !== undefined) expect(installsStarted()).toBe(startsAtReplacement);
      else expect(installsStarted()).toBe(replaced && !beforeApply ? 0 : 1);
      if (!replaced && !removeWorkspaceOutput) {
        expect(row.state, row.stateDetail ?? "").toBe("running");
        expect(launches).toBe(1);
        if (retainedInode !== undefined) expect(fs.statSync(target, { bigint: true }).ino).toBe(retainedInode);
        expect(fs.existsSync(marker)).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(rootModules, "fixture-local", "package.json"), "utf8")).name).toBe("fixture-local");
        expect((await git(lane.worktreeDir, "ls-files", "--others", "--exclude-standard", "-z")).trim()).toBe("");
        if (inputKind === "workspace" && mode === "unchanged") {
          const separator = commonExcludeBefore && !commonExcludeBefore.endsWith("\n") ? "\n" : "";
          expect(fs.readFileSync(commonExclude, "utf8")).toBe(commonExcludeBefore + separator + "/.delegatus-dependencies-*/\n");
          expect(fs.readFileSync(path.join(lane.worktreeDir, "packages", "fixture", "node_modules", ".gitignore"), "utf8")).toBe("*\n");
          const settledHead = await git(lane.worktreeDir, "rev-parse", "HEAD");
          const readonly = await commitPipelineStage(lane, "read-only-fixture", false, h.ports.exec, [], settledHead.trim());
          expect(readonly.ok, readonly.ok ? "" : readonly.error).toBe(true);
          fs.writeFileSync(path.join(lane.worktreeDir, "stage-output.txt"), "stage output\n");
          seedForgeCommitAccount();
          const writable = await commitPipelineStage(lane, "writable-fixture", true, h.ports.exec);
          expect(writable.ok, writable.ok ? "" : writable.error).toBe(true);
          const committed = await git(lane.worktreeDir, "show", "--format=", "--name-only", "HEAD");
          expect(committed.trim()).toBe("stage-output.txt");
          expect((await git(lane.worktreeDir, "ls-files", "--others", "--exclude-standard", "-z")).trim()).toBe("");
        }
      } else if (removeWorkspaceOutput) {
        expect(row).toMatchObject({ state: "needs_decision", stateDetail: "private-install-unverified" });
        expect(permitsAtWorkspaceRemoval).toBeGreaterThanOrEqual(2);
        expect(installPermits).toBe(permitsAtWorkspaceRemoval);
        expect(launches).toBe(0);
        expect(fs.existsSync(marker)).toBe(true);
        expect(fs.statSync(target, { bigint: true }).ino).toBe(retainedWorkspaceModulesInode!);
        expect(fs.existsSync(workspaceProbe)).toBe(false);
      } else {
        expect(row).toMatchObject({ state: "needs_decision", stateDetail: "private-install-unverified" });
        if (beforeApply) expect(checkoutVerifiedBeforeApply).toBe(true);
        expect(launches).toBe(0);
        expect(fs.existsSync(marker)).toBe(beforeApply);
        expect(fs.statSync(target, { bigint: true }).ino).toBe(foreignInode!);
        expect(fs.readdirSync(target)).toEqual(["fixture-local"]);
        expect(fs.readFileSync(path.join(target, "fixture-local", "package.json"), "utf8")).toBe("foreign bytes");
      }
    } finally {
      try {
        release.resolve();
        sendPackage.resolve();
        if (permitWriter && permitWriter.exitCode === null && permitWriter.signalCode === null) {
          permitWriter.stdin.end();
          await permitWriter.exited;
        }
        if (unrelated && unrelated.exitCode === null && unrelated.signalCode === null) {
          unrelated.stdin.end();
          await unrelated.exited;
        }
        await settleProvisioningJobsForTests();
        await supply?.();
        await settlePipelineControllerJobs();
        await settlePipelineStopReadLanes();
      } finally {
        restoreCensus();
        if (previousGuardian === undefined) delete process.env.LLV_HELPER_LEASE_ENTRY;
        else process.env.LLV_HELPER_LEASE_ENTRY = previousGuardian;
        if (previousSupervisor === undefined) delete process.env.LLV_PROVISION_FIXTURE_SUPERVISOR;
        else process.env.LLV_PROVISION_FIXTURE_SUPERVISOR = previousSupervisor;
        await removeProvisioningFixture(root);
      }
    }
  }), caseTimeoutMs);
