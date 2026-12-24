import { tmpdir } from "node:os";
import { afterAll, describe, expect, jest, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { builtRevision, prepareExistingRelease, realPorts, releaseBuilt, UpdateRunner, updateFailureDetail, type StepPorts } from "./steps";
import { ReleasePointer, releaseDirFor } from "./release";
import { restorePointer } from "./auto";
import { runGit } from "./git";
import { outputFingerprint } from "./outputFingerprint";
import { setCpuPortsForTests } from "@/lib/runtime/cpuPlacement";
import { CpuPressureGate, DEFAULT_CPU_PRESSURE_POLICY } from "@/lib/runtime/cpuPressure";
import { CHECKOUT_STEPS as STEP_NAMES, type CheckoutStepName as StepName } from "./types";
import * as pid from "./pid";

const TARGET = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const CHECKOUT = "/var/tmp/checkout";
const RELEASES = "/var/tmp/releases";
const RELEASE = `${RELEASES}/a1b2c3d4e5f6`;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

async function retryReleaseFixture() {
  const root = mkdtempSync(join(tmpdir(), "llv-release-retry-")); roots.push(root);
  const git = (args: string[], cwd = root) => {
    const result = childProcess.spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env,
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
    expect(result.status).toBe(0); return result.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.next/\ndist/\noperator.local\nnext-env.d.ts\n");
  writeFileSync(join(root, "source.txt"), "previous\n"); git(["add", "."]);
  const commit = () => git(["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-qm", "fixture"]);
  commit(); const previous = git(["rev-parse", "HEAD"]);
  const stable = join(root, "stable"); git(["worktree", "add", "--detach", stable, previous]);
  mkdirSync(join(stable, ".next")); writeFileSync(join(stable, ".next", "BUILD_ID"), "stable");
  writeFileSync(join(root, "source.txt"), "candidate\n"); git(["add", "source.txt"]); commit();
  const target = git(["rev-parse", "HEAD"]), releasesDir = join(root, "releases"), release = releaseDirFor(releasesDir, target);
  const pointerFile = join(root, "pointer.json"), pointer = new ReleasePointer(pointerFile, root);
  await pointer.publish({ sha: previous, dir: stable });
  const rollback = readFileSync(pointerFile, "utf8");
  const script = join(root, "attempt.ts");
  writeFileSync(script, `
    import { existsSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { UpdateRunner, realPorts } from ${JSON.stringify(join(import.meta.dir, "steps.ts"))};
    import { ReleasePointer } from ${JSON.stringify(join(import.meta.dir, "release.ts"))};
    import { runGit } from ${JSON.stringify(join(import.meta.dir, "git.ts"))};
    import { retentionProcessScan } from ${JSON.stringify(join(import.meta.dir, "retentionInspection.ts"))};
    const root = ${JSON.stringify(root)}, target = ${JSON.stringify(target)};
    const calls: string[] = [];
    // The release retention inventory the production worker runs, read here
    // in process: the worker's lease guardian resolves from a release cwd.
    const scan = async (directory: string) => retentionProcessScan(directory);
    const ports = realPorts(release => new ReleasePointer(${JSON.stringify(pointerFile)}, root).publish(release), {},
      { scan, now: () => Date.parse("2026-01-01T00:00:00Z") });
    ports.now = () => Date.parse("2026-01-01T00:00:00Z");
    ports.memAvailableMb = () => 8192;
    // Keep real Git, preparation, provenance, ready checks and publication.
    // The command port supplies small deterministic install/build outputs.
    ports.run = async (argv, options) => {
      if (argv[0] === "git") return (await runGit(argv.slice(1), options.cwd)).code;
      const step = argv.includes("install") ? "install" : "build"; calls.push(step);
      const output = step === "install" ? "node_modules/fixture/asset.png" : ".next/static/asset.png";
      mkdirSync(join(options.cwd, output, ".."), { recursive: true });
      if (step === "install") {
        // Bun links each installed file from its shared cache, as on Linux.
        const cached = join(root, "package-cache", "asset.png");
        if (!existsSync(cached)) { mkdirSync(join(cached, ".."), { recursive: true }); writeFileSync(cached, step); }
        rmSync(join(options.cwd, output), { force: true });
        linkSync(cached, join(options.cwd, output));
      } else writeFileSync(join(options.cwd, output), step);
      if (step === "build") {
        mkdirSync(join(options.cwd, ".next", "cache", "webpack"), { recursive: true });
        writeFileSync(join(options.cwd, ".next", "cache", "webpack", "0.pack"), "build cache");
        writeFileSync(join(options.cwd, ".next", "BUILD_ID"), "candidate");
        mkdirSync(join(options.cwd, "dist"), { recursive: true });
        writeFileSync(join(options.cwd, "dist", "runtime.mjs"), "generated");
        writeFileSync(join(options.cwd, "next-env.d.ts"), "generated");
      }
      return process.argv[2] === step ? 7 : 0;
    };
    const runner = new UpdateRunner({ checkout: root, remote: root, branch: "main", bun: "fixture-bun",
      logDir: join(root, "logs"), releasesDir: ${JSON.stringify(releasesDir)}, releasePointer: ${JSON.stringify(pointerFile)},
      env: process.env }, ports, () => {});
    await runner.start(target);
    console.log(JSON.stringify({ state: runner.state.state, steps: runner.state.steps, calls }));
  `);
  const start = (fail = "") => {
    const environment = mkdtempSync(join(root, "environment-"));
    for (const name of ["home", "config", "state", "tmp"]) mkdirSync(join(environment, name));
    const result = childProcess.spawnSync(process.execPath, [script, fail], { cwd: root, encoding: "utf8", env: { ...process.env,
      HOME: join(environment, "home"), XDG_CONFIG_HOME: join(environment, "config"), LLV_STATE_DIR: join(environment, "state"),
      TMPDIR: join(environment, "tmp"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, timeout: 30_000 });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as { state: string; calls: string[];
      steps: Array<{ name: string; state: string; tail: string[]; failure: { kind: string; text?: string } | null }> };
  };
  const quarantined = () => {
    const directory = join(root, "quarantine");
    return existsSync(directory) ? readdirSync(directory).map(name => join(directory, name)) : [];
  };
  return { root, target, previous, releasesDir, release, git, start, pointer, pointerFile, rollback, quarantined };
}

test.each(["rollback", "install", "build"])("a fresh process retries the same release after %s with its generated outputs intact", async outcome => {
  const h = await retryReleaseFixture();
  const first = h.start(outcome);
  expect(first.state).toBe(outcome === "rollback" ? "done" : "failed");
  expect(first.calls).toEqual(outcome === "install" ? ["install"] : ["install", "build"]);
  if (outcome === "rollback") {
    expect((await h.pointer.current()).sha).toBe(h.target);
    restorePointer(h.pointerFile, h.rollback);
    expect(readFileSync(h.pointerFile, "utf8")).toBe(h.rollback);
    expect((await h.pointer.current()).sha).not.toBe(h.target);
  }
  const retried = h.start();
  expect(retried.steps.find(step => step.name === "checkout")?.state).toBe("done");
  expect(retried.state).toBe("done");
  expect(retried.calls).toEqual(outcome === "rollback" ? [] : ["install", "build"]);
  expect((await h.pointer.current()).sha).toBe(h.target);
  expect(readFileSync(join(h.release, "node_modules", "fixture", "asset.png"), "utf8")).toBe("install");
}, 15_000);

// 16.12: a deploy built its release, was refused at the stage launch-setup
// gate (the pointer went back), and the retry of the same commit refused
// checkout. Between the attempts the machine kept working: other installs
// linked and unlinked the same cached package files, which moves every
// shared inode's ctime, and release retention trimmed the build's webpack
// cache. Neither is a foreign change to the release's contents.
const machineDrift = {
  "another install links the cached files": (h: Awaited<ReturnType<typeof retryReleaseFixture>>) =>
    linkSync(join(h.root, "package-cache", "asset.png"), join(h.root, "other-install.png")),
  "another install's files are removed": (h: Awaited<ReturnType<typeof retryReleaseFixture>>) => {
    linkSync(join(h.root, "package-cache", "asset.png"), join(h.root, "other-install.png"));
    rmSync(join(h.root, "other-install.png"));
  },
  "retention trims the webpack cache": (h: Awaited<ReturnType<typeof retryReleaseFixture>>) =>
    rmSync(join(h.release, ".next", "cache", "webpack"), { recursive: true }),
};
describe("a deploy refused after preparing its release retries the same commit after machine drift", () => {
  // Retention trims only a release whose ready marker names its HEAD.
  const cases = (Object.keys(machineDrift) as (keyof typeof machineDrift)[]).flatMap(drift => (drift.startsWith("retention")
    ? ["refused after ready"] : ["refused after ready", "install", "build"]).map(outcome => [outcome, drift] as const));
  test.each(cases)("%s, then %s", async (outcome, drift) => {
    const h = await retryReleaseFixture();
    const first = h.start(outcome === "refused after ready" ? "" : outcome);
    expect(first.state).toBe(outcome === "refused after ready" ? "done" : "failed");
    if (outcome === "refused after ready") {
      // The launch-setup refusal puts the previous release back and keeps the candidate's directory.
      restorePointer(h.pointerFile, h.rollback);
      expect(releaseBuilt(h.release, h.target)).toBe(true);
    }
    machineDrift[drift](h);
    const retried = h.start();
    expect(retried.steps.find(step => step.name === "checkout")?.state).toBe("done");
    expect(retried.state).toBe("done");
    expect(retried.calls).toEqual(outcome === "refused after ready" ? [] : ["install", "build"]);
    expect((await h.pointer.current()).sha).toBe(h.target);
    expect(readFileSync(join(h.release, "node_modules", "fixture", "asset.png"), "utf8")).toBe("install");
  }, 20_000);
});

test("a receipt the previous release wrote (format 1) still lets the same commit be reused", async () => {
  const h = await retryReleaseFixture();
  expect(h.start().state).toBe("done");
  restorePointer(h.pointerFile, h.rollback);
  const marker = join(h.git(["rev-parse", "--absolute-git-dir"], h.release), "delegatus-release-outputs.json");
  const record = JSON.parse(readFileSync(marker, "utf8"));
  expect(record.version).toBe(2);
  for (const entry of Object.keys(record.outputs)) record.outputs[entry] = await outputFingerprint(h.release, entry);
  writeFileSync(marker, JSON.stringify({ ...record, version: 1 }));
  const retried = h.start();
  expect(retried.state).toBe("done");
  expect(retried.calls).toEqual([]);
  expect(JSON.parse(readFileSync(marker, "utf8")).version).toBe(2);
}, 20_000);

test.each(["foreign-root", "foreign-nested", "changed-output", "missing-record", "wrong-sha", "damaged-record", "unknown-format"])("a retry moves unproven ignored contents aside whole and checks the target out fresh: %s", async change => {
  const h = await retryReleaseFixture();
  expect(h.start().state).toBe("done");
  restorePointer(h.pointerFile, h.rollback);
  const marker = join(h.git(["rev-parse", "--absolute-git-dir"], h.release), "delegatus-release-outputs.json");
  const relative = change === "foreign-root" ? "operator.local" : join(".next", "static", "foreign.png");
  if (change === "foreign-root" || change === "foreign-nested") writeFileSync(join(h.release, relative), "foreign data");
  if (change === "changed-output") writeFileSync(join(h.release, ".next", "static", "asset.png"), "foreign replacement");
  if (change === "missing-record") rmSync(marker);
  if (change === "wrong-sha") {
    const record = JSON.parse(readFileSync(marker, "utf8")); record.sha = "f".repeat(40); writeFileSync(marker, JSON.stringify(record));
  }
  if (change === "damaged-record") writeFileSync(marker, "{");
  if (change === "unknown-format") writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), version: 3 }));
  const retried = h.start();
  expect(retried.state).toBe("done");
  expect(retried.calls).toEqual(["install", "build"]);
  const log = readFileSync(join(h.root, "logs", "checkout.log"), "utf8");
  expect(log).toContain("cannot be proven generated");
  const [moved, ...others] = h.quarantined();
  expect(others).toEqual([]);
  expect(log).toContain(`Moved the existing directory, whole, to ${moved}`);
  expect(retried.steps.find(step => step.name === "checkout")?.tail.join("\n")).toContain(moved!);
  // Nothing of the refused tree is lost, and it is still a worktree of the checkout.
  if (change === "foreign-root" || change === "foreign-nested") expect(readFileSync(join(moved!, relative), "utf8")).toBe("foreign data");
  if (change === "changed-output") expect(readFileSync(join(moved!, ".next", "static", "asset.png"), "utf8")).toBe("foreign replacement");
  expect(h.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${moved}\n`);
  expect(h.git(["rev-parse", "HEAD"], moved)).toBe(h.target);
  // The target's own path holds a fresh build of it, published.
  if (change === "foreign-root" || change === "foreign-nested") expect(existsSync(join(h.release, relative))).toBe(false);
  expect(readFileSync(join(h.release, ".next", "static", "asset.png"), "utf8")).toBe("build");
  expect(await h.pointer.current()).toEqual({ sha: h.target, dir: h.release });
}, 30_000);

// 18.12: the checkout procedure (docs/deploy-checkout.md) built main in the
// target's release path by hand: a worktree of the checkout made under umask
// 077, installed and built, with no record the runner could verify. The next
// deploy of that commit failed in one second at checkout.
function procedureBuild(h: Awaited<ReturnType<typeof retryReleaseFixture>>) {
  const previous = process.umask(0o077);
  try {
    h.git(["worktree", "add", "--detach", h.release, h.target]);
    mkdirSync(join(h.release, "node_modules", "fixture"), { recursive: true });
    writeFileSync(join(h.release, "node_modules", "fixture", "asset.png"), "procedure install");
    mkdirSync(join(h.release, ".next"), { recursive: true });
    writeFileSync(join(h.release, ".next", "BUILD_ID"), "procedure");
    mkdirSync(join(h.release, "dist"), { recursive: true });
    writeFileSync(join(h.release, "dist", "runtime.mjs"), "procedure build");
  } finally { process.umask(previous); }
}

describe("a build another procedure left at the target's path", () => {
  test("is moved aside whole and the deploy builds the target fresh", async () => {
    const h = await retryReleaseFixture();
    procedureBuild(h);
    const deployed = h.start();
    expect(deployed.state).toBe("done");
    expect(deployed.calls).toEqual(["install", "build"]);
    const [moved, ...others] = h.quarantined();
    expect(others).toEqual([]);
    expect(moved!.startsWith(join(h.root, "quarantine", `${h.target.slice(0, 12)}-20260101T000000Z-`))).toBe(true);
    const checkout = deployed.steps.find(step => step.name === "checkout")!;
    expect(checkout.tail.join("\n")).toContain("cannot be proven generated");
    expect(checkout.tail.join("\n")).toContain(moved!);
    expect(readFileSync(join(moved!, "dist", "runtime.mjs"), "utf8")).toBe("procedure build");
    expect(readFileSync(join(moved!, "node_modules", "fixture", "asset.png"), "utf8")).toBe("procedure install");
    expect(statSync(moved!).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(h.release, ".next", "BUILD_ID"), "utf8")).toBe("candidate");
    expect(await h.pointer.current()).toEqual({ sha: h.target, dir: h.release });
    // The fresh release carries this deployer's own record, so the next
    // deploy of the same commit reuses it without another build.
    restorePointer(h.pointerFile, h.rollback);
    const again = h.start();
    expect(again.state).toBe("done");
    expect(again.calls).toEqual([]);
    expect(h.quarantined()).toEqual([moved]);
  }, 30_000);

  test("a plain directory is renamed aside and the target is checked out fresh", async () => {
    const h = await retryReleaseFixture();
    mkdirSync(join(h.release, "dist"), { recursive: true });
    writeFileSync(join(h.release, "dist", "runtime.mjs"), "copied by hand");
    const deployed = h.start();
    expect(deployed.state).toBe("done");
    const [moved] = h.quarantined();
    expect(readFileSync(join(moved!, "dist", "runtime.mjs"), "utf8")).toBe("copied by hand");
    expect(deployed.steps.find(step => step.name === "checkout")!.tail.join("\n")).toContain("cannot be proven owned by the checkout");
    expect(h.git(["rev-parse", "HEAD"], h.release)).toBe(h.target);
  }, 30_000);

  test("stays while a process works in it, and the deploy says why", async () => {
    const h = await retryReleaseFixture();
    procedureBuild(h);
    const holder = childProcess.spawn("sleep", ["60"], { cwd: h.release, stdio: "ignore" });
    try {
      const refused = h.start();
      expect(refused.state).toBe("failed");
      expect(refused.calls).toEqual([]);
      const failure = refused.steps.find(step => step.name === "checkout")!.failure;
      expect(failure?.kind).toBe("error");
      expect(failure?.text).toContain("cannot be proven generated");
      expect(failure?.text).toContain(`process ${holder.pid} uses it`);
      expect(updateFailureDetail(refused as never)).toContain(`process ${holder.pid} uses it`);
      expect(h.quarantined()).toEqual([]);
      expect(readFileSync(join(h.release, "dist", "runtime.mjs"), "utf8")).toBe("procedure build");
      expect(readFileSync(h.pointerFile, "utf8")).toBe(h.rollback);
    } finally {
      holder.kill("SIGKILL");
      await new Promise(resolve => holder.exitCode !== null || holder.signalCode !== null ? resolve(null) : holder.once("exit", resolve));
    }
    // Once the holder is gone, the same deploy moves it aside and proceeds.
    const retried = h.start();
    expect(retried.state).toBe("done");
    expect(h.quarantined()).toHaveLength(1);
  }, 45_000);

  test("stays when the published pointer names it", async () => {
    const h = await retryReleaseFixture();
    procedureBuild(h);
    const published = JSON.stringify({ sha: h.target, dir: h.release, checkoutHead: h.git(["rev-parse", "HEAD"]), publishedAt: "2026-01-01T00:00:00.000Z" });
    writeFileSync(h.pointerFile, published);
    const refused = h.start();
    expect(refused.state).toBe("failed");
    expect(refused.steps.find(step => step.name === "checkout")!.failure?.text).toContain("it is the published release");
    expect(h.quarantined()).toEqual([]);
    expect(readFileSync(h.pointerFile, "utf8")).toBe(published);
    expect(readFileSync(join(h.release, "dist", "runtime.mjs"), "utf8")).toBe("procedure build");
  }, 30_000);

  test("stays when the pointer cannot be read", async () => {
    const h = await retryReleaseFixture();
    procedureBuild(h);
    writeFileSync(h.pointerFile, "{");
    const refused = h.start();
    expect(refused.state).toBe("failed");
    expect(refused.steps.find(step => step.name === "checkout")!.failure?.text).toContain("the release pointer cannot be read");
    expect(h.quarantined()).toEqual([]);
    expect(existsSync(join(h.release, "dist", "runtime.mjs"))).toBe(true);
  }, 30_000);

  test("stays when its worktree is locked", async () => {
    const h = await retryReleaseFixture();
    procedureBuild(h);
    h.git(["worktree", "lock", "--reason", "kept by hand", h.release]);
    const refused = h.start();
    expect(refused.state).toBe("failed");
    const checkout = refused.steps.find(step => step.name === "checkout")!;
    expect(checkout).toMatchObject({ state: "failed", exitCode: null, failure: { kind: "error" } });
    expect(checkout.failure?.text).toContain("cannot be proven generated");
    expect(checkout.failure?.text).toContain("git refused to move it");
    expect(existsSync(join(h.release, "dist", "runtime.mjs"))).toBe(true);
    expect(h.quarantined()).toEqual([]);
  }, 30_000);
});

// An attacker can compute the receipt's entire payload. Its authority must
// come from the owning checkout's registration, never from those values.
function forgedOutputs(release: string, sha: string) {
  const hash = createHash("sha256"), pending = [".next"];
  while (pending.length) {
    const entry = pending.pop()!, file = join(release, entry), stat = lstatSync(file, { bigint: true });
    hash.update(JSON.stringify([entry, String(stat.dev), String(stat.ino), String(stat.mode)]));
    if (stat.isDirectory()) for (const name of readdirSync(file).sort().reverse()) pending.push(`${entry}/${name}`);
    else hash.update(JSON.stringify([String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs), stat.isSymbolicLink() ? readlinkSync(file) : null]));
  }
  const stat = lstatSync(release, { bigint: true });
  return JSON.stringify({ version: 1, sha, directory: release, device: String(stat.dev), inode: String(stat.ino), outputs: { ".next/": hash.digest("hex") } });
}

// Git moves a tree whose registration is intact; it refuses one whose
// metadata contradicts its registration, and that tree stays with the reason.
const FORGED_MOVED = new Set(["pointer-symlink", "admin-symlink", "unregistered-admin", "bad-backlink", "foreign-common", "receipt-symlink", "receipt-hardlink"]);
test.each(["local-git", "foreign-pointer", "peer-pointer", "pointer-symlink", "admin-symlink", "unregistered-admin", "bad-backlink", "foreign-common", "receipt-symlink", "receipt-hardlink"])(
  "forged provenance never grants reuse: %s", async attack => {
    const h = await retryReleaseFixture();
    h.git(["worktree", "add", "--detach", h.release, h.target]);
    mkdirSync(join(h.release, ".next"));
    const foreign = join(h.release, ".next", "foreign.png"); writeFileSync(foreign, "foreign media");
    const pointer = join(h.release, ".git");
    let admin = h.git(["rev-parse", "--absolute-git-dir"], h.release);
    if (attack === "local-git") {
      rmSync(pointer);
      h.git(["init", "-q"], h.release);
      h.git(["fetch", "-q", h.root, h.target], h.release);
      h.git(["reset", "--mixed", h.target], h.release);
      admin = join(h.release, ".git");
    }
    if (attack === "foreign-pointer" || attack === "foreign-common") {
      const fake = join(h.root, "foreign-admin");
      h.git(["clone", "-q", "--bare", h.root, fake]);
      h.git(["--git-dir", fake, "config", "core.bare", "false"]);
      if (attack === "foreign-pointer") {
        writeFileSync(pointer, `gitdir: ${fake}\n`); admin = fake;
        h.git(["reset", "--mixed", h.target], h.release);
      } else writeFileSync(join(admin, "commondir"), `${fake}\n`);
    }
    if (attack === "peer-pointer") {
      const peer = join(h.root, "peer"); h.git(["worktree", "add", "--detach", peer, h.target]);
      admin = h.git(["rev-parse", "--absolute-git-dir"], peer);
      writeFileSync(pointer, readFileSync(join(peer, ".git")));
    }
    if (attack === "pointer-symlink") {
      const redirected = join(h.root, "redirected-pointer"); renameSync(pointer, redirected); symlinkSync(redirected, pointer);
    }
    if (attack === "admin-symlink" || attack === "unregistered-admin") {
      const moved = join(h.root, ".git", "moved-admin"); renameSync(admin, moved);
      writeFileSync(join(moved, "commondir"), `${join(h.root, ".git")}\n`);
      if (attack === "admin-symlink") symlinkSync(moved, admin, "dir");
      else { admin = moved; writeFileSync(pointer, `gitdir: ${admin}\n`); }
    }
    if (attack === "bad-backlink") writeFileSync(join(admin, "gitdir"), `${join(h.root, "unrelated", ".git")}\n`);
    const marker = join(admin, "delegatus-release-outputs.json");
    if (attack === "receipt-symlink" || attack === "receipt-hardlink") {
      const forged = join(h.root, "forged-receipt.json"); writeFileSync(forged, forgedOutputs(h.release, h.target));
      if (attack === "receipt-symlink") symlinkSync(forged, marker);
      else linkSync(forged, marker);
    } else writeFileSync(marker, forgedOutputs(h.release, h.target));
    const result = h.start();
    // A forged receipt never grants reuse: the tree is refused, its media is
    // kept whole, and no install or build ever runs in it.
    expect(readFileSync(join(h.root, "logs", "checkout.log"), "utf8")).toContain("checkout was refused");
    const [moved, ...others] = h.quarantined();
    expect(others).toEqual([]);
    if (FORGED_MOVED.has(attack)) {
      expect(result.state).toBe("done");
      expect(result.calls).toEqual(["install", "build"]);
      expect(readFileSync(join(moved!, ".next", "foreign.png"), "utf8")).toBe("foreign media");
      expect(existsSync(join(h.release, ".next", "foreign.png"))).toBe(false);
      expect(await h.pointer.current()).toEqual({ sha: h.target, dir: h.release });
    } else {
      expect(moved).toBeUndefined();
      expect(result.state).toBe("failed");
      expect(result.steps.find(step => step.name === "checkout")?.failure?.text).toContain("git refused to move it");
      expect(result.calls).toEqual([]);
      expect(readFileSync(foreign, "utf8")).toBe("foreign media");
      expect(readFileSync(h.pointerFile, "utf8")).toBe(h.rollback);
    }
  }, 30_000,
);

test("release provenance needs the configured owner and supports an owner that is itself a worktree", async () => {
  const h = await retryReleaseFixture(); expect(h.start().state).toBe("done");
  const peer = join(h.root, "owner-worktree"); h.git(["worktree", "add", "--detach", peer, h.target]);
  expect(await prepareExistingRelease(h.release)).not.toBeNull();
  expect(await prepareExistingRelease(h.release, peer)).toBeNull();
}, 15_000);

test("checkout refuses foreign metadata even when its index conceals ignored data", async () => {
  const h = await retryReleaseFixture(); h.git(["worktree", "add", "--detach", h.release, h.target]);
  rmSync(join(h.release, ".git")); h.git(["init", "-q"], h.release);
  h.git(["fetch", "-q", h.root, h.target], h.release); h.git(["reset", "--mixed", h.target], h.release);
  // There is no ignored output to trigger the receipt reader here.
  const result = h.start();
  expect(readFileSync(join(h.root, "logs", "checkout.log"), "utf8")).toContain("cannot be proven owned by the checkout");
  expect(result.calls).toEqual([]);
  expect(result.steps.find(step => step.name === "checkout")?.failure?.text).toContain("git refused to move it");
  expect(h.quarantined()).toEqual([]);
}, 30_000);

test.each(["backlink", "receipt", "temporary", "directory"])("a metadata substitution during generation cannot record a receipt: %s", async attack => {
  const h = await retryReleaseFixture(); h.git(["worktree", "add", "--detach", h.release, h.target]);
  const admin = h.git(["rev-parse", "--absolute-git-dir"], h.release), marker = join(admin, "delegatus-release-outputs.json");
  const foreign = join(h.root, "foreign-receipt.json"); writeFileSync(foreign, "preserve");
  const ports = realPorts(() => {});
  await expect(ports.withGeneratedOutputs!(h.release, h.target, async () => {
    mkdirSync(join(h.release, ".next")); writeFileSync(join(h.release, ".next", "generated.png"), "generated");
    await Promise.resolve();
    if (attack === "backlink") writeFileSync(join(admin, "gitdir"), `${join(h.root, "foreign", ".git")}\n`);
    if (attack === "receipt") symlinkSync(foreign, marker);
    if (attack === "temporary") symlinkSync(foreign, `${marker}.${process.pid}.tmp`);
    if (attack === "directory") {
      const moved = join(h.root, "moved-release"); renameSync(h.release, moved); mkdirSync(h.release);
      writeFileSync(join(h.release, ".git"), readFileSync(join(moved, ".git")));
    }
    return 0;
  }, h.root)).rejects.toThrow();
  expect(readFileSync(foreign, "utf8")).toBe("preserve");
  if (attack === "receipt") expect(lstatSync(marker).isSymbolicLink()).toBeTrue();
  else expect(existsSync(marker)).toBeFalse();
});

test("retry recovery preserves a file created after the deleted-path listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "llv-release-recovery-race-")); roots.push(root);
  const git = (args: string[]) => {
    const result = childProcess.spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", ...args], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "source.txt"), "committed\n"); git(["add", "source.txt"]); git(["commit", "-qm", "initial"]);
  rmSync(join(root, "source.txt"));
  let injected = false;
  const refusal = await prepareExistingRelease(root, undefined, async (args, cwd) => {
    if (args[0] === "checkout-index") { injected = true; writeFileSync(join(root, "source.txt"), "late unique data\n"); }
    return runGit(args, cwd);
  });
  expect(injected).toBeTrue(); expect(refusal).not.toBeNull();
  expect(readFileSync(join(root, "source.txt"), "utf8")).toBe("late unique data\n");
});

interface Script { lines?: string[]; exit?: number }

/* A stubbed spawn: each step's command is recognised by its argv and answers
   with scripted lines and an exit code. Nothing real runs. */
function harness(scripts: Partial<Record<StepName, Script>>, overrides: Partial<StepPorts> = {}, stepTimeoutMs?: Partial<Record<StepName, number>>, livenessPollMs?: number, releaseIdleTimeoutMs?: number) {
  const logDir = mkdtempSync(join(tmpdir(), "llv-self-update-steps-"));
  roots.push(logDir);
  const calls: string[][] = [];
  const cwds: string[] = [];
  const published: { sha: string; dir: string }[] = [];
  let clock = 1_000;
  const ports: StepPorts = {
    async run(command, { cwd, onLine }) {
      calls.push(command);
      cwds.push(cwd);
      const step = stepOf(command);
      clock += 250;
      for (const line of scripts[step]?.lines ?? [`${step} ok`]) onLine(line);
      return scripts[step]?.exit ?? 0;
    },
    memAvailableMb: () => 8_192,
    revParse: async () => TARGET,
    exists: () => false,
    buildIdReadable: () => true,
    publish: (release) => { published.push(release); },
    now: () => clock,
    prepareExistingRelease: async () => null,
    ...overrides,
  };
  const runner = new UpdateRunner(
    { checkout: CHECKOUT, remote: "/var/tmp/remote.git", branch: "main", bun: "/opt/bun", logDir, releasesDir: RELEASES, env: { PATH: "/usr/bin" }, stepTimeoutMs, livenessPollMs, releaseIdleTimeoutMs },
    ports,
    () => {},
  );
  return { runner, calls, cwds, published, logDir };
}

function stepOf(command: string[]): StepName {
  if (command.includes("fetch")) return "fetch";
  if (command.includes("checkout") || command.includes("worktree")) return "checkout";
  if (command.includes("install")) return "install";
  if (command.includes("build")) return "build";
  throw new Error(`unexpected command ${command.join(" ")}`);
}

async function flushPromises() {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
}

test.each(["fetch", "checkout", "install", "build"] as const)("deployment diagnostics retain the %s phase and exit cause", async name => {
  const { runner } = harness({ [name]: { exit: 7 } });
  await runner.start(TARGET);
  expect(updateFailureDetail(runner.state)).toBe(`Release ${name} failed: exit 7`);
});

test.each(["install", "build"])("%s output renews its deadline beyond the old total limit", async name => {
  let output: (line: string) => void = () => {};
  let finish: (code: number) => void = () => {};
  let entered = () => {};
  const building = new Promise<void>(resolve => { entered = resolve; });
  jest.useFakeTimers();
  try {
    const { runner } = harness({}, { now: () => Date.now(), run: async (command, options) => {
      if (!command.includes(name)) return 0;
      output = options.onLine;
      return new Promise<number>(resolve => { finish = resolve; entered(); });
    } });
    const done = runner.start(TARGET);
    await building;
    for (let phase = 0; phase < 2; phase++) {
      jest.advanceTimersByTime(29 * 60_000);
      output(`completed phase ${phase}`);
      await flushPromises();
      expect(runner.state.state).toBe("running");
    }
    finish(0); await done;
    expect(runner.state.state).toBe("done");
  } finally { finish(0); jest.useRealTimers(); }
});

test.each((["install", "build"] as const).flatMap(name => (["silence", "total"] as const).map(reason => ({ name, reason }))))("$name has a bounded $reason deadline with load and elapsed evidence", async ({ name, reason }) => {
  let output: (line: string) => void = () => {};
  let finish: (code: number) => void = () => {};
  let entered = () => {};
  const building = new Promise<void>(resolve => { entered = resolve; });
  let aborts = 0;
  jest.useFakeTimers();
  try {
    const { runner, logDir } = harness({}, { now: () => Date.now(), cpuLoad: () => ({ load1: 23.5, cpus: 24 }), abort: () => { aborts++; },
      run: async (command, options) => {
        if (!command.includes(name)) return 0;
        output = options.onLine;
        return new Promise<number>(resolve => { finish = resolve; entered(); });
      },
    });
    const done = runner.start(TARGET); await building;
    const totalMinutes = name === "install" ? 60 : 120;
    const rounds = reason === "silence" ? 1 : Math.floor(totalMinutes / 29);
    for (let phase = 0; phase < rounds; phase++) {
      jest.advanceTimersByTime(29 * 60_000); output(`phase ${phase}`); await flushPromises();
      expect(runner.state.state).toBe("running");
    }
    jest.advanceTimersByTime((reason === "silence" ? 30 : totalMinutes - rounds * 29) * 60_000);
    await done;
    const minutes = reason === "silence" ? 59 : totalMinutes;
    expect(runner.state.steps.find(step => step.name === name)?.failure).toMatchObject({ kind: "timeout", reason, minutes, load1: 23.5, cpus: 24 });
    expect(updateFailureDetail(runner.state)).toContain(`Release ${name} failed: timeout after ${minutes} minutes`);
    expect(updateFailureDetail(runner.state)).toContain("load avg1 23.50 on 24 CPUs");
    expect(readFileSync(join(logDir, `${name}.log`), "utf8")).toContain("timeout after");
    expect(aborts).toBe(1);
    const saved = JSON.stringify(runner.state);
    output("late success"); finish(0); await flushPromises();
    expect(JSON.stringify(runner.state)).toBe(saved);
  } finally { finish(0); jest.useRealTimers(); }
});

test.each(["install", "build"])("%s silence expiry preserves a queued successful exit", async name => {
  let finish: (code: number) => void = () => {};
  let waiting = false;
  jest.useFakeTimers();
  try {
    const { runner } = harness({}, { now: Date.now, childAlive: () => waiting ? null : true,
      run: async command => {
        if (!command.includes(name)) return 0;
        waiting = true;
        return new Promise<number>(resolve => { finish = code => { waiting = false; resolve(code); }; });
      },
    }, {}, 10, 100);
    const done = runner.start(TARGET); await flushPromises();
    jest.advanceTimersByTime(100); await flushPromises();
    expect(runner.state.state).toBe("running");
    finish(0); await done;
    expect(runner.state.state).toBe("done");
  } finally { finish(0); jest.useRealTimers(); }
});

test("a refused timeout cleanup keeps the timeout cause in deployment diagnostics", async () => {
  let finish: (code: number) => void = () => {};
  jest.useFakeTimers();
  try {
    const { runner } = harness({}, { now: Date.now,
      run: async command => command.includes("build") ? new Promise<number>(resolve => { finish = resolve; }) : 0,
      abort: async () => { throw new Error("scope stop refused"); },
    }, { build: 100 });
    const done = runner.start(TARGET); await flushPromises();
    jest.advanceTimersByTime(100); await done;
    expect(updateFailureDetail(runner.state)).toContain("Release build failed: timeout after");
    expect(updateFailureDetail(runner.state)).toContain("scope stop refused");
  } finally { finish(0); jest.useRealTimers(); }
});

test.each(["install", "build"])("a real process restart interrupts %s without renewing its budget", async name => {
  const root = mkdtempSync(join(tmpdir(), "release-build-restart-")); roots.push(root);
  const saved = join(root, "saved.json");
  const code = `
    import { UpdateRunner } from ${JSON.stringify(join(import.meta.dir, "steps.ts"))};
    import { readFileSync, writeFileSync } from "node:fs";
    const runner = new UpdateRunner({ checkout: ${JSON.stringify(root)}, remote: "fixture", branch: "main", bun: "bun",
      logDir: ${JSON.stringify(join(root, "logs"))}, releasesDir: ${JSON.stringify(join(root, "releases"))}, env: {} }, {
      run: async command => { if (command.includes(${JSON.stringify(name)})) { writeFileSync(${JSON.stringify(saved)}, JSON.stringify(runner.state)); process.exit(0); } return 0; },
      memAvailableMb: () => 8192, revParse: async () => ${JSON.stringify(TARGET)}, exists: () => false,
      buildIdReadable: () => true, publish: () => {}, now: () => 1000,
    }, () => {});
    if (process.env.FIXTURE_GENERATION === "first") await runner.start(${JSON.stringify(TARGET)});
    else { runner.restore(JSON.parse(readFileSync(${JSON.stringify(saved)}, "utf8"))); console.log(JSON.stringify(runner.state)); }
  `;
  const run = async (generation: string) => {
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: root, env: { ...process.env, FIXTURE_GENERATION: generation }, stdout: "pipe", stderr: "pipe" });
    const [status, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ status, error }).toEqual({ status: 0, error: "" });
    return output;
  };
  await run("first");
  const restored = JSON.parse(await run("second"));
  expect(restored.state).toBe("failed");
  expect(restored.steps.find((step: { name: string }) => step.name === name).failure).toEqual({ kind: "interrupted" });
});

test.skipIf(process.platform !== "linux")("a timeout retains its cause while the real build child exits during cleanup", async () => {
  const base = mkdtempSync(join(tmpdir(), "release-timeout-cause-")); roots.push(base);
  const real = realPorts(() => {});
  const { runner } = harness({}, {
    now: Date.now, childAlive: real.childAlive, abort: real.abort,
    run: (command, options) => command.includes("build")
      ? real.run([process.execPath, "-e", 'console.log("compiling"); setInterval(() => {}, 1000);'], { ...options, work: undefined, cwd: base, env: { ...process.env, TMPDIR: base } as Record<string, string> })
      : Promise.resolve(0),
  }, { build: 100 });
  try {
    await runner.start(TARGET);
    expect(runner.state.steps.find(step => step.name === "build")?.failure).toMatchObject({ kind: "timeout", reason: "total" });
  } finally { await real.abort(); }
});

test.skipIf(process.platform !== "linux").each(([["install", "silence"], ["install", "total"], ["build", "silence"], ["build", "total"]] as const))(
  "a parent observes UpdateRunner terminate a real %s child on its %s deadline",
  async (name, reason) => {
    const base = mkdtempSync(join(tmpdir(), "release-deadline-child-")); roots.push(base);
    const ownedFile = join(base, "owned-child.json");
    const source = `
      import { UpdateRunner, realPorts, updateFailureDetail, prepareExistingRelease } from ${JSON.stringify(join(import.meta.dir, "steps.ts"))};
      import { setCpuPortsForTests } from ${JSON.stringify(join(import.meta.dir, "../runtime/cpuPlacement.ts"))};
      import { readStartIdentity } from ${JSON.stringify(join(import.meta.dir, "pid.ts"))};
      import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
      import { spawnSync } from "node:child_process";
      const base = process.argv[1], name = process.argv[2], reason = process.argv[3], ownedFile = process.argv[4];
      process.env.DELEGATUS_AGENT_CPU = "off";
      process.env.FIXTURE_REASON = reason;
      const fixtureBun = base + "/fixture-bun";
      writeFileSync(fixtureBun, '#!/bin/sh\\nmkdir -p .next\\nprintf fixture > .next/deadline.png\\nprintf "CHILD_PID=%s\\n" "$$"\\n' +
        'if [ "$FIXTURE_REASON" = "total" ]; then\\n  while :; do printf "progress\\n"; sleep 0.02; done\\n' +
        'else\\n  while :; do sleep 1; done\\nfi\\n');
      chmodSync(fixtureBun, 0o755);
      const checkout = base + "/checkout"; mkdirSync(checkout);
      const git = (args, cwd = checkout) => {
        const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env,
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      git(["init", "-q", "-b", "main"]);
      writeFileSync(checkout + "/source.txt", "fixture");
      writeFileSync(checkout + "/.gitignore", ".next/\\n"); git(["add", "."]);
      git(["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-qm", "fixture"]);
      const target = git(["rev-parse", "HEAD"]);
      setCpuPortsForTests({ probe: () => ({ kind: "not-applicable", reason: "isolated process fixture" }) });
      const published = [];
      const ports = realPorts(release => { published.push(release); });
      const runner = new UpdateRunner({ checkout, remote: "fixture", branch: "main", bun: fixtureBun,
        logDir: base + "/logs", releasesDir: base + "/releases", env: { ...process.env, TMPDIR: base },
        // Allow the receipt's child startup and identity checks before the
        // command deadline under test; the independent parent guard stays bounded.
        stepTimeoutMs: { [name]: 1_000 }, releaseIdleTimeoutMs: 500, livenessPollMs: 10 }, {
        ...ports,
        async run(command, options) {
          if (command[0] === "git" && command[1] === "worktree") { git(command.slice(1), options.cwd); return 0; }
          if (!command.includes(name)) return 0;
          mkdirSync(options.cwd, { recursive: true });
          return ports.run(command, {
            ...options,
            onLine(line) {
              if (line.startsWith("CHILD_PID=")) {
                const pid = Number(line.slice(10));
                writeFileSync(ownedFile, JSON.stringify({ pid, startIdentity: readStartIdentity(pid) }));
              }
              options.onLine(line);
            },
          });
        },
        memAvailableMb: () => 8192, revParse: async () => target, exists: () => false,
        buildIdReadable: () => true,
      }, () => {});
      await runner.start(target);
      process.stdout.write(JSON.stringify({ state: runner.state.state, failure: runner.state.steps.find(step => step.name === name).failure,
        detail: updateFailureDetail(runner.state), published, refusal: await prepareExistingRelease(runner.state.releaseDir, checkout) }));
    `;
    const env = { ...process.env, DELEGATUS_AGENT_CPU: "off", TMPDIR: base, HOME: join(base, "home"),
      XDG_CONFIG_HOME: join(base, "config"), LLV_STATE_DIR: join(base, "state") };
    mkdirSync(env.HOME); mkdirSync(env.XDG_CONFIG_HOME); mkdirSync(env.LLV_STATE_DIR);
    const child = Bun.spawn([process.execPath, "-e", source, base, name, reason, ownedFile], {
      cwd: base, env, stdout: "pipe", stderr: "pipe", detached: true,
    });
    const owner = child.pid ? { pid: child.pid, startIdentity: pid.readStartIdentity(child.pid)! } : null;
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([status, stdout, stderr]) => ({ status, stdout, stderr })),
        new Promise<never>((_, reject) => { guard = setTimeout(() => reject(new Error(`independent ${reason} deadline guard expired`)), 5_000); }),
      ]);
      if (result.status !== 0) throw new Error(JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr }));
      const observed = JSON.parse(result.stdout);
      expect(observed.state).toBe("failed");
      expect(observed.detail).toContain(`Release ${name} failed: timeout after`);
      expect(observed.failure).toMatchObject({ kind: "timeout", reason });
      expect(observed.published).toEqual([]);
      expect(observed.refusal).toBeNull();
      const owned = JSON.parse(readFileSync(ownedFile, "utf8")) as pid.RecordedPid;
      expect(owned.startIdentity).toBeTruthy();
      expect(pid.sameProcess(owned)).toBe(false);
    } finally {
      if (guard) clearTimeout(guard);
      const recorded = existsSync(ownedFile) ? JSON.parse(readFileSync(ownedFile, "utf8")) as pid.RecordedPid : null;
      if (recorded?.startIdentity) pid.signalGroup(recorded, "SIGKILL");
      if (owner && pid.sameProcess(owner)) pid.signalGroup(owner, "SIGKILL");
      await child.exited;
    }
  },
);

test.skipIf(process.platform !== "linux")("CPU placement off never treats a command argument as an owned scope", async () => {
  const base = mkdtempSync(join(tmpdir(), "release-scope-argument-")); roots.push(base);
  const previous = process.env.DELEGATUS_AGENT_CPU;
  const unitArgument = `--unit=delegatus-test-${basename(base)}.scope`;
  process.env.DELEGATUS_AGENT_CPU = "off";
  let ready = () => {};
  const started = new Promise<void>(resolve => { ready = resolve; });
  let owned: pid.RecordedPid | null = null;
  const ports = realPorts(() => {});
  const done = ports.run(["/bin/sh", "-c", "echo $$; exec sleep 600", unitArgument], {
    cwd: base, env: { ...process.env, TMPDIR: base } as Record<string, string>, work: "update-build", onLine: line => {
      const child = Number(line);
      if (child > 0) { owned = { pid: child, startIdentity: pid.readStartIdentity(child)! }; ready(); }
    },
  }).catch(error => error);
  const control = spyOn(childProcess, "execFile").mockImplementation(((_command: string, _args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => { callback(null, "", ""); return {}; }) as unknown as typeof childProcess.execFile);
  try {
    await started;
    await ports.abort();
    expect(control).not.toHaveBeenCalled();
  } finally {
    control.mockRestore();
    if (owned) pid.signalGroup(owned, "SIGKILL");
    await done;
    if (previous === undefined) delete process.env.DELEGATUS_AGENT_CPU; else process.env.DELEGATUS_AGENT_CPU = previous;
  }
});

test.skipIf(process.platform !== "linux")("abort reaps a build child that ignores TERM before returning", async () => {
  const base = mkdtempSync(join(tmpdir(), "release-hung-child-")); roots.push(base);
  let ready = () => {};
  const started = new Promise<void>(resolve => { ready = resolve; });
  let owned: pid.RecordedPid | null = null;
  const ports = realPorts(() => {});
  const done = ports.run([process.execPath, "-e", 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);'], {
    cwd: base, env: { ...process.env, TMPDIR: base } as Record<string, string>, onLine: line => {
      const child = Number(line);
      if (child > 0) { owned = { pid: child, startIdentity: pid.readStartIdentity(child)! }; ready(); }
    },
  }).catch(error => error);
  try {
    await started;
    await ports.abort();
    const stillOwned = (): boolean | null => owned && pid.sameProcess(owned);
    expect(stillOwned()).toBe(false);
  } finally {
    if (owned) pid.signalGroup(owned, "SIGKILL");
    await done;
  }
}, 10_000);

describe("child exit while command output is draining", () => {
  // A missing PID can still have a normal exit event queued. The deadline
  // gives that event one I/O turn and one polling interval; absent a status,
  // the bounded wait expires as a timeout. A reported end without an exit
  // code proves interruption. Fake timers must advance the wait after I/O.
  test.each(["lost", "alive", "recovered"])("a %s child with no exit notification times out after a bounded wait", async (presence) => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough(),
    });
    let alive = true;
    let aborts = 0;
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
    const sameProcess = spyOn(pid, "sameProcess").mockImplementation(() => alive);
    // The fake child must have a recorded identity on every supported platform.
    const identity = spyOn(pid, "readStartIdentity").mockReturnValue("fixture-start");
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (_command, options) => real.run(["fixture"], { ...options, cwd: logDir, env: { TMPDIR: logDir } }),
      childAlive: real.childAlive,
      // The spawned child is a fixture; never signal the test process.
      abort: () => { aborts += 1; },
    }, { fetch: 100 }, 10);
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      jest.advanceTimersByTime(15);
      alive = presence === "alive";
      jest.advanceTimersByTime(5);
      await flushPromises();
      expect(runner.state.state).toBe("running");
      // Repeated missing-PID polls cannot establish an absent exit status.
      jest.advanceTimersByTime(10);
      await flushPromises();
      expect(runner.state.state).toBe("running");
      jest.advanceTimersByTime(30);
      if (presence === "recovered") alive = true;
      jest.advanceTimersByTime(39);
      await flushPromises();
      expect(runner.state.state).toBe("running");
      jest.advanceTimersByTime(1);
      if (presence === "lost") {
        await flushPromises();
        expect(runner.state.steps[0]?.state).toBe("running");
        await new Promise<void>((resolve) => setImmediate(resolve));
        jest.advanceTimersByTime(9);
        await flushPromises();
        expect(runner.state.steps[0]?.state).toBe("running");
        expect(aborts).toBe(0);
        jest.advanceTimersByTime(1);
      }
      await run;
      expect(runner.state.steps[0]).toMatchObject({
        state: "failed", exitCode: null,
        failure: { kind: "timeout", minutes: 100 / 60_000 },
      });
      expect(runner.state.steps.slice(1).every((step) => step.state === "pending")).toBe(true);
      expect(aborts).toBe(1);
      // A late status cannot overwrite the failure already reported.
      child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await flushPromises();
      expect(runner.state.state).toBe("failed");
      expect(runner.state.steps[0]?.failure?.kind).toBe("timeout");
      jest.advanceTimersByTime(100);
      await flushPromises();
      expect(aborts).toBe(1);
    } finally {
      child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      jest.useRealTimers(); spawn.mockRestore(); sameProcess.mockRestore(); identity.mockRestore();
    }
  });

  test("a lost child with no notification settles with real deadline timers", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough(),
    });
    let aborts = 0;
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
    const sameProcess = spyOn(pid, "sameProcess").mockReturnValue(false);
    const identity = spyOn(pid, "readStartIdentity").mockReturnValue("fixture-start");
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (_command, options) => real.run(["fixture"], { ...options, cwd: logDir, env: { TMPDIR: logDir } }),
      childAlive: real.childAlive,
      // The fake child's PID belongs to the test process; never signal it.
      abort: () => { aborts += 1; },
    }, { fetch: 100 }, 10);
    try {
      // The real deadline alone must settle this run.
      await runner.start(TARGET);
      expect(runner.state.steps[0]).toMatchObject({
        state: "failed", exitCode: null, failure: { kind: "timeout", minutes: 100 / 60_000 },
      });
      expect(runner.state.steps.slice(1).every((step) => step.state === "pending")).toBe(true);
      expect(aborts).toBe(1);
    } finally {
      child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      spawn.mockRestore(); sameProcess.mockRestore(); identity.mockRestore();
    }
  }, 1_000);

  test.each([15, 25, 35, 85].flatMap((eventAt) => [0, 23].map((code) => [code, eventAt])))("exit %i delivered at %i ms keeps its exit status", async (code, eventAt) => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, exitCode: null as number | null, signalCode: null,
      stdout: new PassThrough(), stderr: new PassThrough(),
    });
    let alive = true;
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
    const sameProcess = spyOn(pid, "sameProcess").mockImplementation(() => alive);
    const identity = spyOn(pid, "readStartIdentity").mockReturnValue("fixture-start");
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (command, options) => command.includes("fetch") ? real.run(["fixture"], { ...options, cwd: logDir, env: { TMPDIR: logDir } }) : Promise.resolve(0),
      childAlive: real.childAlive,
    }, { fetch: 100 }, 10);
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      jest.advanceTimersByTime(10);
      await flushPromises();
      jest.advanceTimersByTime(5);
      alive = false;
      if (eventAt === 15) {
        child.exitCode = code;
        child.emit("exit", code, null);
      }
      jest.advanceTimersByTime(5);
      await flushPromises();
      // The PID is gone, but stdout/stderr still hold the run promise open.
      expect(runner.state.steps[0]?.state).toBe("running");
      if (eventAt > 15) {
        jest.advanceTimersByTime(eventAt - 20);
        await flushPromises();
        expect(runner.state.steps[0]?.state).toBe("running");
        child.exitCode = code;
        child.emit("exit", code, null);
      }
      jest.advanceTimersByTime(10);
      await flushPromises();
      // The recorded status wins even after several polls of a missing PID.
      expect(runner.state.steps[0]?.state).toBe("running");
      child.stdout.end("last output\n"); child.stderr.end();
      child.emit("close", code, null);
      await run;
      expect(runner.state.steps[0]).toMatchObject({
        state: code === 0 ? "done" : "failed", exitCode: code,
        failure: code === 0 ? null : { kind: "exit", code }, tail: ["last output"],
      });
      expect(runner.state.state).toBe(code === 0 ? "done" : "failed");
    } finally {
      child.stdout.destroy(); child.stderr.destroy();
      child.emit("close", code, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      jest.useRealTimers(); spawn.mockRestore(); sameProcess.mockRestore(); identity.mockRestore();
    }
  });

  test.each(["closed", "draining"])("a signal with %s output is interrupted without an exit code", async (output) => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, exitCode: null, signalCode: null as NodeJS.Signals | null,
      stdout: new PassThrough(), stderr: new PassThrough(),
    });
    let alive = true;
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
    const sameProcess = spyOn(pid, "sameProcess").mockImplementation(() => alive);
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (_command, options) => real.run(["fixture"], { ...options, cwd: logDir, env: { TMPDIR: logDir } }),
      childAlive: real.childAlive,
    }, { fetch: 100 }, 10);
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      jest.advanceTimersByTime(15);
      alive = false;
      child.signalCode = "SIGTERM";
      child.emit("exit", null, "SIGTERM");
      if (output === "closed") {
        child.stdout.end(); child.stderr.end(); child.emit("close", null, "SIGTERM");
        // Let run() settle before the next poll, as it does with empty pipes.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await flushPromises();
      }
      jest.advanceTimersByTime(5);
      await run;
      expect(runner.state.steps[0]).toMatchObject({ state: "failed", exitCode: null, failure: { kind: "interrupted" } });
      expect(runner.state.steps.slice(1).every((step) => step.state === "pending")).toBe(true);
    } finally {
      child.stdout.end(); child.stderr.end(); child.emit("close", null, "SIGTERM");
      await new Promise<void>((resolve) => setImmediate(resolve));
      jest.useRealTimers(); spawn.mockRestore(); sameProcess.mockRestore();
    }
  });

  test.each([0, 23])("a real child exiting %i records its final output and status", async (code) => {
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (command, options) => command.includes("fetch")
        ? real.run([process.execPath, "-e", `console.log("final output"); process.exit(${code});`], { ...options, cwd: logDir, env: { TMPDIR: logDir } })
        : Promise.resolve(0),
      childAlive: real.childAlive,
    }, { fetch: 5_000 }, 1);
    await runner.start(TARGET);
    expect(runner.state.steps[0]).toMatchObject({
      state: code === 0 ? "done" : "failed", exitCode: code,
      failure: code === 0 ? null : { kind: "exit", code }, tail: ["final output"],
    });
  });

  test.skipIf(process.platform !== "linux").each([0, 23])("a real child exiting %i before the deadline retains its queued status", async (code) => {
    const spawn = spyOn(childProcess, "spawn");
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (command, options) => command.includes("fetch")
        ? real.run([process.execPath, "-e", `console.log("final output"); process.exit(${code});`], { ...options, cwd: logDir, env: { TMPDIR: logDir } })
        : Promise.resolve(0),
      childAlive: real.childAlive,
    }, { fetch: 5_000 }, 10);
    let child: childProcess.ChildProcess | undefined;
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      child = spawn.mock.results[0]?.value as childProcess.ChildProcess | undefined;
      expect(child?.pid).toBeDefined();
      // Let the OS finish the child while JS cannot dispatch its exit event.
      const pause = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 5_000;
      while (pid.isAlive(child!.pid!) && performance.now() < deadline) Atomics.wait(pause, 0, 0, 5);
      expect(pid.isAlive(child!.pid!)).toBe(false);
      expect(child!.exitCode).toBeNull();
      for (let poll = 0; poll < 4; poll += 1) {
        jest.advanceTimersByTime(10);
        await flushPromises();
      }
      expect(runner.state.steps[0]?.state).toBe("running");
      // Cross the deadline and a polling interval before dispatching queued I/O.
      jest.advanceTimersByTime(5_000);
      await flushPromises();
      await run;
      expect(runner.state.steps[0]).toMatchObject({
        state: code === 0 ? "done" : "failed", exitCode: code,
        failure: code === 0 ? null : { kind: "exit", code }, tail: ["final output"],
      });
    } finally {
      jest.useRealTimers();
      // The only process this test may clean up is the child it just spawned.
      if (child?.pid && pid.isAlive(child.pid)) child.kill("SIGKILL");
      await new Promise<void>((resolve) => setImmediate(resolve));
      spawn.mockRestore();
    }
  });

  test.each([0, 23, null])("exit %p queued behind the deadline decides the step", async (code) => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough(),
    });
    let alive = true;
    let aborts = 0;
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
    const sameProcess = spyOn(pid, "sameProcess").mockImplementation(() => alive);
    const identity = spyOn(pid, "readStartIdentity").mockReturnValue("fixture-start");
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (command, options) => command.includes("fetch")
        ? real.run(["fixture"], { ...options, cwd: logDir, env: { TMPDIR: logDir } })
        : Promise.resolve(0),
      childAlive: real.childAlive,
      abort: () => { aborts += 1; },
    }, { fetch: 100 }, 10);
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      alive = false;
      jest.advanceTimersByTime(100);
      await flushPromises();
      expect(runner.state.steps[0]?.state).toBe("running");
      expect(aborts).toBe(0);
      child.emit("exit", code, code === null ? "SIGTERM" : null);
      child.stdout.end("final output\n"); child.stderr.end();
      child.emit("close", code, code === null ? "SIGTERM" : null);
      await run;
      expect(runner.state.steps[0]).toMatchObject({
        state: code === 0 ? "done" : "failed", exitCode: code,
        failure: code === null ? { kind: "interrupted" } : code === 0 ? null : { kind: "exit", code },
        tail: ["final output"],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(100);
      await flushPromises();
      expect(runner.state.state).toBe(code === 0 ? "done" : "failed");
      expect(aborts).toBe(0);
    } finally {
      child.stdout.end(); child.stderr.end(); child.emit("close", code, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      jest.useRealTimers(); spawn.mockRestore(); sameProcess.mockRestore(); identity.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("a real child killed by a signal is interrupted", async () => {
    const real = realPorts(() => {});
    const { runner, logDir } = harness({}, {
      run: (_command, options) => real.run([process.execPath, "-e", 'process.kill(process.pid, "SIGTERM");'], { ...options, cwd: logDir, env: { TMPDIR: logDir } }),
      childAlive: real.childAlive,
    }, { fetch: 5_000 }, 1);
    await runner.start(TARGET);
    expect(runner.state.steps[0]).toMatchObject({ state: "failed", exitCode: null, failure: { kind: "interrupted" } });
  });

  test("late output from an interrupted run preserves the retry's completion record", async () => {
    const child = () => Object.assign(new EventEmitter(), { pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough() });
    const old = child(); const retry = child();
    const children = [old, retry];
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => children.shift()!) as unknown as typeof childProcess.spawn);
    const real = realPorts(() => {});
    const logDir = mkdtempSync(join(tmpdir(), "llv-self-update-retry-")); roots.push(logDir);
    const options = { cwd: logDir, env: { TMPDIR: logDir }, onLine: () => {} };
    const abandoned = real.run(["fixture"], options).catch((error: unknown) => error);
    old.emit("exit", null, "SIGTERM");
    const retried = real.run(["fixture"], options).catch((error: unknown) => error);
    try {
      expect(real.childAlive!()).toBe(true);
      old.stdout.end(); old.stderr.end(); old.emit("close", null, "SIGTERM");
      await abandoned;
      retry.emit("exit", null, "SIGTERM");
      expect(real.childAlive!()).toBe(false);
    } finally {
      old.stdout.end(); old.stderr.end(); old.emit("close", null, "SIGTERM");
      retry.stdout.end(); retry.stderr.end(); retry.emit("close", null, "SIGTERM");
      await Promise.all([abandoned, retried]);
      spawn.mockRestore();
    }
  });

  test("a retry waiting for CPU admission ignores the interrupted child's status", async () => {
    const child = () => Object.assign(new EventEmitter(), { pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough() });
    const old = child(); const retry = child();
    const children = [old, retry];
    const spawn = spyOn(childProcess, "spawn").mockImplementation((() => children.shift()!) as unknown as typeof childProcess.spawn);
    const previous = process.env.LLV_AGENT_CPU;
    process.env.LLV_AGENT_CPU = "off";
    let held = true;
    const gate = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => held ? 90 : null, now: () => 0 });
    const real = realPorts(() => {}, { pressure: () => gate, pollMs: 5 });
    const logDir = mkdtempSync(join(tmpdir(), "llv-self-update-retry-")); roots.push(logDir);
    const options = { cwd: logDir, env: { TMPDIR: logDir }, onLine: () => {} };
    const abandoned = real.run(["fixture"], options).catch((error: unknown) => error);
    old.emit("exit", null, "SIGTERM");
    jest.useFakeTimers();
    const retried = real.run(["fixture"], { ...options, work: "update-package" });
    try {
      await flushPromises();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(real.childAlive!()).toBe(true);
      held = false;
      jest.advanceTimersByTime(5);
      await flushPromises();
      expect(spawn).toHaveBeenCalledTimes(2);
      old.stdout.end(); old.stderr.end(); old.emit("close", null, "SIGTERM");
      await abandoned;
      retry.emit("exit", 0, null);
      expect(real.childAlive!()).toBe(true);
      retry.stdout.end(); retry.stderr.end(); retry.emit("close", 0, null);
      expect(await retried).toBe(0);
    } finally {
      held = false; jest.advanceTimersByTime(5); await flushPromises();
      old.stdout.end(); old.stderr.end(); old.emit("close", null, "SIGTERM");
      retry.stdout.end(); retry.stderr.end(); retry.emit("close", 0, null);
      await Promise.all([abandoned, retried]);
      jest.useRealTimers(); spawn.mockRestore();
      if (previous === undefined) delete process.env.LLV_AGENT_CPU; else process.env.LLV_AGENT_CPU = previous;
    }
  });
});

describe("UpdateRunner", () => {
  test("runs the five steps in order and records durations", async () => {
    const { runner, calls, cwds } = harness({});
    await runner.start(TARGET);
    expect(runner.state.state).toBe("done");
    expect(runner.state.steps.map((step) => [step.name, step.state])).toEqual(STEP_NAMES.map((name) => [name, "done"]));
    expect(calls).toEqual([
      ["git", "fetch", "--no-tags", "/var/tmp/remote.git", "+refs/heads/main:refs/self-update/tip"],
      ["git", "worktree", "add", "--detach", RELEASE, TARGET],
      ["/opt/bun", "install", "--frozen-lockfile"],
      ["/opt/bun", "run", "build"],
    ]);
    expect(cwds).toEqual([CHECKOUT, CHECKOUT, RELEASE, RELEASE]);
    for (const step of runner.state.steps.slice(0, 4)) expect(step.durationMs).toBe(250);
    expect(runner.state.target).toBe(TARGET);
    expect(runner.state.finishedAt).not.toBeNull();
  });

  test("the running checkout is never installed into or built in; ready publishes the release", async () => {
    const { runner, published, cwds } = harness({});
    await runner.start(TARGET);
    expect(cwds.slice(2)).not.toContain(CHECKOUT);
    expect(runner.state.releaseDir).toBe(RELEASE);
    expect(published).toEqual([{ sha: TARGET, dir: RELEASE }]);
  });

  test("a release directory left by an earlier attempt is checked out in place", async () => {
    const { runner, calls, cwds } = harness({}, { exists: (path) => path === RELEASE });
    await runner.start(TARGET);
    expect(calls[1]).toEqual(["git", "checkout", "--detach", TARGET]);
    expect(cwds[1]).toBe(RELEASE);
  });

  test("a failed build publishes nothing", async () => {
    const { runner, published } = harness({ build: { exit: 1 } });
    await runner.start(TARGET);
    expect(published).toEqual([]);
  });

  test("stops at the first non-zero exit and leaves later steps pending", async () => {
    const { runner, calls } = harness({ build: { lines: ["Type error: nope"], exit: 1 } });
    await runner.start(TARGET);
    expect(runner.state.state).toBe("failed");
    const states = Object.fromEntries(runner.state.steps.map((step) => [step.name, step.state]));
    expect(states).toEqual({ fetch: "done", checkout: "done", install: "done", build: "failed", ready: "pending" });
    const build = runner.state.steps.find((step) => step.name === "build")!;
    expect(build.exitCode).toBe(1);
    expect(build.failure).toEqual({ kind: "exit", code: 1 });
    expect(build.tail).toEqual(["Type error: nope"]);
    expect(calls).toHaveLength(4);
  });

  test("keeps the last 40 lines in the tail and every line in the log file", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`);
    const { runner, logDir } = harness({ install: { lines } });
    await runner.start(TARGET);
    const install = runner.state.steps.find((step) => step.name === "install")!;
    expect(install.tail).toHaveLength(40);
    expect(install.tail[0]).toBe("line 81");
    expect(install.tail[39]).toBe("line 120");
    const file = readFileSync(join(logDir, "install.log"), "utf8").trimEnd().split("\n");
    expect(file.filter((line) => line.startsWith("line "))).toHaveLength(120);
  });

  test("retry reruns from the failed step only", async () => {
    const scripts: Partial<Record<StepName, Script>> = { build: { exit: 1 } };
    const { runner, calls } = harness(scripts);
    await runner.start(TARGET);
    calls.length = 0;
    scripts.build = { exit: 0 };
    await runner.retry();
    expect(calls).toEqual([["/opt/bun", "run", "build"]]);
    expect(runner.state.state).toBe("done");
    expect(runner.state.target).toBe(TARGET);
  });

  test("retry is refused unless the update failed", async () => {
    const { runner } = harness({});
    await expect(runner.retry()).rejects.toThrow("not failed");
  });

  test("the memory guard fails install without spawning it", async () => {
    const { runner, calls, logDir } = harness({}, { memAvailableMb: () => 2_048 });
    await runner.start(TARGET);
    const install = runner.state.steps.find((step) => step.name === "install")!;
    expect(install.state).toBe("failed");
    expect(install.failure).toEqual({ kind: "memory", availableMb: 2048, neededMb: 4096 });
    expect(updateFailureDetail(runner.state)).toBe("Release install failed: only 2048 MB available; 4096 MB required");
    /* The sentence is for the log file; the surface words the fact. */
    expect(install.tail).toEqual([]);
    expect(readFileSync(join(logDir, "install.log"), "utf8")).toContain("Not enough free memory (2048 MB available, 4096 needed)");
    expect(calls.map(stepOf)).toEqual(["fetch", "checkout"]);
  });

  test("install and build carry release labels; git steps stay in the service", async () => {
    const work: (string | undefined)[][] = [];
    const { runner } = harness({}, { run: async (command, options) => { work.push([command[1], options.work]); return 0; } });
    await runner.start(TARGET);
    expect(work).toEqual(expect.arrayContaining([["install", "update-install"], ["run", "update-build"]]));
    expect(work.filter(([, label]) => label)).toHaveLength(2);
  });

  test("fetch fails when the fetched tip no longer contains the target the check saw", async () => {
    const { runner, published } = harness({}, { revParse: async () => "f".repeat(40),
      run: async (command) => command.includes("merge-base") ? 1 : 0 });
    await runner.start(TARGET);
    const fetch = runner.state.steps.find((step) => step.name === "fetch")!;
    expect(fetch.state).toBe("failed");
    expect(fetch.failure).toEqual({ kind: "remote-moved", expected: TARGET.slice(0, 7), fetched: "fffffff" });
    expect(runner.state.steps.find((step) => step.name === "checkout")?.state).toBe("pending");
    expect(published).toEqual([]);
  });

  // A manual Update installs the newest green revision, which a red or
  // unfinished tip can follow, so every trigger builds a checked ancestor.
  test.each(["operator", "auto", "seat"] as const)("a %s update builds a green ancestor of the fetched tip", async (trigger) => {
    const fetched = "f".repeat(40);
    const ancestry: string[][] = [];
    const { runner, published } = harness({}, {
      revParse: async (ref) => ref === "HEAD" ? TARGET : fetched,
      run: async (command) => { if (command.includes("merge-base")) ancestry.push(command); return 0; },
    });
    await runner.start(TARGET, { trigger });
    expect(ancestry).toEqual([["git", "merge-base", "--is-ancestor", TARGET, fetched]]);
    expect(runner.state.state).toBe("done");
    expect(published).toEqual([{ sha: TARGET, dir: RELEASE }]);
  });

  test.each([0, 1, 128])("an automatic frozen target requires a successful ancestry check (exit %s)", async (ancestryExit) => {
    const fetched = "f".repeat(40);
    const ancestry: string[][] = [];
    const { runner, published } = harness({}, {
      revParse: async (ref) => ref === "HEAD" ? TARGET : fetched,
      run: async (command, options) => {
        if (command.includes("merge-base")) {
          ancestry.push(command);
          expect(options.cwd).toBe(CHECKOUT);
          expect(options.lowPriority).toBe(true);
          return ancestryExit;
        }
        return 0;
      },
    });
    await runner.start(TARGET, { trigger: "auto" });
    expect(ancestry).toEqual([["git", "merge-base", "--is-ancestor", TARGET, fetched]]);
    expect(runner.state.state).toBe(ancestryExit === 0 ? "done" : "failed");
    if (ancestryExit === 0) expect(published).toEqual([{ sha: TARGET, dir: RELEASE }]);
    else {
      expect(published).toEqual([]);
      expect(runner.state.steps[0]?.failure).toEqual({ kind: "remote-moved", expected: TARGET.slice(0, 7), fetched: "fffffff" });
      expect(runner.state.steps[1]?.state).toBe("pending");
    }
  });

  test("ready fails when the build left no BUILD_ID, and publishes nothing", async () => {
    const { runner, published } = harness({}, { buildIdReadable: (dir) => dir !== RELEASE });
    await runner.start(TARGET);
    const ready = runner.state.steps.find((step) => step.name === "ready")!;
    expect(ready.state).toBe("failed");
    expect(ready.failure).toEqual({ kind: "build-id-missing" });
    expect(published).toEqual([]);
  });

  test("a run the web restart cut short reads back as failed at the step it was in", () => {
    const { runner } = harness({});
    const steps = runner.state.steps.map((step, index) => ({ ...step, state: index < 3 ? "done" as const : index === 3 ? "running" as const : "pending" as const }));
    runner.restore({ ...runner.state, state: "running", target: TARGET, steps });
    expect(runner.state.state).toBe("failed");
    expect(runner.state.steps.slice(0, 3).map((step) => [step.state, step.failure])).toEqual([["done", null], ["done", null], ["done", null]]);
    expect(runner.state.steps[4]?.state).toBe("pending");
    expect(runner.state.finishedAt).not.toBeNull();
    const build = runner.state.steps.find((step) => step.name === "build")!;
    expect(build.state).toBe("failed");
    expect(build.failure).toEqual({ kind: "interrupted" });
  });

  test("marks the running step while its command runs", async () => {
    let release: (code: number) => void = () => {};
    const seen: string[] = [];
    const { runner } = harness({}, {
      run: (command) => {
        if (!command.includes("fetch")) return Promise.resolve(0);
        return new Promise<number>((resolve) => { release = resolve; });
      },
    });
    const run = runner.start(TARGET);
    await Bun.sleep(5);
    seen.push(runner.state.state, runner.state.steps[0]!.state);
    release(0);
    await run;
    expect(seen).toEqual(["running", "running"]);
  });

  test("a stuck command settles in place at its deadline and can be retried", async () => {
    let release: (code: number) => void = () => {};
    let aborts = 0;
    let stuck = true;
    const { runner } = harness({}, {
      run: (command) => command.includes("fetch") && stuck
        ? new Promise<number>((resolve) => { release = resolve; })
        : Promise.resolve(0),
      abort: () => { aborts += 1; },
    }, { fetch: 10 });
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      jest.advanceTimersByTime(9);
      await flushPromises();
      expect(runner.state.state).toBe("running");
      expect(aborts).toBe(0);
      jest.advanceTimersByTime(1);
      await run;
      expect(aborts).toBe(1);
      expect(runner.state.state).toBe("failed");
      expect(runner.state.steps[0]?.failure).toEqual({ kind: "timeout", minutes: 10 / 60_000 });
      release(0);
      await flushPromises();
      expect(runner.state.state).toBe("failed");
      stuck = false;
      await runner.retry();
      expect(runner.state.state).toBe("done");
    } finally { release(0); jest.useRealTimers(); }
  });

  test("a vanished child interrupts the in-memory step without a web restart", async () => {
    let alive = true;
    let stuck = true;
    let release: (code: number) => void = () => {};
    const { runner } = harness({}, {
      run: (command) => command.includes("fetch") && stuck ? new Promise<number>((resolve) => { release = resolve; }) : Promise.resolve(0),
      childAlive: () => alive,
    }, { fetch: 10_000 }, 10);
    jest.useFakeTimers();
    try {
      const run = runner.start(TARGET);
      await flushPromises();
      jest.advanceTimersByTime(10);
      await flushPromises();
      expect(runner.state.state).toBe("running");
      jest.advanceTimersByTime(5);
      alive = false;
      jest.advanceTimersByTime(5);
      await run;
      expect(runner.state.state).toBe("failed");
      expect(runner.state.steps[0]).toMatchObject({ exitCode: null, failure: { kind: "interrupted" } });
      release(0);
      await flushPromises();
      expect(runner.state.state).toBe("failed");
      alive = true;
      stuck = false;
      await runner.retry();
      expect(runner.state.state).toBe("done");
    } finally { release(0); jest.useRealTimers(); }
  });

  test("automatic maintenance lowers priority while release preparation keeps priority", async () => {
    const priorities: Array<boolean | undefined> = [];
    const port = { run: async (_command: string[], options: { lowPriority?: boolean }) => { priorities.push(options.lowPriority); return 0; } } as Partial<StepPorts>;
    await harness({}, port).runner.start(TARGET);
    expect(priorities).toEqual([false, false, false, false]);
    priorities.length = 0;
    await harness({}, port).runner.start(TARGET, { trigger: "auto" });
    expect(priorities).toEqual([true, true, false, false]);
  });
});


/* A refused admission puts the previous pointer back and leaves the built
   directory. The same target then costs a pointer, never another build. */
describe("a release directory that already passed its ready check", () => {
  function built(overrides: Partial<StepPorts> = {}) {
    const base = mkdtempSync(join(tmpdir(), "llv-self-update-built-")); roots.push(base);
    const releasesDir = join(base, "releases"); const dir = releaseDirFor(releasesDir, TARGET);
    const calls: string[][] = []; const published: { sha: string; dir: string }[] = [];
    const real = realPorts(() => {});
    let head = TARGET; let memory = 8_192;
    const ports: StepPorts = {
      async run(command) {
        calls.push(command);
        // The build writes what the ready step reads.
        if (command.includes("worktree")) mkdirSync(dir, { recursive: true });
        if (command.includes("build")) { mkdirSync(join(dir, ".next"), { recursive: true }); writeFileSync(join(dir, ".next", "BUILD_ID"), "fixture"); }
        return 0;
      },
      memAvailableMb: () => memory, revParse: async (ref) => ref === "HEAD" ? head : TARGET,
      exists: existsSync, buildIdReadable: real.buildIdReadable, builtRevision: real.builtRevision, markBuilt: real.markBuilt,
      prepareExistingRelease: async () => null,
      publish: (release) => { published.push(release); }, now: () => 1_000, ...overrides,
    };
    const runner = (portOverrides: Partial<StepPorts> = {}, configOverrides: Partial<ConstructorParameters<typeof UpdateRunner>[0]> = {}) => new UpdateRunner({ checkout: CHECKOUT, remote: "/var/tmp/remote.git", branch: "main", bun: "/opt/bun", logDir: join(base, "logs"), releasesDir, env: { PATH: "/usr/bin" }, ...configOverrides }, { ...ports, ...portOverrides }, () => {});
    return { dir, calls, published, runner, setHead: (sha: string) => { head = sha; }, setMemory: (mb: number) => { memory = mb; } };
  }
  const commands = (calls: string[][]) => calls.map(stepOf);

  test("a fresh runner reuses a verified release found on disk without prior runner state", async () => {
    const h = built();
    mkdirSync(join(h.dir, ".next"), { recursive: true });
    writeFileSync(join(h.dir, ".next", "BUILD_ID"), "previous-build");
    writeFileSync(join(h.dir, ".next", "DELEGATUS_RELEASE_READY"), `${TARGET}\n`);
    h.setMemory(0);

    const runner = h.runner();
    expect(runner.state.state).toBe("idle");
    await runner.start(TARGET);

    expect(runner.state.state).toBe("done");
    expect(commands(h.calls)).toEqual(["fetch", "checkout"]);
    expect(h.published).toEqual([{ sha: TARGET, dir: h.dir }]);
    expect(readFileSync(join(h.dir, ".next", "BUILD_ID"), "utf8")).toBe("previous-build");
    expect(runner.state.steps.map(step => [step.name, step.state, step.exitCode]))
      .toEqual(STEP_NAMES.map(name => [name, "done", name === "fetch" || name === "checkout" ? 0 : null]));
    expect(readFileSync(runner.logPath("install"), "utf8")).toContain("its dependencies are kept");
    expect(readFileSync(runner.logPath("build"), "utf8")).toContain("the build is reused");
  });

  test("ready inventories a 40,727-entry output around markBuilt in worker processes", async () => {
    const h = built();
    mkdirSync(join(h.dir, "node_modules"), { recursive: true });
    for (let index = 0; index < 40_726; index++) writeFileSync(join(h.dir, "node_modules", `entry-${index}`), "x");
    mkdirSync(join(h.dir, ".next"), { recursive: true });
    writeFileSync(join(h.dir, ".next", "BUILD_ID"), "fixture");
    writeFileSync(join(h.dir, ".next", "DELEGATUS_RELEASE_READY"), `${TARGET}\n`);
    let inventories = 0;
    const real = realPorts(() => {});
    const runner = h.runner({
      async withGeneratedOutputs(dir, _sha, work, _checkout, afterRecord) {
        await outputFingerprint(dir, "node_modules/"); inventories++;
        const result = await work();
        await outputFingerprint(dir, "node_modules/"); inventories++;
        await afterRecord?.(async () => {});
        return result;
      },
      throwIfAborted: real.throwIfAborted,
    });
    await runner.start(TARGET);
    expect(runner.state.state).toBe("done");
    expect(runner.state.steps.find(step => step.name === "ready")?.state).toBe("done");
    expect(inventories).toBe(2);
    expect(h.published).toEqual([{ sha: TARGET, dir: h.dir }]);
  }, 300_000);

  test("an abort after ready output validation prevents publication", async () => {
    const h = built(), real = realPorts(() => {});
    const runner = h.runner({
      async withGeneratedOutputs(_dir, _sha, work) { const result = await work(); await real.abort(); return result; },
      throwIfAborted: real.throwIfAborted,
    });
    await runner.start(TARGET);
    expect(runner.state.state).toBe("failed");
    expect(h.published).toEqual([]);
  });

  test("a delayed pointer HEAD read cannot publish after the ready deadline", async () => {
    const h = built();
    const pointerFile = join(h.dir, "..", "..", "release-pointer.json");
    writeFileSync(pointerFile, "previous pointer\n");
    let finishHead!: (value: string) => void;
    let began!: () => void;
    const entered = new Promise<void>(resolve => { began = resolve; });
    const delayedPointer = new ReleasePointer(pointerFile, CHECKOUT, async () => {
      began(); return await new Promise<string>(resolve => { finishHead = resolve; });
    });
    let cancelled = false;
    const publishing = delayedPointer.publish({ sha: TARGET, dir: h.dir }, () => { if (cancelled) throw new Error("Self-update was cancelled"); });
    await entered;
    cancelled = true;
    finishHead("checkout-head");
    await expect(publishing).rejects.toThrow("cancelled");
    expect(readFileSync(pointerFile, "utf8")).toBe("previous pointer\n");
    expect(existsSync(`${pointerFile}.${process.pid}.tmp`)).toBe(false);
  });

  test("real ready timeout prevents a delayed ReleasePointer HEAD read from committing", async () => {
    const h = built(), real = realPorts(() => {});
    const pointerFile = join(h.dir, "..", "..", "release-pointer.json");
    writeFileSync(pointerFile, "previous pointer\n");
    let finishHead!: (value: string) => void;
    let began!: () => void;
    let settled!: () => void;
    const entered = new Promise<void>(resolve => { began = resolve; });
    const completed = new Promise<void>(resolve => { settled = resolve; });
    const pointer = new ReleasePointer(pointerFile, CHECKOUT, async () => {
      began(); return await new Promise<string>(resolve => { finishHead = resolve; });
    });
    const runner = h.runner({
      withGeneratedOutputs: async (_dir, _sha, work, _checkout, afterRecord) => {
        const result = await work();
        await afterRecord?.(async () => {});
        return result;
      },
      markBuilt: real.markBuilt,
      publish: async (release, guard) => { try { await pointer.publish(release, guard); } finally { settled(); } },
      abort: real.abort,
      throwIfAborted: real.throwIfAborted,
    }, { stepTimeoutMs: { ready: 20 } });
    await runner.start(TARGET);
    await entered;
    expect(runner.state.state).toBe("failed");
    expect(runner.state.steps.find(step => step.name === "ready")?.failure?.kind).toBe("timeout");
    expect(readFileSync(pointerFile, "utf8")).toBe("previous pointer\n");
    finishHead("checkout-head");
    await completed;
    expect(readFileSync(pointerFile, "utf8")).toBe("previous pointer\n");
  });

  test("is published again without an install or a build, and without waiting for build memory", async () => {
    const h = built();
    await h.runner().start(TARGET);
    expect(commands(h.calls)).toEqual(["fetch", "checkout", "install", "build"]);
    expect(builtRevision(h.dir)).toBe(TARGET); expect(releaseBuilt(h.dir, TARGET)).toBe(true);
    h.calls.length = 0; h.setMemory(64);
    const again = h.runner(); await again.start(TARGET, { trigger: "auto" });
    expect(again.state.state).toBe("done");
    expect(commands(h.calls)).toEqual(["fetch", "checkout"]);
    expect(h.calls[1]).toEqual(["git", "checkout", "--detach", TARGET]);
    expect(again.state.steps.map((step) => [step.name, step.state])).toEqual(STEP_NAMES.map((name) => [name, "done"]));
    expect(h.published).toEqual([{ sha: TARGET, dir: h.dir }, { sha: TARGET, dir: h.dir }]);
    expect(readFileSync(again.logPath("build"), "utf8")).toContain("the build is reused");
  });

  test("is built again when its record names another commit, its HEAD moved or its build is gone", async () => {
    for (const change of ["other-commit", "head-moved", "build-gone"] as const) {
      const h = built();
      await h.runner().start(TARGET);
      h.calls.length = 0;
      if (change === "other-commit") writeFileSync(join(h.dir, ".next", "DELEGATUS_RELEASE_READY"), `${"b".repeat(40)}\n`);
      if (change === "build-gone") rmSync(join(h.dir, ".next", "BUILD_ID"));
      if (change === "head-moved") h.setHead("b".repeat(40));
      expect(releaseBuilt(h.dir, TARGET)).toBe(change === "head-moved");
      const again = h.runner(); await again.start(TARGET);
      expect(commands(h.calls)).toEqual(["fetch", "checkout", "install", "build"]);
      // The ready check still decides: a moved HEAD is refused after the build.
      expect(again.state.state).toBe(change === "head-moved" ? "failed" : "done");
    }
  });

  test("a build that starts withdraws the record of the earlier one", async () => {
    const h = built();
    await h.runner().start(TARGET);
    // The directory is no longer the build its record names, so it is built
    // again; that build fails and must leave no record behind.
    h.setHead("b".repeat(40));
    let failBuild = true;
    const failing = built({ run: async (command) => (command.includes("build") && failBuild ? 1 : 0), revParse: async () => TARGET });
    mkdirSync(join(failing.dir, ".next"), { recursive: true }); writeFileSync(join(failing.dir, ".next", "BUILD_ID"), "fixture");
    writeFileSync(join(failing.dir, ".next", "DELEGATUS_RELEASE_READY"), `${"b".repeat(40)}\n`);
    const runner = failing.runner(); await runner.start(TARGET);
    expect(runner.state.state).toBe("failed");
    expect(builtRevision(failing.dir)).toBeNull(); expect(releaseBuilt(failing.dir, TARGET)).toBe(false);
    failBuild = false; await runner.retry();
    expect(runner.state.state).toBe("done"); expect(builtRevision(failing.dir)).toBe(TARGET);
  });
});

/* The real runner behind install and build: heavy work is refused without CPU
   containment and waits for CPU pressure; git steps ask for neither. */
describe("release install and build admission", () => {
  const dir = () => { const base = mkdtempSync(join(tmpdir(), "llv-self-update-admission-")); roots.push(base); return base; };
  const available = { probe: () => ({ kind: "available" as const, systemdVersion: 255 }), runner: () => "" };
  async function withCpu<T>(ports: Parameters<typeof setCpuPortsForTests>[0], body: () => Promise<T>): Promise<T> {
    const previous = process.env.LLV_AGENT_CPU;
    process.env.LLV_AGENT_CPU = "auto";
    setCpuPortsForTests(ports);
    try { return await body(); }
    finally { setCpuPortsForTests(null); if (previous === undefined) delete process.env.LLV_AGENT_CPU; else process.env.LLV_AGENT_CPU = previous; }
  }
  /** A fake systemd-run on PATH that runs the command after `--`, so the wrapped launch needs no user manager. */
  function launch(base: string) {
    const bin = join(base, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "systemd-run"), '#!/bin/bash\nprintf "%s\\n" "$@" > "$(dirname "$0")/args"\nwhile [[ "$1" != -- ]]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
    const marker = join(base, "ran");
    return { marker, argv: ["/bin/sh", "-c", `echo run >> "${marker}"`], env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: base } };
  }

  test("a missing CPU mechanism fails the step with its reason and starts no child; off opts out", async () => {
    const base = dir(); const { marker, argv, env } = launch(base);
    let probes = 0;
    const missing = { probe: () => { probes += 1; return { kind: "missing" as const, reason: "the systemd user manager is not running for this user" }; } };
    await withCpu(missing, async () => {
      const lines: string[] = [];
      await expect(realPorts(() => {}).run(argv, { cwd: base, env, onLine: (line) => lines.push(line), work: "update-build" }))
        .rejects.toThrow("CPU containment for agent work is unavailable: the systemd user manager is not running for this user. Set DELEGATUS_AGENT_CPU=off");
      expect(probes).toBe(1);
      expect(existsSync(marker)).toBe(false);
      // A step that is not heavy work (fetch, checkout) never asks.
      expect(await realPorts(() => {}).run(["/bin/true"], { cwd: base, env, onLine: () => {} })).toBe(0);
      expect(probes).toBe(1);
      process.env.LLV_AGENT_CPU = "off";
      expect(await realPorts(() => {}).run(argv, { cwd: base, env, onLine: () => {}, work: "update-build" })).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("run\n");
    });
  });

  test("the update records the refusal as the failed step's cause", async () => {
    const base = dir(); const { marker, argv, env } = launch(base);
    await withCpu({ probe: () => ({ kind: "missing", reason: "the systemd user manager does not delegate the cpu controller" }) }, async () => {
      const real = realPorts(() => {});
      const { runner } = harness({}, { run: (command, options) => options.work ? real.run(argv, { ...options, cwd: base, env }) : Promise.resolve(0) });
      await runner.start(TARGET);
      const install = runner.state.steps.find((step) => step.name === "install")!;
      expect(install.state).toBe("failed");
      expect(install.failure).toMatchObject({ kind: "error" });
      expect(install.tail.join("\n")).toContain("CPU containment for agent work is unavailable: the systemd user manager does not delegate the cpu controller");
      expect(runner.state.state).toBe("failed");
      expect(existsSync(marker)).toBe(false);
    });
  });

  test.each(["update-install", "update-build"])("%s starts ahead of pressure-held tests in a high-weight scope", async work => {
    const base = dir(); const { marker, argv, env } = launch(base);
    const held = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => 90, now: () => 0 });
    await withCpu(available, async () => {
      let reads = 0;
      const ports = realPorts(() => {}, { pressure: () => { reads++; return held; } });
      const done = ports.run(argv, { cwd: base, env, onLine: () => {}, work });
      try {
        expect(reads).toBe(0);
        expect(await done).toBe(0);
        expect(readFileSync(marker, "utf8")).toBe("run\n");
        const args = readFileSync(join(base, "bin", "args"), "utf8").split("\n");
        expect(args).toContain("--slice=delegatus-agents.slice");
        expect(args).toContain("CPUWeight=1000");
        expect(args.some(arg => arg.startsWith("CPUQuota="))).toBe(false);
      } finally { ports.abort(); await done; }
    });
  });

  test("package pressure admission starts no child; a recovered window starts the step once", async () => {
    const base = dir(); const { marker, argv, env } = launch(base);
    let pressure = 80; let clock = 0; let samples = 0;
    const gate = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => { samples += 1; return pressure; }, now: () => clock });
    await withCpu(available, async () => {
      const lines: string[] = [];
      const done = realPorts(() => {}, { pressure: () => gate, pollMs: 5 }).run(argv, { cwd: base, env, onLine: (line) => lines.push(line), work: "update-package" });
      await Bun.sleep(60);
      expect(existsSync(marker)).toBe(false);
      expect(lines).toEqual(["update-package held for CPU pressure since 1970-01-01T00:00:00.000Z (avg10 80% ≥ 30%)"]);
      clock = 120_000;
      await Bun.sleep(60);
      expect(existsSync(marker)).toBe(false);
      expect(lines[1]).toStartWith("update-package deferred by CPU pressure: held since 1970-01-01T00:00:00.000Z");
      pressure = 25; clock = 200_000; // between the thresholds the hold stays
      await Bun.sleep(60);
      pressure = 5; clock = 201_000;
      await Bun.sleep(60);
      expect(existsSync(marker)).toBe(false); // below 20% for less than ten seconds
      clock = 212_000;
      expect(await done).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("run\n");
      expect(samples).toBeGreaterThan(3);
    });
  });

  test("abort ends a held start without a child; a failed sample starts it at once", async () => {
    const base = dir(); const { marker, argv, env } = launch(base);
    await withCpu(available, async () => {
      const held = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => 90, now: Date.now });
      const ports = realPorts(() => {}, { pressure: () => held, pollMs: 60_000 });
      const waiting = ports.run(argv, { cwd: base, env, onLine: () => {}, work: "update-package" });
      await Bun.sleep(20);
      expect(ports.childAlive!()).toBe(true);
      ports.abort();
      expect(await waiting).toBe(143);
      expect(existsSync(marker)).toBe(false);
      const blind = new CpuPressureGate(DEFAULT_CPU_PRESSURE_POLICY, { sample: () => { throw new Error("EACCES"); }, now: Date.now });
      const lines: string[] = [];
      expect(await realPorts(() => {}, { pressure: () => blind }).run(argv, { cwd: base, env, onLine: (line) => lines.push(line), work: "update-package" })).toBe(0);
      expect(lines).toEqual([]);
      expect(readFileSync(marker, "utf8")).toBe("run\n");
      const args = readFileSync(join(base, "bin", "args"), "utf8").split("\n");
      for (const expected of ["--slice=delegatus-agents-work.slice", "CPUWeight=100", "CPUQuota=300%", "CPUQuotaPeriodSec=20ms"]) expect(args).toContain(expected);
    });
  });
});


test("checkout of an existing release directory restores deleted tracked files", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR!, "llv-release-restore-")); roots.push(root);
  const git = (args: string[], cwd = root) => {
    const result = childProcess.spawnSync("git", args, { cwd, encoding: "utf8" }); expect(result.status).toBe(0); return result.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]); writeFileSync(join(root, "tracked.txt"), "recoverable"); git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-qm", "fixture"]);
  const target = git(["rev-parse", "HEAD"]); const releases = join(root, "releases"); const release = releaseDirFor(releases, target);
  git(["worktree", "add", "--detach", release]); rmSync(join(release, "tracked.txt"));
  const ports: StepPorts = {
    run: async (command, options) => {
      if (command[0] === "git" && command[1] === "checkout") git(command.slice(1), options.cwd);
      return 0;
    }, memAvailableMb: () => 8192, revParse: async () => target, exists: existsSync, buildIdReadable: () => true,
    now: Date.now, publish: () => {},
  };
  const runner = new UpdateRunner({ checkout: root, releasesDir: releases, remote: "fixture", branch: "main", bun: "bun", logDir: join(root, "logs"), env: {} }, ports, () => {});
  await runner.start(target);
  expect(runner.state.state).toBe("done"); expect(readFileSync(join(release, "tracked.txt"), "utf8")).toBe("recoverable");
});

test("retrying an existing release preserves tracked edits and untracked obstructions", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR!, "llv-release-preserve-")); roots.push(root);
  const git = (args: string[], cwd = root) => {
    const result = childProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "source.txt"), "committed source\n"); writeFileSync(join(root, ".gitignore"), "operator.local\n"); git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-qm", "fixture"]);
  const target = git(["rev-parse", "HEAD"]); const releases = join(root, "releases");
  const release = releaseDirFor(releases, target); git(["worktree", "add", "--detach", release]);
  writeFileSync(join(release, "source.txt"), "unique operator edit\n");
  writeFileSync(join(release, "obstructing.txt"), "keep this too\n");
  writeFileSync(join(release, "operator.local"), "ignored operator data\n");
  const ports: StepPorts = {
    run: async (command, options) => command.includes("checkout") ? (git(command.slice(1), options.cwd), 0) : 0,
    memAvailableMb: () => 8192, revParse: async () => target, exists: existsSync, buildIdReadable: () => true,
    now: Date.now, publish: () => {},
  };
  const runner = new UpdateRunner({ checkout: root, releasesDir: releases, remote: "fixture", branch: "main", bun: "bun", logDir: join(root, "logs"), env: {} }, ports, () => {});
  await runner.start(target);
  expect(runner.state.state).toBe("failed");
  expect(readFileSync(join(release, "source.txt"), "utf8")).toBe("unique operator edit\n");
  expect(readFileSync(join(release, "obstructing.txt"), "utf8")).toBe("keep this too\n");
  expect(readFileSync(join(release, "operator.local"), "utf8")).toBe("ignored operator data\n");
});
