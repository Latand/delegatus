import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { statePath } from "@/lib/configDir";
import { reportMediaRoot } from "@/lib/reportMedia/lookup";
import { execFile } from "node:child_process";
import { afterEach, expect, spyOn, test } from "bun:test";
import { attemptProcessScanComplete, attemptReferencesClear, containerMountHold, blockedSubtrees, measureAttemptAllocation, measureAttemptAllocations, inspectAttemptTree, attemptTempUtilityImage, removeAttemptTree, repositoryReferencesAttemptTemp, RepositoryLinkInventory,
  RETAINED_CHECKOUT_BYTES_LIMIT, RETAINED_CHECKOUT_READ_MAX_AGE_MS, type RetainedCheckoutReads } from "./attemptTempFilesystem";
import { sweepPressureCheckpoint } from "@/lib/pipelines/sweepWalkAdmission";
import { SWEEP_RECYCLE_RSS_BYTES, SWEEP_YIELD_RSS_BYTES } from "@/lib/maintenance/limits";
import { withAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { removeTreeWithinAttemptBudget } from "./attemptTempRemoval";
import { AttemptTempStore, sweepAttemptTemps } from "./attemptTempRetention";
import { KEEP_MARKER, plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";
import { nameInReport } from "./attemptTempRetention.testSupport";
import { scanProcesses, type ProcessScan } from "@/lib/tempSweep";
const exec = promisify(execFile);
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { removeKeepMarkers(); for (const cleanup of cleanups.splice(0)) await cleanup(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(reportMediaRoot(), { recursive: true, force: true }); });
const root = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-filesystem-")); roots.push(directory); return directory; };

test.skipIf(process.platform !== "linux")("only verified manager children in the expected service can be opaque", () => {
  const proc = root(), uid = process.getuid!();
  const service = "0::/user.slice/user-" + uid + ".slice/user@" + uid + ".service/";
  function observe(pid: number, name: string, parent: number, session: number, group: string, args: string) {
    const base = path.join(proc, String(pid));
    fs.mkdirSync(base, { recursive: true });
    const fields = ["S", parent, pid, session, ...Array(15).fill("0"), pid];
    fs.writeFileSync(path.join(base, "stat"), pid + " (" + name + ") " + fields.join(" "));
    fs.writeFileSync(path.join(base, "comm"), name);
    fs.writeFileSync(path.join(base, "cmdline"), args);
    fs.writeFileSync(path.join(base, "cgroup"), service + group);
    return { pid, namespace: null, paths: [], stamped: false, uninspectable: name };
  }
  const manager = observe(10, "systemd", 1, 10, "init.scope", "/usr/lib/systemd/systemd\0--user\0");
  const helper = observe(11, "(sd-pam)", 10, 10, "init.scope", "(sd-pam)\0");
  const unit = "app.slice/gpg-agent.service";
  const agent = observe(12, "gpg-agent", 10, 12, unit, "/usr/bin/gpg-agent\0--supervised\0");
  const card = observe(13, "scdaemon", 12, 12, unit, "scdaemon\0--multi-server\0");
  const sshUnit = "app.slice/gcr-ssh-agent.service";
  observe(14, "gcr-ssh-agent", 10, 14, sshUnit, "/usr/lib/gcr-ssh-agent\0");
  const ssh = observe(15, "ssh-agent", 14, 14, sshUnit, "/usr/bin/ssh-agent\0-D\0-a\0/run/user/" + uid + "/gcr/.ssh\0");
  const scan = { ownNamespace: "fixture", processes: [manager, helper, agent, card, ssh] };
  expect(attemptProcessScanComplete(scan, proc)).toBeTrue();
  expect(attemptProcessScanComplete({ ...scan, unverified: true }, proc)).toBeFalse();
  expect(attemptProcessScanComplete({ ...scan, processes: [{ ...ssh, stamped: true }] }, proc)).toBeFalse();
  observe(15, "ssh-agent", 14, 14, sshUnit, "/other/ssh-agent\0");
  expect(attemptProcessScanComplete(scan, proc)).toBeFalse();
  observe(12, "gpg-agent", 10, 12, "app.slice/another.service", "/usr/bin/gpg-agent\0--supervised\0");
  expect(attemptProcessScanComplete({ ...scan, processes: [card] }, proc)).toBeFalse();
  observe(10, "systemd", 2, 10, "init.scope", "/usr/lib/systemd/systemd\0--user\0");
  expect(attemptProcessScanComplete({ ...scan, processes: [helper] }, proc)).toBeFalse();
});

test.skipIf(process.platform === "win32")("a missing operand does not discard completed allocation measurements", async () => {
  const parent = root(), healthy = path.join(parent, "healthy"), missing = path.join(parent, "missing");
  fs.mkdirSync(healthy); fs.writeFileSync(path.join(healthy, "payload"), Buffer.alloc(1024 * 1024, 4));
  const measurements = await measureAttemptAllocations([healthy, missing], { budgetMs: 5000 });
  expect(measurements.get(healthy)?.bytes).toBeGreaterThanOrEqual(1024 * 1024);
  expect(measurements.get(missing)).toBeNull();
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable descendant invalidates only its own operand", async () => {
  const parent = root(), healthy = path.join(parent, "healthy"), broken = path.join(parent, "broken");
  const unreadable = path.join(broken, "unreadable");
  fs.mkdirSync(healthy); fs.mkdirSync(unreadable, { recursive: true });
  fs.writeFileSync(path.join(healthy, "payload"), Buffer.alloc(1024 * 1024, 4));
  fs.chmodSync(unreadable, 0);
  try {
    const measured = await measureAttemptAllocations([broken, healthy], { budgetMs: 5000 });
    expect(measured.get(broken)).toBeNull();
    expect(measured.get(healthy)?.bytes).toBeGreaterThanOrEqual(1024 * 1024);
  } finally { fs.chmodSync(unreadable, 0o700); }
});

test.skipIf(process.platform !== "linux")("a long process command line holds only the attempt it references", async () => {
  const parent = root(), proc = path.join(parent, "proc"), pid = path.join(proc, "41");
  const held = path.join(parent, "llv-stage-held"), ended = path.join(parent, "llv-stage-ended");
  fs.mkdirSync(path.join(pid, "ns"), { recursive: true });
  fs.symlinkSync("mnt:[41]", path.join(pid, "ns/mnt"));
  fs.symlinkSync(parent, path.join(pid, "cwd"));
  fs.mkdirSync(held); fs.mkdirSync(ended);
  const alias = path.join(parent, "profile alias");
  fs.symlinkSync(held, alias);
  const flags = Array.from({ length: 80 }, (_, index) => `--fixture-flag-${index}=off`).join(" ");
  fs.writeFileSync(path.join(pid, "cmdline"), `${path.join(parent, "chrome")} ${flags} --profile="${alias}"\0`);
  const scan = () => scanProcesses(proc);
  expect(await attemptReferencesClear(ended, ended, scan(), async () => true)).toBeTrue();
  expect(await attemptReferencesClear(held, held, scan(), async () => true)).toBeFalse();
  fs.writeFileSync(path.join(pid, "cmdline"), `/opt/chrome\0${alias}\0`);
  expect(await attemptReferencesClear(held, held, scan(), async () => true)).toBeFalse();
});

test("native recursive removal is awaited, killed at the shared cutoff, and reported as a deferral", async () => {
  const directory = root(); fs.writeFileSync(path.join(directory, "payload"), "owned");
  const stat = fs.lstatSync(directory);
  let now = 3000, started!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const clock = spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(now) * BigInt(1_000_000));
  let signaled = false, mutation = false;
  const runner = async (_command: string, _args: string[], options: { timeout?: number; killSignal?: NodeJS.Signals }) => {
    expect(options).toMatchObject({ timeout: 2000, killSignal: "SIGKILL" });
    started(); await barrier; signaled = true;
    throw Object.assign(new Error("owned removal child was killed"), { killed: true });
  };
  try {
    const removal = withAttemptTempDeadline(6000, () => removeTreeWithinAttemptBudget(directory, () => { mutation = true; }, runner as never,
      `${stat.dev}:${stat.ino}`));
    await running;
    expect(mutation).toBeTrue();
    now = 5000;
    release();
    await expect(removal).rejects.toBeInstanceOf(AttemptTempBudgetDeferred);
    expect(signaled).toBeTrue();
  } finally { clock.mockRestore(); }
});

test("native cleanup reports CPU measured by its owned subprocess", async () => {
  const directory = root();
  for (let index = 0; index < 512; index++) fs.writeFileSync(path.join(directory, `entry-${index}`), "payload");
  const stat = fs.lstatSync(directory); let childCpu = 0;
  await removeTreeWithinAttemptBudget(directory, () => {}, undefined, `${stat.dev}:${stat.ino}`, seconds => { childCpu += seconds; });
  expect(childCpu).toBeGreaterThan(0);
  expect(fs.existsSync(directory)).toBeFalse();
});

/** A directory left by a container that ran as another user: this user can
 * stat it and cannot list it. Mode 000 on our own directory models that. */
function foreignSubtree(directory: string) {
  const locked = path.join(directory, "tmp", "pgdata");
  fs.mkdirSync(locked, { recursive: true }); fs.writeFileSync(path.join(locked, "base"), "database files"); fs.chmodSync(locked, 0);
  cleanups.push(async () => { try { fs.chmodSync(locked, 0o700); } catch { /* Already removed. */ } });
  return locked;
}
const listsAsOwner = process.platform === "win32" || process.getuid?.() === 0;

test.skipIf(listsAsOwner)("a tree with a subtree this user cannot list is measured by what du could read and flagged", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-measured"), bin = path.join(parent, "bin");
  fs.mkdirSync(directory); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(directory, "payload"), Buffer.alloc(4 * 1024 ** 2, 1));
  const locked = foreignSubtree(directory);
  // The cleanup container is unavailable here; the readable total stands.
  const log = path.join(parent, "docker.log");
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + (previousPath ?? "");
  try {
    const measured = await measureAttemptAllocation(directory);
    expect(measured.unreadable).toBeTrue(); expect(measured.bytes).toBeGreaterThanOrEqual(4 * 1024 ** 2);
    expect(await blockedSubtrees(directory)).toMatchObject({ count: 1, entries: [{ path: locked, uid: process.getuid!(), unreadable: true }] });
    fs.chmodSync(locked, 0o700);
    expect(await measureAttemptAllocation(directory)).toMatchObject({ unreadable: false });
    expect(await blockedSubtrees(directory)).toEqual({ count: 0, entries: [] });
    // The namespace measurement was asked and could not run; nothing ran in it.
    expect((fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").split("\n").filter(line => line.startsWith("run"))).toEqual([]);
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; }
});

test.skipIf(process.platform !== "linux")("a consumer cwd that no longer exists names no checkout, whether its process lives or has exited", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-consumed"); fs.mkdirSync(directory);
  const exited = Bun.spawnSync(["true"]).pid;
  expect(fs.existsSync(`/proc/${exited}`)).toBeFalse();
  const consumer = (name: string) => {
    const cwd = path.join(parent, name, "repository", "work"); fs.mkdirSync(path.join(parent, name, "repository", ".git"), { recursive: true });
    fs.mkdirSync(cwd); return cwd;
  };
  const containers = async () => true;
  // A test run's cwd, already gone by the first discovery.
  const gone = consumer("gone"); fs.rmSync(path.join(parent, "gone"), { recursive: true });
  // Read from /proc: the namespace is what proves the process was there.
  const scan = (pid: number, cwd: string): ProcessScan => ({ ownNamespace: null, processes: [{ pid, namespace: "mnt:[fixture]", stamped: false, cwd, paths: [cwd] }] });
  expect(await attemptReferencesClear(directory, directory, scan(exited, gone), containers)).toBeTrue();
  expect(await attemptReferencesClear(directory, directory, scan(process.pid, gone), containers)).toBeTrue();
  // A cwd removed between the observation and the dispatch fence.
  for (const [pid, unchanged] of [[exited, true], [process.pid, false]] as const) {
    const later = consumer(`later-${pid}`), inventory = new RepositoryLinkInventory();
    expect(await attemptReferencesClear(directory, directory, scan(pid, later), containers, inventory)).toBeTrue();
    expect(inventory.unchangedAll()).toBeTrue();
    fs.rmSync(path.join(parent, `later-${pid}`), { recursive: true });
    expect(inventory.unchangedAll()).toBe(unchanged);
  }
  // Without proof of exit the vanished cwd still names no checkout to read.
  const synthetic: ProcessScan = { ownNamespace: null, processes: [{ pid: exited, namespace: null, stamped: false, cwd: gone, paths: [gone] }] };
  expect(await attemptReferencesClear(directory, directory, synthetic, containers)).toBeTrue();
});

test.skipIf(process.platform !== "linux")("a bound Unix socket keeps its attempt root", async () => {
  const parent = root(), directory = path.join(parent, "actual/llv-stage-holder");
  fs.mkdirSync(directory, { recursive: true });
  const aliasParent = path.join(parent, "alias"); fs.symlinkSync(path.dirname(directory), aliasParent, "dir");
  const alias = path.join(aliasParent, path.basename(directory));
  const fd = fs.openSync(directory, "r");
  const socket = `/proc/self/fd/${fd}/held.sock`;
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    expect(await attemptReferencesClear(directory, directory, { ownNamespace: null, processes: [] })).toBeFalse();
    expect(await attemptReferencesClear(alias, alias, { ownNamespace: null, processes: [] })).toBeFalse();
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    fs.closeSync(fd);
  }
});

test.skipIf(process.platform !== "linux")("registered inspection streams beyond the legacy entry ceiling", async () => {
  // Empty fixtures keep allocation small while exercising an actual tree
  // larger than the old 200,000-entry inspection ceiling. The fixture is made
  // and removed by native tools inside this test's own budget; a synchronous
  // removal in the shared hook outlived the hook timeout on loaded hosts.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-filesystem-"));
  try {
    for (let group = 0; group < 21; group++) {
      await exec("sh", ["-c", 'mkdir "$1" && cd "$1" && seq 0 9999 | xargs touch', "sh", path.join(directory, String(group))], { timeout: 60_000 });
    }
    expect(await inspectAttemptTree(directory)).toBeTrue();
  } finally {
    await exec("rm", ["-rf", "--", directory], { timeout: 60_000 });
  }
}, 150_000);

function repositoryProcesses(parent: string, count: number) {
  return Array.from({ length: count }, (_, n) => {
    const repository = path.join(parent, `repository-${n}`), cwd = path.join(repository, "work");
    fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd);
    return { pid: 10_000 + n, namespace: null, stamped: false, cwd, paths: [cwd] };
  });
}

test("a settled root retires beside more than 32 unrelated checkouts; a linking checkout still holds it", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-busy-machine"); fs.mkdirSync(directory);
  const processes = repositoryProcesses(parent, 40);
  const scan = () => ({ ownNamespace: null, processes });
  expect(await attemptReferencesClear(directory, directory, scan(), async () => true)).toBeTrue();
  fs.mkdirSync(path.join(parent, "repository-39/nested"));
  fs.symlinkSync(path.join(directory, "packages"), path.join(parent, "repository-39/nested/node_modules"), "dir");
  expect(await attemptReferencesClear(directory, directory, scan(), async () => true)).toBeFalse();
});

test("a missing process cwd names no checkout and leaves no cached discovery", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-unproven-cwd"); fs.mkdirSync(directory);
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "work");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd);
  const inventory = new RepositoryLinkInventory();
  const scan = { ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, cwd, paths: [cwd] }] };
  fs.rmSync(cwd, { recursive: true });
  expect(await attemptReferencesClear(directory, directory, scan, async () => true, inventory)).toBeTrue();
  expect(inventory.walks).toHaveLength(0);
  expect(inventory.unchangedAll()).toBeTrue();
});

test("an unreadable process cwd cannot become a cached no-checkout result", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-unreadable-cwd"); fs.mkdirSync(directory);
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "work");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd);
  const inventory = new RepositoryLinkInventory();
  const scan = { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, cwd, paths: [cwd] }] };
  fs.chmodSync(repository, 0);
  try {
    await expect(attemptReferencesClear(directory, directory, scan, async () => true, inventory)).rejects.toMatchObject({ code: "EACCES" });
    expect(inventory.walks).toHaveLength(0);
  } finally { fs.chmodSync(repository, 0o700); }
});

test.each(["absent", "unreadable", "restored"] as const)("the final removal check observes a checkout changed during container observation (%s)", async change => {
  const parent = root(), directory = path.join(parent, "llv-stage-final-boundary");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "keep");
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "work");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd);
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "closed-lane", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  store.measure(directory, 4096); store.release(directory);
  const inventory = new RepositoryLinkInventory();
  let changed = false;
  let containerObservations = 0;
  const oldRepository = `${repository}-old`;
  const directoryReads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = directoryReads.readdir.bind(directoryReads);
  const denied = change === "unreadable" ? spyOn(directoryReads, "readdir").mockImplementation(async (target, options) => {
    if (changed && path.resolve(String(target)) === repository) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return readdir(target, options);
  }) : undefined;
  const mutate = () => {
    changed = true;
    if (change === "absent") fs.renameSync(repository, oldRepository);
    if (change === "unreadable") fs.chmodSync(repository, 0);
    if (change === "restored") {
      fs.renameSync(repository, oldRepository);
      fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
      fs.mkdirSync(path.join(repository, "work"));
      fs.symlinkSync(directory, path.join(repository, "dependency"), "dir");
    }
  };
  const references = (original: string, current: string, scan: Parameters<typeof attemptReferencesClear>[2]) =>
    attemptReferencesClear(original, current, scan, async () => {
      containerObservations++;
      if (containerObservations === 3) mutate();
      return true;
    }, inventory);
  let now = 2;
  const sweep = (processes: Array<{ pid: number; namespace: null; stamped: boolean; paths: string[] }>) => sweepAttemptTemps(store, { now: () => now, maxRoots: 1, capBytes: 0,
    state: async () => {
      try {
        const before = fs.lstatSync(repository);
        if (!before.isDirectory() || before.isSymbolicLink()) return "unknown";
        await repositoryReferencesAttemptTemp(repository, directory, directory, inventory);
        const after = fs.lstatSync(repository);
        return after.isDirectory() && !after.isSymbolicLink() && `${before.dev}:${before.ino}` === `${after.dev}:${after.ino}`
          ? "closed" : "unknown";
      } catch { return "unknown"; }
    }, references, scan: () => ({ ownNamespace: null, processes }) });
  const processes = [{ pid: 42, namespace: null, stamped: false, cwd, paths: [cwd] }];
  try {
    const result = await sweep(processes);
    expect(changed).toBeTrue();
    expect(containerObservations).toBeGreaterThanOrEqual(3);
    expect(result.removed).toBe(0);
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    if (change === "absent") fs.renameSync(oldRepository, repository);
    if (change === "unreadable") { fs.chmodSync(repository, 0o700); changed = false; }
    if (change === "restored") fs.unlinkSync(path.join(repository, "dependency"));
    now += 60_001;
    expect((await sweep([])).removed).toBe(1);
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { denied?.mockRestore(); fs.chmodSync(change === "unreadable" ? repository : parent, 0o700); store.close(); }
});

test.each([
  ["namespace-only", "control"], ["namespace-only", "activate"], ["namespace-only", "checkout-disappears"], ["namespace-only", "reopen-absent"],
  ["permission-fallback", "control"], ["permission-fallback", "activate"], ["permission-fallback", "checkout-disappears"], ["permission-fallback", "reopen-absent"],
] as const)("namespace dispatch validates its final snapshot (%s, %s)", async (removalPath, change) => {
  const parent = root(), directory = path.join(parent, "llv-stage-namespace-dispatch"), bin = path.join(parent, "bin");
  fs.mkdirSync(directory); fs.mkdirSync(bin);
  const payload = path.join(directory, "payload"), dispatched = path.join(parent, "dispatched");
  fs.writeFileSync(payload, "keep");
  const docker = path.join(bin, "docker");
  fs.writeFileSync(docker, `#!/bin/sh
case "$1" in
  ps|rm) exit 0 ;;
  image) printf 'fixture-image\\n' ;;
  run)
    for arg do
      case "$arg" in type=bind,source=*,target=/attempt) source=\${arg#type=bind,source=}; source=\${source%,target=/attempt} ;; esac
    done
    test -n "$source" || exit 2
    printf started > "$DOCKER_DISPATCH_MARKER"
    find "$source" -depth -mindepth 1 -delete
    printf 'DELEGATUS_RM_CPU:0.25\\n'
    ;;
  *) exit 2 ;;
esac
`);
  fs.chmodSync(docker, 0o700);
  const previousPath = process.env.PATH, previousImage = process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
  const previousMarker = process.env.DOCKER_DISPATCH_MARKER;
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
  process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = "fixture-image";
  process.env.DOCKER_DISPATCH_MARKER = dispatched;
  const nativeRemove = async (_target: string, started: () => void) => {
    if (removalPath === "permission-fallback") throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    started();
  };
  let childCpu = 0;
  let producerState = "closed", checkoutReadable = true;
  const guard = async () => {
    await Promise.resolve();
    if (change === "activate") producerState = "live";
    if (change === "checkout-disappears") checkoutReadable = false;
    if (change === "reopen-absent") producerState = "unknown";
    return true;
  };
  const dispatchGuard = () => producerState === "closed" && checkoutReadable;
  try {
    let error: unknown;
    try { await removeAttemptTree(directory, directory, guard, removalPath === "namespace-only", dispatchGuard,
      dispatchGuard, false, undefined, { nativeRemove, accountCpuSeconds: seconds => { childCpu += seconds; } }); }
    catch (caught) { error = caught; }
    if (change === "control") {
      expect(error).toBeUndefined();
      expect(fs.existsSync(dispatched)).toBeTrue();
      expect(fs.existsSync(directory)).toBeFalse();
      if (removalPath === "namespace-only") expect(childCpu).toBe(0.25);
    } else {
      expect(String(error)).toContain("authority changed before namespace removal");
      expect(fs.existsSync(dispatched)).toBeFalse();
      expect(fs.readFileSync(payload, "utf8")).toBe("keep");
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousImage === undefined) delete process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
    else process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = previousImage;
    if (previousMarker === undefined) delete process.env.DOCKER_DISPATCH_MARKER;
    else process.env.DOCKER_DISPATCH_MARKER = previousMarker;
  }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("native permission failure restores the inode claim before namespace fallback", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-native-fallback"), bin = path.join(parent, "bin");
  fs.mkdirSync(directory); fs.mkdirSync(bin);
  const locked = path.join(directory, "locked"); fs.mkdirSync(locked); fs.writeFileSync(path.join(locked, "payload"), "remove me"); fs.chmodSync(locked, 0o500);
  const sourceFile = path.join(parent, "docker-source");
  fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh
case "$1" in
  ps|rm) exit 0 ;;
  run)
    for arg do
      case "$arg" in type=bind,source=*,target=/attempt) source=\${arg#type=bind,source=}; source=\${source%,target=/attempt} ;; esac
    done
    test -n "$source" || exit 2
    printf '%s\\n' "$source" >> "$DOCKER_SOURCE_LOG"
    find "$source" -type d -exec chmod u+rwx {} +
    find "$source" -depth -mindepth 1 -delete || exit
    printf 'DELEGATUS_RM_CPU:0.125\\n'
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const previous = { PATH: process.env.PATH, image: process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE,
    source: process.env.DOCKER_SOURCE_LOG, state: process.env.LLV_STATE_DIR };
  process.env.PATH = `${bin}${path.delimiter}${previous.PATH ?? ""}`;
  process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = "fixture-image";
  process.env.DOCKER_SOURCE_LOG = sourceFile;
  process.env.LLV_STATE_DIR = path.join(parent, "state");
  try {
    await removeAttemptTree(directory, directory, async () => true, false, () => true, () => true);
    expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.readFileSync(sourceFile, "utf8").trim()).toBe(directory);
    expect(fs.readdirSync(parent).filter(name => name.startsWith(".delegatus-trash-claim-"))).toEqual([]);
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.image === undefined) delete process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE; else process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = previous.image;
    if (previous.source === undefined) delete process.env.DOCKER_SOURCE_LOG; else process.env.DOCKER_SOURCE_LOG = previous.source;
    if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
  }
});


test.each([
  ["namespace-only", "control"], ["namespace-only", "producer-changed"], ["namespace-only", "checkout-unreadable"], ["namespace-only", "root-replaced"],
  ["permission-fallback", "control"], ["permission-fallback", "producer-changed"], ["permission-fallback", "checkout-unreadable"], ["permission-fallback", "root-replaced"],
] as const)("final namespace rmdir revalidates authority and root identity (%s, %s)", async (pathKind, change) => {
  const parent = root(), directory = path.join(parent, "llv-stage-final-rmdir"), bin = path.join(parent, "bin");
  fs.mkdirSync(directory); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(directory, "payload"), "keep");
  const originalIdentity = fs.lstatSync(directory), identity = `${originalIdentity.dev}:${originalIdentity.ino}`;
  const docker = path.join(bin, "docker"), completion = path.join(parent, "docker-complete");
  fs.writeFileSync(docker, `#!/bin/sh
case "$1" in
  ps|rm) exit 0 ;;
  run)
    for arg do
      case "$arg" in type=bind,source=*,target=/attempt) source=\${arg#type=bind,source=}; source=\${source%,target=/attempt} ;; esac
    done
    test -n "$source" || exit 2
    find "$source" -depth -mindepth 1 -delete || exit
    if test "$FINAL_RMDIR_CHANGE" = root-replaced; then mv "$source" "$source-original"; mkdir "$source"; printf replacement > "$source/payload"; fi
    printf done > "$FINAL_RMDIR_COMPLETE"
    ;;
  *) exit 2 ;;
esac
`);
  fs.chmodSync(docker, 0o700);
  const previous = { PATH: process.env.PATH, image: process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE,
    change: process.env.FINAL_RMDIR_CHANGE, complete: process.env.FINAL_RMDIR_COMPLETE };
  process.env.PATH = `${bin}${path.delimiter}${previous.PATH ?? ""}`;
  process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = "fixture-image";
  process.env.FINAL_RMDIR_CHANGE = change;
  process.env.FINAL_RMDIR_COMPLETE = completion;
  const nativeRemove = async (_target: string, started: () => void) => {
    if (pathKind === "permission-fallback") throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    started();
  };
  const dispatchGuard = () => !fs.existsSync(completion) || change !== "producer-changed" && change !== "checkout-unreadable";
  try {
    let error: unknown;
    try { await removeAttemptTree(directory, directory, async () => true, pathKind === "namespace-only", dispatchGuard,
      dispatchGuard, false, undefined, { nativeRemove }); }
    catch (caught) { error = caught; }
    if (change === "control") {
      expect(error).toBeUndefined();
      expect(fs.existsSync(directory)).toBeFalse();
    } else {
      expect(fs.existsSync(completion)).toBeTrue();
      expect(String(error)).toMatch(change === "root-replaced" ? /identity changed before namespace rmdir/ : /authority changed before namespace rmdir/);
      if (change === "root-replaced") {
        const replacement = fs.lstatSync(directory);
        expect(`${replacement.dev}:${replacement.ino}`).not.toBe(identity);
        expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("replacement");
      } else {
        expect(`${fs.lstatSync(directory).dev}:${fs.lstatSync(directory).ino}`).toBe(identity);
        expect(fs.readdirSync(directory)).toEqual([]);
      }
    }
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.image === undefined) delete process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE; else process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = previous.image;
    if (previous.change === undefined) delete process.env.FINAL_RMDIR_CHANGE; else process.env.FINAL_RMDIR_CHANGE = previous.change;
    if (previous.complete === undefined) delete process.env.FINAL_RMDIR_COMPLETE; else process.env.FINAL_RMDIR_COMPLETE = previous.complete;
  }
});

test("a capture created during the final reference observation is preserved before reclaim", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-late-capture");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "keep");
  const repository = path.join(parent, "checkout"); fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  const identity = fs.lstatSync(directory), identityKey = `${identity.dev}:${identity.ino}`;
  const evidenceKey = createHash("sha256").update(directory).update("\0").update(identityKey).digest("hex");
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "closed-lane", launchId: "late-capture", retainUntilClose: false, createdAt: 1 });
  store.measure(directory, 4096); store.release(directory);
  let referenceReads = 0;
  let now = 2;
  const sweep = () => sweepAttemptTemps(store, { now: () => now, maxRoots: 1, capBytes: 1024 ** 2,
    availableBytes: () => Number.MAX_SAFE_INTEGER,
    state: async () => "closed", references: async () => {
      // The second awaited reference observation is the final dispatch window;
      // inserting here tests the post-preservation mutation fence directly.
      if (++referenceReads === 2) fs.writeFileSync(path.join(directory, "frame.png"), "late frame");
      return true;
    }, scan: () => ({ ownNamespace: null, processes: [] }) });
  try {
    const first = await sweep();
    expect(referenceReads).toBeGreaterThanOrEqual(2);
    expect(first.removed).toBe(0);
    expect(first.outcomes[0]?.reasonCode).toBe("evidence_changed");
    expect(fs.readFileSync(path.join(directory, "frame.png"), "utf8")).toBe("late frame");
    now += 60_001;
    expect((await sweep()).removed).toBe(1);
    const saved = path.join(statePath("evidence", "attempt-temp", evidenceKey), "files/frame.png");
    expect(fs.readFileSync(saved, "utf8")).toBe("late frame");
  } finally { store.close(); }
});

test("one tick shares checkout walks and invalidates a negative result after a late link", async () => {
  const parent = root(), first = path.join(parent, "llv-stage-first"), second = path.join(parent, "llv-stage-second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const processes = repositoryProcesses(parent, 34);
  let now = 1_000;
  const inventory = new RepositoryLinkInventory({ now: () => now, freshMs: 10_000, budgetMs: 30_000 });
  for (const directory of [first, second])
    expect(await attemptReferencesClear(directory, directory, { ownNamespace: null, processes }, async () => true, inventory)).toBeTrue();
  expect(inventory.walks.length).toBe(34);
  // Checkouts are read in name order; repository-9 is the last one.
  fs.symlinkSync(second, path.join(parent, "repository-9/work/late-link"), "dir");
  // Unchanged checkouts reuse their inventory. A nested directory change
  // invalidates just that checkout's negative result immediately.
  expect(await attemptReferencesClear(second, second, { ownNamespace: null, processes }, async () => true, inventory)).toBeFalse();
  expect(inventory.walks.length).toBe(35);
  now += 10_001;
  expect(await attemptReferencesClear(second, second, { ownNamespace: null, processes }, async () => true, inventory)).toBeFalse();
  expect(inventory.walks.length).toBe(69);
  now += 20_000;
  await expect(attemptReferencesClear(second, second, { ownNamespace: null, processes }, async () => true, inventory)).rejects.toThrow("tick budget");
});

test("a looping checkout link fails no reference check, and a link into the root beside it still holds the root", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-beside-loop"); fs.mkdirSync(directory);
  const processes = repositoryProcesses(parent, 1), work = path.join(parent, "repository-0/work");
  const clear = () => attemptReferencesClear(directory, directory, { ownNamespace: null, processes }, async () => true);
  // A link to itself, and a link whose path runs through that loop.
  fs.symlinkSync(path.join(work, "loop"), path.join(work, "loop"));
  fs.symlinkSync(path.join(work, "loop/inner"), path.join(work, "through-loop"));
  expect(await clear()).toBeTrue();
  // A loop inside the attempt root is still named by its lexical target.
  fs.symlinkSync(path.join(directory, "self"), path.join(directory, "self"));
  const intoLoop = path.join(work, "into-root-loop"); fs.symlinkSync(path.join(directory, "self"), intoLoop);
  expect(await clear()).toBeFalse();
  fs.unlinkSync(intoLoop);
  expect(await clear()).toBeTrue();
  fs.symlinkSync(directory, path.join(work, "dependency"), "dir");
  expect(await clear()).toBeFalse();
});

test("reads kept across ticks serve unchanged checkouts; a changed or aged checkout is read again", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-kept-reads"); fs.mkdirSync(directory);
  const processes = repositoryProcesses(parent, 3);
  const retained: RetainedCheckoutReads = new Map();
  let now = 1_000;
  const tick = () => new RepositoryLinkInventory({ now: () => now, retained });
  const clear = (inventory: RepositoryLinkInventory) =>
    attemptReferencesClear(directory, directory, { ownNamespace: null, processes }, async () => true, inventory);
  const first = tick();
  expect(await clear(first)).toBeTrue();
  expect(first.walks).toHaveLength(3);
  now += 60_000;
  const second = tick();
  expect(await clear(second)).toBeTrue();
  expect(second.walks).toHaveLength(0);
  const link = path.join(parent, "repository-1/work/late-link");
  fs.symlinkSync(directory, link, "dir");
  now += 60_000;
  const third = tick();
  expect(await clear(third)).toBeFalse();
  expect(third.walks).toEqual([path.join(parent, "repository-1")]);
  fs.unlinkSync(link);
  now += RETAINED_CHECKOUT_READ_MAX_AGE_MS + 1;
  const fourth = tick();
  expect(await clear(fourth)).toBeTrue();
  expect(fourth.walks).toHaveLength(3);
});

test("an unchanged checkout above every former size cap clears on its first proof and a late reference still blocks", async () => {
  const parent = root(), repository = path.join(parent, "repository-0"), work = path.join(repository, "work");
  const protectedRoot = path.join(parent, "llv-stage-reference-target"); fs.mkdirSync(protectedRoot);
  const processes = repositoryProcesses(parent, 1), retained: RetainedCheckoutReads = new Map();
  // Above 8,192 links, 4,096 directories and the 16 MiB kept-read budget.
  let target = parent;
  for (let index = 0; index < 15; index++) target = path.join(target, "d".repeat(200));
  for (let index = 0; index < 4_500; index++) fs.mkdirSync(path.join(work, `package-${index}`));
  for (let index = 0; index < 9_000; index++)
    fs.symlinkSync(path.join(target, `target-${index}`), path.join(work, `package-${index % 4_500}`, `link-${index}`));
  await new Promise(resolve => setTimeout(resolve, 25));
  const clear = (inventory: RepositoryLinkInventory) => attemptReferencesClear(protectedRoot, protectedRoot,
    { ownNamespace: null, processes }, async () => true, inventory);
  const first = new RepositoryLinkInventory({ retained, now: () => 10_000, budgetMs: 60_000, walkMs: 60_000 });
  expect(await clear(first)).toBeTrue();
  expect(first.walks).toEqual([repository]);
  // Too large to keep between ticks: the next tick walks it again and clears it again.
  expect(retained.size).toBe(0);
  const second = new RepositoryLinkInventory({ retained, now: () => 11_000, budgetMs: 60_000, walkMs: 60_000 });
  expect(await clear(second)).toBeTrue();
  expect(second.walks).toEqual([repository]);
  fs.symlinkSync(protectedRoot, path.join(work, "package-4499", "late-reference"), "dir");
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(await clear(new RepositoryLinkInventory({ retained, now: () => 12_000, budgetMs: 60_000, walkMs: 60_000 }))).toBeFalse();
}, 120_000);

test("a walk yields at the helper's memory mark and completes below it", async () => {
  const parent = root(), repository = path.join(parent, "yield-checkout"); fs.mkdirSync(repository);
  fs.symlinkSync(path.join(parent, "unrelated-target"), path.join(repository, "link"), "dir");
  const healthy = (file: string) => file.endsWith("meminfo") ? "MemTotal: 32768000 kB\nMemAvailable: 16000000 kB\n" : "some avg10=0\nfull avg10=0\n";
  const rss = spyOn(process.memoryUsage, "rss");
  const walk = (resident: number) => {
    rss.mockReturnValue(resident);
    return withAttemptTempDeadline(Number(process.hrtime.bigint()) / 1e6 + 10_000,
      () => new RepositoryLinkInventory().targets(repository), sweepPressureCheckpoint(true, healthy));
  };
  try {
    await expect(walk(SWEEP_YIELD_RSS_BYTES)).rejects.toBeInstanceOf(AttemptTempBudgetDeferred);
    expect(await walk(SWEEP_YIELD_RSS_BYTES - 1)).toContain(path.join(parent, "unrelated-target"));
  } finally { rss.mockRestore(); }
});

test("small checkout proofs coexist under the weighted byte cache bound", async () => {
  const parent = root();
  const retained: RetainedCheckoutReads = new Map();
  let at = 1_000;
  const now = () => at;
  const first = new RepositoryLinkInventory({ now, retained });
  const repos = Array.from({ length: 40 }, (_, index) => path.join(parent, `checkout-${index}`));
  for (const repo of repos) {
    fs.mkdirSync(repo);
    fs.symlinkSync("payload", path.join(repo, "pointer"));
    expect(await first.targets(repo)).toContain(path.join(repo, "payload"));
  }
  expect(retained.size).toBe(repos.length);
  expect([...retained.values()].reduce((total, entry) => total + entry.weight, 0)).toBeLessThanOrEqual(RETAINED_CHECKOUT_BYTES_LIMIT);
  const next = new RepositoryLinkInventory({ now, retained });
  await next.targets(repos[0]!);
  expect(next.walks).toEqual([]);
  await next.targets(repos.at(-1)!);
  expect(next.walks).toEqual([]);
  expect(retained.has(repos[0]!)).toBeTrue();
  at += RETAINED_CHECKOUT_READ_MAX_AGE_MS + 1;
  const later = new RepositoryLinkInventory({ now, retained });
  expect(retained.size).toBe(0);
  await later.targets(repos.at(-1)!);
  expect(retained.has(repos.at(-1)!)).toBeTrue();
});

test("a two-miss tick budget eventually proves checkouts beyond the cache cap and catches a late link", async () => {
  const parent = root(), protectedRoot = path.join(parent, "llv-stage-protected"); fs.mkdirSync(protectedRoot);
  const retained: RetainedCheckoutReads = new Map();
  const repos = Array.from({ length: 35 }, (_, index) => path.join(parent, `checkout-${index}`));
  for (const repo of repos) { fs.mkdirSync(path.join(repo, ".git"), { recursive: true }); fs.mkdirSync(path.join(repo, "work")); }
  const proved = new Set<string>();
  for (let tick = 0; tick < 100 && proved.size < repos.length; tick++) {
    const inventory = new RepositoryLinkInventory({ retained, now: () => tick * 1_000 });
    let misses = 0;
    for (const repo of repos) {
      await inventory.targets(repo);
      if (inventory.walks.includes(repo)) { proved.add(repo); misses++; }
      if (misses === 2) break;
    }
  }
  expect(proved.size).toBe(repos.length);
  expect(retained.size).toBe(repos.length);
  const late = path.join(repos.at(-1)!, "work", "late-link");
  fs.symlinkSync(protectedRoot, late, "dir");
  await new Promise(resolve => setTimeout(resolve, 25));
  const processes = repos.map((repo, index) => ({ pid: 20_000 + index, namespace: null, stamped: false, cwd: path.join(repo, "work"), paths: [path.join(repo, "work")] }));
  expect(await attemptReferencesClear(protectedRoot, protectedRoot, { ownNamespace: null, processes }, async () => true,
    new RepositoryLinkInventory({ retained, now: () => 24_000 }))).toBeFalse();
});

test.skipIf(process.platform !== "linux")("shared dependency links are proved once, within the helper's recycle mark", async () => {
  const parent = root(), repository = path.join(parent, "large-checkout"); fs.mkdirSync(repository);
  let target = parent;
  for (let index = 0; index < 16; index++) target = path.join(target, "d".repeat(190));
  fs.mkdirSync(target, { recursive: true });
  for (let index = 0; index < 3_000; index++) fs.symlinkSync(target, path.join(repository, `link-${index}`), "dir");
  const source = path.resolve(import.meta.dir, "attemptTempFilesystem.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    import { RepositoryLinkInventory } from ${JSON.stringify(source)};
    const targets = await new RepositoryLinkInventory().targets(process.argv[1]);
    console.log(JSON.stringify({ rss: process.memoryUsage.rss(), targets: targets.length }));
  `, repository], { env: { ...process.env, LLV_STATE_DIR: path.join(parent, "state"), XDG_CONFIG_HOME: path.join(parent, "config"),
    TMPDIR: parent }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const observed = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(observed.targets).toBeLessThanOrEqual(2);
  expect(observed.rss).toBeLessThan(SWEEP_RECYCLE_RSS_BYTES);
}, 60_000);

test("a reused validation never answers the fence that precedes a destructive step", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-reused-validation"); fs.mkdirSync(directory);
  const processes = repositoryProcesses(parent, 2);
  const inventory = new RepositoryLinkInventory({ validationReuseMs: 60_000 });
  const clear = () => attemptReferencesClear(directory, directory, { ownNamespace: null, processes }, async () => true, inventory);
  expect(await clear()).toBeTrue();
  expect(inventory.unchangedAll()).toBeTrue();
  fs.symlinkSync(directory, path.join(parent, "repository-1/work/late-link"), "dir");
  // Inside the reuse window an observation answers from its last validation.
  expect(await clear()).toBeTrue();
  expect(inventory.walks).toHaveLength(2);
  // The fence reads every directory again, and its refusal ends the reuse.
  expect(inventory.unchangedAll()).toBeFalse();
  expect(await clear()).toBeFalse();
  expect(inventory.walks).toHaveLength(3);
});

test("a directory changed inside the timestamp granule is listed only after the granule has passed", async () => {
  const parent = root(), repository = path.join(parent, "repository"), work = path.join(repository, "work");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  const directoryReads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = directoryReads.readdir.bind(directoryReads);
  const listedAt: number[] = [];
  const observed = spyOn(directoryReads, "readdir").mockImplementation(async (target, options) => {
    if (String(target) === work) listedAt.push(Date.now());
    return readdir(target, options);
  });
  try {
    fs.mkdirSync(work);
    await new RepositoryLinkInventory().targets(repository);
    expect(listedAt).toHaveLength(1);
    expect(listedAt[0]! - fs.lstatSync(work).ctimeMs).toBeGreaterThanOrEqual(20);
  } finally { observed.mockRestore(); }
});

const checkoutFixture = () => {
  const parent = root(), repository = path.join(parent, "repository"), directory = path.join(parent, "llv-stage-root"), outside = path.join(parent, "outside");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(path.join(repository, "work"));
  fs.mkdirSync(path.join(directory, "sub"), { recursive: true }); fs.mkdirSync(outside);
  return { repository, directory, outside, work: path.join(repository, "work") };
};
type LstatSync = (target: fs.PathLike, options?: fs.StatSyncOptions) => fs.Stats | undefined;
/** Replaces what lstat reports for chosen paths; everything else is real. */
const reportedStats = (change: (file: string, stat: fs.Stats) => void) => {
  const real = (fs.lstatSync as LstatSync).bind(fs);
  return spyOn(fs as unknown as { lstatSync: LstatSync }, "lstatSync").mockImplementation((target, options) => {
    const stat = real(target, options);
    if (stat) change(String(target), stat);
    return stat;
  });
};

// The real unmount was checked with a mount in a private mount namespace; this
// test drives the same tracking through what lstat reports for the directory.
test("a kept read is repeated when a skipped mount point stops being one", async () => {
  const { repository, directory, work } = checkoutFixture(), mount = path.join(work, "mount");
  fs.mkdirSync(mount); fs.symlinkSync(directory, path.join(mount, "covered-link"), "dir");
  await new Promise(resolve => setTimeout(resolve, 40));
  const retained: RetainedCheckoutReads = new Map();
  const mounted = reportedStats((file, stat) => { if (file === mount) { stat.dev += 1; stat.ino += 1; } });
  try {
    const first = new RepositoryLinkInventory({ retained });
    expect(await repositoryReferencesAttemptTemp(repository, directory, directory, first)).toBeFalse();
    expect(first.unchangedAll()).toBeTrue();
    // Changes inside the mounted file system leave the kept read in use.
    const second = new RepositoryLinkInventory({ retained });
    expect(await repositoryReferencesAttemptTemp(repository, directory, directory, second)).toBeFalse();
    expect(second.walks).toHaveLength(0);
    mounted.mockRestore();
    // Unmounted: the directory below, with its link, is visible again.
    expect(first.unchangedAll()).toBeFalse();
    const third = new RepositoryLinkInventory({ retained });
    expect(await repositoryReferencesAttemptTemp(repository, directory, directory, third)).toBeTrue();
    expect(third.walks).toEqual([repository]);
  } finally { mounted.mockRestore(); }
});

test("a link chain that reaches the attempt root only through a loop or past the kernel's hop limit holds the root", async () => {
  const references = async (build: (fixture: ReturnType<typeof checkoutFixture>) => void) => {
    const fixture = checkoutFixture(); build(fixture);
    return repositoryReferencesAttemptTemp(fixture.repository, fixture.directory);
  };
  // checkout link -> outside alias of a root directory -> a loop inside it
  expect(await references(({ work, directory, outside }) => {
    fs.symlinkSync(path.join(directory, "sub"), path.join(outside, "alias"));
    fs.symlinkSync("loop", path.join(directory, "sub/loop"));
    fs.symlinkSync(path.join(outside, "alias/loop"), path.join(work, "link"));
  })).toBeTrue();
  // checkout link -> outside link -> a loop inside the root
  expect(await references(({ work, directory, outside }) => {
    fs.symlinkSync("loop", path.join(directory, "loop"));
    fs.symlinkSync(path.join(directory, "loop"), path.join(outside, "hop"));
    fs.symlinkSync(path.join(outside, "hop"), path.join(work, "link"));
  })).toBeTrue();
  // a cycle that runs through the root
  expect(await references(({ work, directory, outside }) => {
    fs.symlinkSync(path.join(directory, "back"), path.join(outside, "hop"));
    fs.symlinkSync(path.join(outside, "hop"), path.join(directory, "back"));
    fs.symlinkSync(path.join(outside, "hop"), path.join(work, "link"));
  })).toBeTrue();
  // more hops than the kernel follows, ending inside the root
  expect(await references(({ work, directory, outside }) => {
    let previous = path.join(directory, "sub");
    for (let hop = 0; hop < 45; hop++) { const link = path.join(outside, `hop-${hop}`); fs.symlinkSync(previous, link); previous = link; }
    fs.symlinkSync(previous, path.join(work, "link"));
  })).toBeTrue();
  // an outside link to a missing entry of the root
  expect(await references(({ work, directory, outside }) => {
    fs.symlinkSync(path.join(directory, "missing"), path.join(outside, "hop"));
    fs.symlinkSync(path.join(outside, "hop"), path.join(work, "link"));
  })).toBeTrue();
  // The same shapes away from the root hold nothing and fail nothing.
  expect(await references(({ work, outside }) => {
    fs.symlinkSync("loop", path.join(outside, "loop"));
    fs.symlinkSync(path.join(outside, "loop"), path.join(outside, "hop"));
    fs.symlinkSync(path.join(outside, "hop"), path.join(work, "link"));
    fs.symlinkSync(path.join(work, "self"), path.join(work, "self"));
    let previous = path.join(outside, "end");
    for (let hop = 0; hop < 45; hop++) { const link = path.join(outside, `hop-${hop}`); fs.symlinkSync(previous, link); previous = link; }
    fs.symlinkSync(previous, path.join(work, "long"));
  })).toBeFalse();
});

test("a chain with no verdict inside the hop bound holds the root", async () => {
  const { repository, directory, outside, work } = checkoutFixture();
  let previous = path.join(directory, "sub");
  for (let hop = 0; hop < 300; hop++) { const link = path.join(outside, `hop-${hop}`); fs.symlinkSync(previous, link); previous = link; }
  fs.symlinkSync(previous, path.join(work, "link"));
  await expect(repositoryReferencesAttemptTemp(repository, directory)).rejects.toThrow();
});

test("a link target is resolved with .. applied to the directory its links reach", async () => {
  const { repository, directory, outside, work } = checkoutFixture();
  fs.mkdirSync(path.join(directory, "sibling"));
  fs.symlinkSync(path.join(directory, "sub"), path.join(outside, "alias"));
  fs.mkdirSync(path.join(outside, "sibling"));
  const link = path.join(work, "link");
  fs.symlinkSync(`${outside}/alias/../sibling`, link);
  expect(await repositoryReferencesAttemptTemp(repository, directory)).toBeTrue();
  fs.unlinkSync(link); fs.symlinkSync(`${outside}/alias/../absent`, link);
  expect(await repositoryReferencesAttemptTemp(repository, directory)).toBeTrue();
  // A relative link that climbs inside the checkout and leaves it still
  // resolves to the place it names.
  fs.unlinkSync(link); fs.symlinkSync("../../llv-stage-root/sub", link);
  expect(await repositoryReferencesAttemptTemp(repository, directory)).toBeTrue();
  fs.unlinkSync(link); fs.symlinkSync("../../outside/sibling", link);
  expect(await repositoryReferencesAttemptTemp(repository, directory)).toBeFalse();
});

test("on whole-second timestamps a link made in the second of the read ends the kept read", async () => {
  // Start early in a second so that the fixture, the read and the late link
  // would all share one stored timestamp.
  while (Date.now() % 1_000 > 200) await new Promise(resolve => setTimeout(resolve, 20));
  const { repository, directory, work } = checkoutFixture();
  const wholeSeconds = reportedStats((file, stat) => {
    if (!file.startsWith(repository)) return;
    stat.mtimeMs = Math.floor(stat.mtimeMs / 1_000) * 1_000; stat.ctimeMs = Math.floor(stat.ctimeMs / 1_000) * 1_000;
  });
  try {
    const retained: RetainedCheckoutReads = new Map();
    const first = new RepositoryLinkInventory({ retained });
    expect(await repositoryReferencesAttemptTemp(repository, directory, directory, first)).toBeFalse();
    fs.symlinkSync(directory, path.join(work, "late-link"), "dir");
    expect(first.unchangedAll()).toBeFalse();
    const second = new RepositoryLinkInventory({ retained });
    expect(await repositoryReferencesAttemptTemp(repository, directory, directory, second)).toBeTrue();
  } finally { wholeSeconds.mockRestore(); }
}, 20_000);

test("a link created between directory enumeration and metadata capture cannot become a cached negative", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-link-race"); fs.mkdirSync(directory);
  const repository = path.join(parent, "repository"), cwd = path.join(repository, "work");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd);
  const link = path.join(cwd, "node_modules");
  const directoryReads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = directoryReads.readdir.bind(directoryReads);
  let injected = false;
  const observed = spyOn(directoryReads, "readdir").mockImplementation(async (target, options) => {
    const entries = await readdir(target, options);
    if (!injected && target === cwd) { injected = true; fs.symlinkSync(directory, link, "dir"); }
    return entries;
  });
  const inventory = new RepositoryLinkInventory();
  const scan = { ownNamespace: null, processes: [{ pid: 7, namespace: null, stamped: false, cwd, paths: [cwd] }] };
  try {
    await expect(attemptReferencesClear(directory, directory, scan, async () => true, inventory)).rejects.toThrow("changed during link inventory");
    expect(await attemptReferencesClear(directory, directory, scan, async () => true, inventory)).toBeFalse();
    expect(fs.existsSync(directory)).toBeTrue();
  } finally { observed.mockRestore(); }
});

test("a nested link added during a later directory read defers the real sweep", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-race-target"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "keep");
  const repository = path.join(parent, "checkout"), earlier = path.join(repository, "a"), later = path.join(repository, "b");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(earlier); fs.mkdirSync(later);
  const link = path.join(earlier, "dependency");
  const directoryReads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = directoryReads.readdir.bind(directoryReads);
  let injected = false;
  const observed = spyOn(directoryReads, "readdir").mockImplementation(async (target, options) => {
    const entries = await readdir(target, options);
    if (!injected && target === later) { injected = true; fs.symlinkSync(directory, link, "dir"); }
    return entries;
  });
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "closed-lane", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  store.measure(directory, 4096); store.release(directory);
  const scan = { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, cwd: repository, paths: [repository] }] };
  const inventory = new RepositoryLinkInventory();
  let now = 2;
  const sweep = () => sweepAttemptTemps(store, { now: () => now, maxRoots: 1, capBytes: 0,
    state: async () => "closed",
    references: (original, current, currentScan) => attemptReferencesClear(original, current, currentScan, async () => true, inventory),
    scan: () => scan });
  try {
    const raced = await sweep();
    expect(injected).toBeTrue();
    expect(raced).toMatchObject({ removed: 0, deferred: 1, errors: 0 });
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    observed.mockRestore();
    now += 60_001;
    const retry = await sweep();
    expect(retry).toMatchObject({ removed: 0, held: 1, errors: 0 });
    expect(fs.readlinkSync(link)).toBe(directory);

    fs.unlinkSync(link); store.defer(directory, 0);
    expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { observed.mockRestore(); store.close(); }
});

test("a real sweep rechecks an external symlink alias before removing its target root", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-linked-root"); fs.mkdirSync(directory);
  const data = path.join(directory, "data"); fs.writeFileSync(data, "owned scratch");
  const safe = path.join(parent, "safe"); fs.mkdirSync(safe); fs.writeFileSync(path.join(safe, "data"), "safe target");
  const alias = path.join(parent, "external-alias"); fs.symlinkSync(safe, alias, "dir");
  const repository = path.join(parent, "checkout"); fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  fs.symlinkSync(path.join(alias, "data"), path.join(repository, "dependency"));
  const processScan = { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, cwd: repository, paths: [repository] }] };
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "fixture", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  const inventory = new RepositoryLinkInventory();
  let firstRead = true;
  try {
    const report = await sweepAttemptTemps(store, {
      now: () => Date.parse("2030-01-01T00:00:00Z"), capBytes: 0, state: async () => "closed",
      scan: () => processScan,
      references: async (original, current, scan) => {
        const clear = await attemptReferencesClear(original, current, scan, async () => true, inventory);
        if (firstRead) {
          firstRead = false;
          fs.unlinkSync(alias);
          fs.symlinkSync(directory, alias, "dir");
        }
        return clear;
      },
    });
    expect(report).toMatchObject({ removed: 0, held: 1, liveHeld: 1, errors: 0 });
    expect(fs.readFileSync(data, "utf8")).toBe("owned scratch");
    expect(fs.lstatSync(path.join(repository, "dependency")).isSymbolicLink()).toBeTrue();
  } finally { store.close(); }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a failed checkout inventory names its real error and retries the recovered checkout in the same run", async () => {
  const parent = root();
  const repository = path.join(parent, "repository"), blocked = path.join(repository, "blocked");
  fs.mkdirSync(blocked, { recursive: true }); fs.chmodSync(blocked, 0);
  const inventory = new RepositoryLinkInventory();
  try {
    await expect(inventory.targets(repository)).rejects.toThrow("permission denied");
    fs.chmodSync(blocked, 0o700);
    expect(await inventory.targets(repository)).toEqual([]);
    expect(inventory.walks).toHaveLength(2);
  } finally { fs.chmodSync(blocked, 0o700); }
});

test.each(["before walk", "during walk"])("an absent checkout refuses inventory and retries after restoration (%s)", async disappearance => {
  const parent = root(), repository = path.join(parent, "checkout"), directory = path.join(parent, "llv-stage-linked");
  fs.mkdirSync(directory);
  if (disappearance === "during walk") fs.mkdirSync(repository);
  const directoryReads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = directoryReads.readdir.bind(directoryReads);
  const observed = spyOn(directoryReads, "readdir").mockImplementation(async (target, options) => {
    const entries = await readdir(target, options);
    if (target === repository && disappearance === "during walk") fs.renameSync(repository, repository + "-previous");
    return entries;
  });
  const inventory = new RepositoryLinkInventory({ now: () => 1_000 });
  try { await expect(inventory.targets(repository)).rejects.toThrow(); }
  finally { observed.mockRestore(); }
  fs.mkdirSync(repository);
  fs.symlinkSync(directory, path.join(repository, "dependency"), "dir");
  expect(await inventory.targets(repository)).toContain(directory);
  expect(inventory.walks).toHaveLength(2);
});

test.skipIf(process.platform === "win32")("a large unrelated checkout allows reclaim and its nested link still holds scratch", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "llv-large-checkout-"));
  const repository = path.join(parent, "checkout"), directory = path.join(parent, "llv-stage-settled");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "data"), "retained payload");
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  try {
    for (let group = 0; group < 21; group++) {
      await exec("sh", ["-c", 'mkdir "$1" && cd "$1" && seq 0 9999 | xargs touch', "sh", path.join(repository, String(group).padStart(2, "0"))], { timeout: 60_000 });
    }
    store.register({ directory, pipelineId: "closed-lane", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
    store.measure(directory, 4096); store.release(directory);
    const link = path.join(repository, "20", "dependency"); fs.symlinkSync(directory, link, "dir");
    const sweep = () => sweepAttemptTemps(store, { now: () => 2, maxRoots: 1, capBytes: 0, state: async () => "closed",
      references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true, inventory),
      scan: () => ({ ownNamespace: null, processes: [{ pid: 999, namespace: null, stamped: false, cwd: repository, paths: [repository] }] }) });
    // Reuse the full inventory through the real sweep's deletion boundaries.
    const inventory = new RepositoryLinkInventory();
    expect(await sweep()).toMatchObject({ removed: 0, held: 1, liveHeld: 1, errors: 0 });
    expect(fs.readFileSync(path.join(directory, "data"), "utf8")).toBe("retained payload");
    expect(inventory.walks).toHaveLength(1);
    fs.unlinkSync(link); store.defer(directory, 0);
    expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
    expect(inventory.walks).toHaveLength(2);
  } finally { store.close(); await exec("rm", ["-rf", "--", parent], { timeout: 60_000 }); }
}, 150_000);

test.skipIf(process.platform === "win32")("a process with an open file under one scratch root and its cwd in a checkout holds only that root", async () => {
  // The disk cleaner merges the release observer's rows into the full scan.
  // Those rows carry only the paths under the observed root and no cwd, so
  // the first path of one can be an open log. It must not be read as a cwd.
  const parent = root();
  const held = path.join(parent, "llv-stage-held"), unrelated = path.join(parent, "llv-stage-unrelated");
  fs.mkdirSync(path.join(held, "tmp"), { recursive: true }); fs.mkdirSync(unrelated);
  const log = path.join(held, "tmp", "remote.log"); fs.writeFileSync(log, "streamed output");
  fs.writeFileSync(path.join(unrelated, "payload"), "finished attempt");
  const checkout = path.join(parent, "lane-checkout"); fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const full = { pid: 42, namespace: null, stamped: false, cwd: checkout, paths: [checkout, log], references: ["ssh"] };
  const observer = { pid: 42, namespace: null, stamped: false, paths: [log], references: [] };
  const scan: ProcessScan = { ownNamespace: null, processes: [full, observer] };
  const reasons: string[] = [];
  const clear = (directory: string) => attemptReferencesClear(directory, directory, scan, async () => true,
    new RepositoryLinkInventory(), reason => reasons.push(reason));

  expect(await clear(unrelated)).toBeTrue();
  expect(await clear(held)).toBeFalse();
  expect(reasons).toEqual(["process_reference"]);

  // The recorded cwd still names the checkout whose links are read.
  fs.symlinkSync(path.join(unrelated, "payload"), path.join(checkout, "dependency"));
  expect(await clear(unrelated)).toBeFalse();
  expect(reasons).toEqual(["process_reference", "checkout_link_reference"]);
});

test("an absent checkout is never a successful empty inventory", async () => {
  const inventory = new RepositoryLinkInventory();
  const repository = path.join(root(), "gone");
  await expect(inventory.targets(repository)).rejects.toThrow();
  await expect(inventory.targets(repository)).rejects.toThrow();
  expect(inventory.walks).toHaveLength(2);
});

test.each([1, 2, 3])("an absent consumer checkout keeps scratch at removal observation %i and permits later reclaim", async boundary => {
  const parent = root(), directory = path.join(parent, "llv-stage-restored-consumer");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "keep");
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "work");
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(path.join(repository, ".git"));
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "closed-producer", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  let now = 1000, reads = 0, containers = 0;
  let inventory = new RepositoryLinkInventory({ now: () => now });
  const processes = [{ pid: 42, namespace: null, stamped: false, cwd, paths: [cwd] }];
  const sweep = () => sweepAttemptTemps(store, { now: () => now, capBytes: 0, state: async () => "closed",
    scan: () => ({ ownNamespace: null, processes }),
    references: async (original, current, scan) => {
      if (++reads === boundary) { now += 10001; fs.renameSync(repository, repository + "-previous"); }
      return attemptReferencesClear(original, current, scan, async () => {
        containers++;
        // This is the retained probe's former deletion window. An absent
        // checkout must stop the observation before this await is reached.
        if (reads === boundary) {
          await Promise.resolve();
          fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(path.join(repository, ".git"));
          fs.symlinkSync(original, path.join(repository, "dependency"), "dir");
        }
        return true;
      }, inventory);
    } });
  // Discover the consumer before its cwd disappears, as in the retained probe.
  expect(inventory.repositoryOf(cwd)).toBe(repository);
  try {
    expect(await sweep()).toMatchObject({ removed: 0, errors: 0, liveHeld: 1 });
    expect(reads).toBeGreaterThanOrEqual(boundary); expect(containers).toBeGreaterThanOrEqual(boundary - 1);
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
    const link = path.join(repository, "dependency"); fs.rmSync(link, { force: true }); fs.symlinkSync(directory, link, "dir");
    now += 60001; inventory = new RepositoryLinkInventory({ now: () => now });
    expect(await sweep()).toMatchObject({ removed: 0, liveHeld: 1, errors: 0 });
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    fs.unlinkSync(link); now += 60001; inventory = new RepositoryLinkInventory({ now: () => now });
    expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); }
});

test.skipIf(process.env.LLV_ATTEMPT_TEMP_DOCKER_TEST !== "1" || process.getuid?.() === 0).each(["plain", "capture", "late-capture", "dispatch-capture", "fallback-capture", "bmp-capture", "bmp-dispatch-capture", "bmp-fallback-capture"])("container-owned private files retain evidence and retire empty scratch (%s)", async variant => {
  const kind = variant.replace(/^bmp-/, ""), extension = variant.startsWith("bmp-") ? "BMP" : "png";
  const parent = root(), directory = path.join(parent, "llv-stage-private"); fs.mkdirSync(directory);
  const image = await attemptTempUtilityImage();
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  cleanups.push(async () => {
    store.close();
    if (fs.existsSync(directory)) await exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0",
      "--mount", `type=bind,source=${directory},target=/attempt`, "--entrypoint", "/bin/sh", image, "-c", "find /attempt -depth -mindepth 1 -delete"], { timeout: 15000 });
  });
  store.register({ directory, pipelineId: "fixture", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  await exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0", "--mount", `type=bind,source=${directory},target=/attempt`,
    "--entrypoint", "/bin/sh", image, "-c", "mkdir -p /attempt/private/deep; dd if=/dev/zero of=/attempt/private/data bs=1048576 count=4 2>/dev/null; chown -R 12345:12345 /attempt/private; chmod 700 /attempt/private"], { timeout: 15000 });
  try {
    expect(() => fs.readdirSync(path.join(directory, "private"))).toThrow();
    const now = Date.parse("2030-01-01T00:00:00Z");
    const pin = plantKeepMarker(path.join(directory, ".delegatus-keep"), "keep");
    const sweep = (at: number) => sweepAttemptTemps(store, { now: () => at, state: async () => "closed", scan: () => ({ ownNamespace: null, processes: [] }) });
    expect((await sweep(now)).removed).toBe(0); expect(fs.existsSync(directory)).toBeTrue();
    fs.unlinkSync(pin);
    const writeCapture = () => exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0",
      "--mount", `type=bind,source=${directory},target=/attempt`, "--entrypoint", "/bin/sh", image, "-c",
      `mkdir -p /attempt/private/deep; printf 'private capture' > /attempt/private/deep/frame.${extension}`], { timeout: 15000 })
      // A report named the capture: the evidence ledger links it.
      .then(result => { nameInReport(path.join(directory, `private/deep/frame.${extension}`)); return result; });
    const readCapture = async () => (await exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0",
      "--mount", `type=bind,source=${directory},target=/attempt,readonly`, "--entrypoint", "/bin/cat", image,
      `/attempt/private/deep/frame.${extension}`], { timeout: 15000 })).stdout;
    if (kind === "capture") {
      await writeCapture();
      expect((await sweep(now + 60000)).removed).toBe(0);
      expect(await readCapture()).toBe("private capture");
      return;
    }
    if (kind === "dispatch-capture" || kind === "fallback-capture") {
      await expect(removeAttemptTree(directory, directory, async () => { await writeCapture(); return true; }, kind === "dispatch-capture")).rejects.toThrow();
      expect(await readCapture()).toBe("private capture");
      return;
    }
    if (kind === "late-capture") {
      let reads = 0;
      const report = await sweepAttemptTemps(store, { now: () => now + 60000, scan: () => ({ ownNamespace: null, processes: [] }),
        references: async () => true, state: async () => {
          if (++reads === 2) await writeCapture();
          return "closed";
        } });
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(report.removed).toBe(0);
      expect(await readCapture()).toBe("private capture");
      return;
    }
    let report;
    // Other test runs may remove a container between ps and inspect. Production
    // must retain this tree on that incomplete observation, then retry next tick.
    for (let tick = 1; tick <= 4; tick++) {
      report = await sweep(now + tick * 60000);
      if (report.removed) break;
      expect(report.held + report.errors).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(directory, "private"))).toBeTrue();
    }
    expect(report!.errors).toBe(0); expect(report!.removed).toBe(1); expect(report!.removedBytes).toBeGreaterThanOrEqual(4 * 1024 * 1024); expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); }
}, 60000);


test.skipIf(process.platform !== "linux")("an incomplete container inventory cannot authorize deletion", async () => {
  const directory = root();
  const bin = path.join(directory, "bin"); fs.mkdirSync(bin);
  const docker = path.join(bin, "docker");
  fs.writeFileSync(docker, '#!/bin/sh\nif [ "$1" = ps ]; then printf "111111111111\\n"; else printf "[]\\n"; fi\n', { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = bin + path.delimiter + previous;
  const reasons: string[] = [];
  try {
    expect(await attemptReferencesClear(directory, directory, { ownNamespace: null, processes: [] },
      undefined, undefined, reason => reasons.push(reason))).toBeFalse();
    expect(reasons).toEqual(["container_inventory_unknown"]);
  }
  finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});


test.skipIf(process.platform !== "linux")("a complete inventory above 64 unrelated containers permits retirement", async () => {
  const directory = root(); const bin = path.join(directory, "bin"); fs.mkdirSync(bin);
  const ids = Array.from({ length: 65 }, (_, n) => String(n + 1).padStart(12, "0"));
  const script = `#!/bin/sh
if [ "$1" = ps ]; then
printf '%s\\n' ${ids.join(" ")}
else
for id in "$@"; do case "$id" in [0-9]*) printf '{"Id":"%s","Mounts":[]}\\n' "$id";; esac; done
fi
`;
  fs.writeFileSync(path.join(bin, "docker"), script, { mode: 0o700 });
  const previous = process.env.PATH; process.env.PATH = bin + path.delimiter + (previous ?? "");
  try { expect(await attemptReferencesClear(directory, directory, { ownNamespace: null, processes: [] })).toBeTrue(); }
  finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});

test("the shared container rule: an ancestor mounted at its own path holds nothing, a mounted root, a subtree, an alias or an unknown destination holds", () => {
  const home = "/srv/fixture-home", root = `${home}/state/scratch/llv-stage-abcdef`;
  const hold = (...mounts: Array<{ source: string; destination: string | null }>) => containerMountHold([root], mounts);
  expect(hold()).toBeNull();
  expect(hold({ source: home, destination: home }, { source: "/", destination: "/" })).toBeNull();
  expect(hold({ source: root, destination: "/data" })).toBe("container_mount_reference");
  expect(hold({ source: `${root}/cache`, destination: `${root}/cache` })).toBe("container_mount_reference");
  expect(hold({ source: home, destination: "/workspace" })).toBe("container_mount_reference");
  expect(hold({ source: home, destination: null })).toBe("container_mount_reference");
  expect(hold({ source: "/srv/other", destination: "/srv/other" })).toBeNull();
  expect(containerMountHold([root], null)).toBe("container_inventory_unknown");
});

test.skipIf(process.platform !== "linux")("a container bind through a physical parent alias retains scratch", async () => {
  const parent = root(), directory = path.join(parent, "actual/llv-stage-mounted");
  fs.mkdirSync(directory, { recursive: true });
  fs.symlinkSync(path.dirname(directory), path.join(parent, "alias"), "dir");
  const alias = path.join(parent, "alias", path.basename(directory));
  const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "docker"), `#!${process.execPath}\nif (process.argv[2] === "ps") console.log("111111111111"); else console.log(${JSON.stringify(JSON.stringify({ Id: "111111111111", Mounts: [{ Type: "bind", Source: directory }] }))});\n`, { mode: 0o700 });
  const previous = process.env.PATH; process.env.PATH = bin + path.delimiter + (previous ?? "");
  const reasons: string[] = [];
  try {
    expect(await attemptReferencesClear(alias, alias, { ownNamespace: null, processes: [] },
      undefined, undefined, reason => reasons.push(reason))).toBeFalse();
    expect(reasons).toEqual(["container_mount_reference"]);
  }
  finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});


test.each(["cache/uv/sdists-v9", "uv-cache/sdists-v9", "uvcache/sdists-v9/nested"])("real uv layout %s is disposable", async layout => {
  const directory = root(), marker = path.join(directory, layout, ".git");
  fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, "");
  expect(await inspectAttemptTree(directory)).toBeTrue();
  fs.writeFileSync(marker, "unknown");
  expect(await inspectAttemptTree(directory)).toBeFalse();
});

test("fixture Git checkouts contained in the attempt remain protected", async () => {
  const directory = root(), repo = path.join(directory, "repo"), wt = path.join(directory, "wt");
  fs.mkdirSync(repo);
  await exec("git", ["init", "-q", repo]);
  await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", `user.email=${["noreply", "example.invalid"].join("@")}`, "commit", "--allow-empty", "-qm", "fixture"]);
  await exec("git", ["-C", repo, "worktree", "add", "--detach", wt]);
  expect(await inspectAttemptTree(directory)).toBeFalse();
  const external = root();
  await exec("git", ["-C", repo, "worktree", "add", "--detach", path.join(external, "outside")]);
  expect(await inspectAttemptTree(directory)).toBeFalse();
  expect(await inspectAttemptTree(wt)).toBeFalse();
});

test.each([".git", "project/.git", ".delegatus-keep"])("unknown marker %s is retained", async marker => {
  const directory = root(), file = path.join(directory, marker);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (path.basename(file) === KEEP_MARKER) plantKeepMarker(file, "");
  else if (path.basename(file) === ".git") {
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, "config"), "unknown checkout");
  } else fs.writeFileSync(file, "");
  expect(await inspectAttemptTree(directory)).toBeFalse();
});


test.skipIf(process.env.LLV_ATTEMPT_TEMP_DOCKER_TEST !== "1" || process.getuid?.() === 0).each(["uv", "internal", "missing", "external", "unknown", "pin"])("private container marker classifier preserves its boundary (%s)", async kind => {
  const directory = root(), privateRoot = path.join(directory, "private");
  fs.mkdirSync(privateRoot);
  const image = await attemptTempUtilityImage();
  const docker = (script: string) => exec("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0",
    "--mount", `type=bind,source=${directory},target=/attempt`, "--entrypoint", "/bin/sh", image, "-c", script], { timeout: 15_000 });
  cleanups.push(async () => { await docker("find /attempt -depth -mindepth 1 -delete"); });
  if (kind === "uv") {
    const cache = path.join(privateRoot, "cache/uv/sdists-v9"); fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, ".git"), "");
  } else if (kind === "pin") plantKeepMarker(path.join(privateRoot, ".delegatus-keep"), "keep");
  else if (kind === "internal") {
    const metadata = path.join(privateRoot, "metadata"); fs.mkdirSync(metadata);
    fs.writeFileSync(path.join(privateRoot, ".git"), `gitdir: ${metadata}\n`);
  } else fs.writeFileSync(path.join(privateRoot, ".git"), kind === "unknown" ? "unknown" : `gitdir: ${kind === "missing" ? path.join(privateRoot, "absent") : root()}\n`);
  await docker("chown -R 12345:12345 /attempt/private; chmod 700 /attempt/private");
  expect(() => fs.readdirSync(privateRoot)).toThrow();
  expect(await inspectAttemptTree(directory)).toBe(kind === "uv" || kind === "internal");
}, 60_000);


test.skipIf(process.platform !== "linux")("a closed lane's checkout link stops holding scratch when its real consumer exits", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-dead-consumer");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "keep");
  const repository = path.join(parent, "checkout"); fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  fs.symlinkSync(directory, path.join(repository, "dependency"), "dir");
  const store = new AttemptTempStore(path.join(parent, "owners.sqlite"));
  store.register({ directory, pipelineId: "closed-lane", launchId: "fixture", retainUntilClose: false, createdAt: 1 });
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--hold"], {
    cwd: repository, env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  let now = 1000;
  // Read only this fixture's PID. The shared machine's process inventory is
  // outside this test's observations and cannot affect its removal result.
  const scan = () => {
    let cwd: string | undefined;
    try { cwd = fs.readlinkSync(`/proc/${child.pid}/cwd`); } catch { /* Exited consumer. */ }
    return { ownNamespace: null, processes: cwd ? [{ pid: child.pid, namespace: null, stamped: false, cwd, paths: [cwd] }] : [] };
  };
  const sweep = () => sweepAttemptTemps(store, { now: () => now, state: async () => "closed", scan,
    references: (original, current, observed) => attemptReferencesClear(original, current, observed, async () => true) });
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read(); reader.releaseLock();
    expect(new TextDecoder().decode(ready.value)).toBe("ready\n");
    expect(await sweep()).toMatchObject({ removed: 0, liveHeld: 1, errors: 0 });
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    child.stdin.end(); expect(await child.exited).toBe(0);
    now += 60001;
    expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.lstatSync(path.join(repository, "dependency")).isSymbolicLink()).toBeTrue();
  } finally {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await child.exited; store.close();
  }
});

test("a write beside a process cwd outside every checkout leaves the fence standing; a new checkout marker fells it", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-busy-ancestor"); fs.mkdirSync(directory);
  // A cwd under a directory that other work writes all the time, such as a
  // state directory or a temp root, with no checkout above it.
  const busy = path.join(parent, "busy"), cwd = path.join(busy, "holder"); fs.mkdirSync(cwd, { recursive: true });
  const inventory = new RepositoryLinkInventory();
  const scan = { ownNamespace: null, processes: [{ pid: 51, namespace: null, stamped: false, cwd, paths: [cwd] }] };
  expect(await attemptReferencesClear(directory, directory, scan, async () => true, inventory)).toBeTrue();
  await new Promise(resolve => setTimeout(resolve, 25));
  fs.writeFileSync(path.join(busy, "journal"), "entry");
  fs.writeFileSync(path.join(cwd, "scratch"), "entry");
  expect(inventory.unchangedAll()).toBeTrue();
  // The same cwd becoming a checkout is the change the fence exists for.
  fs.mkdirSync(path.join(busy, ".git"));
  expect(inventory.unchangedAll()).toBeFalse();
});

const holder = (pid: number, cwd: string) => ({ ownNamespace: null, processes: [{ pid, namespace: null, stamped: false, cwd, paths: [cwd] }] });
const pause = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

test("a directory above a process cwd that is removed and made again fells the fence", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-replaced-ancestor"); fs.mkdirSync(directory);
  const busy = path.join(parent, "busy"), cwd = path.join(busy, "holder"); fs.mkdirSync(cwd, { recursive: true });
  const inventory = new RepositoryLinkInventory();
  expect(await attemptReferencesClear(directory, directory, holder(52, cwd), async () => true, inventory)).toBeTrue();
  await pause();
  // The file system may hand both inode numbers back to the new directories.
  fs.rmSync(busy, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
  expect(inventory.unchangedAll()).toBeFalse();
});

test("a checkout marker that disappears fells the fence", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-lost-marker"); fs.mkdirSync(directory);
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "work");
  fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(path.join(repository, ".git"), "gitdir: /elsewhere\n");
  const inventory = new RepositoryLinkInventory();
  expect(await attemptReferencesClear(directory, directory, holder(53, cwd), async () => true, inventory)).toBeTrue();
  await pause();
  fs.rmSync(path.join(repository, ".git"));
  expect(inventory.unchangedAll()).toBeFalse();
});

test("a marker file replaced by a directory, or rewritten in place, fells the fence", async () => {
  for (const change of ["directory", "rewrite"] as const) {
    const parent = root(), directory = path.join(parent, "llv-stage-changed-marker"); fs.mkdirSync(directory);
    const repository = path.join(parent, "checkout"), marker = path.join(repository, ".git");
    fs.mkdirSync(repository); fs.writeFileSync(marker, "gitdir: /elsewhere/one\n");
    const inventory = new RepositoryLinkInventory();
    expect(await attemptReferencesClear(directory, directory, holder(54, repository), async () => true, inventory)).toBeTrue();
    await pause();
    if (change === "directory") { fs.rmSync(marker); fs.mkdirSync(marker); }
    else fs.writeFileSync(marker, "gitdir: /elsewhere/another/place\n");
    expect(inventory.unchangedAll()).toBeFalse();
  }
});

test("an entry made in a checkout directory above a process cwd fells the fence", async () => {
  const parent = root(), directory = path.join(parent, "llv-stage-checkout-write"); fs.mkdirSync(directory);
  const repository = path.join(parent, "checkout"), cwd = path.join(repository, "a/b");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
  const inventory = new RepositoryLinkInventory();
  expect(await attemptReferencesClear(directory, directory, holder(55, cwd), async () => true, inventory)).toBeTrue();
  await pause();
  fs.writeFileSync(path.join(repository, "a/late"), "entry");
  expect(inventory.unchangedAll()).toBeFalse();
});

test("the vanished cwd of any process, exited or live, names no checkout", async () => {
  const parent = root(), first = path.join(parent, "llv-stage-first"), later = path.join(parent, "llv-stage-later");
  fs.mkdirSync(first); fs.mkdirSync(later);
  const gone = path.join(parent, "short-lived"), stays = path.join(parent, "stays"); fs.mkdirSync(gone); fs.mkdirSync(stays);
  const inventory = new RepositoryLinkInventory();
  expect(await attemptReferencesClear(first, first, holder(56, gone), async () => true, inventory)).toBeTrue();
  fs.rmdirSync(gone);
  expect(inventory.unchangedAll()).toBeFalse();
  // The next root's scan no longer lists the process that held the cwd.
  expect(await attemptReferencesClear(later, later, holder(57, stays), async () => true, inventory)).toBeTrue();
  expect(inventory.unchangedAll()).toBeTrue();
  // A process the scan still lists, whose cwd no longer exists, names no checkout either.
  expect(await attemptReferencesClear(later, later, holder(56, gone), async () => true, inventory)).toBeTrue();
});

test.skipIf(process.platform !== "linux")("a foreign private subtree in a process checkout isolates only proven negatives", async () => {
  const parent = root(), repo = path.join(parent, "checkout"), privateDir = path.join(repo, "data");
  const clear = path.join(parent, "clear"), held = path.join(parent, "held");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true }); fs.mkdirSync(privateDir, { mode: 0o700 });
  fs.mkdirSync(clear); fs.mkdirSync(held); fs.symlinkSync(held, path.join(repo, "dependency"));
  const proc = { pid: 41, procDirectory: "/proc/41", namespace: "fixture", cwd: repo, paths: [repo], stamped: false };
  const scan = { ownNamespace: "fixture", processes: [proc] };
  const retained: RetainedCheckoutReads = new Map();
  const inventory = new RepositoryLinkInventory({ verifyPrivateBoundaries: true, retained });
  const denied = () => Object.assign(new Error("fixture private"), { code: "EACCES" });
  const reads = fs.promises as unknown as { readdir: (target: string, options: { withFileTypes: true }) => Promise<fs.Dirent[]> };
  const readdir = reads.readdir.bind(reads), access = fs.accessSync.bind(fs), read = fs.readFileSync.bind(fs);
  const permissions = spyOn(process, "getuid").mockReturnValue(512);
  let groupSearch = false, extraGroup = false;
  const stat = reportedStats((file, st) => {
    if (file !== privateDir) return;
    st.uid = 513;
    st.gid = process.getgid!() + 1;
    if (groupSearch) st.mode |= 0o010;
  });
  let searchable = false, privileged = false;
  const listing = spyOn(reads, "readdir").mockImplementation(async (file, options) => {
    if (file === privateDir) throw denied();
    return readdir(file, options);
  });
  const search = spyOn(fs, "accessSync").mockImplementation((file, mode) => {
    if (file === privateDir && !searchable) throw denied();
    return access(file, mode);
  });
  const group = process.getgid!();
  const status = spyOn(fs, "readFileSync").mockImplementation(((file: string, encoding: BufferEncoding) =>
    file === "/proc/41/status" ? `Uid: 512 512 512 512\nGid: ${Array(4).fill(group).join(" ")}\nGroups: ${group}${extraGroup ? " 4294967294" : ""}\nCapEff: ${privileged ? "2" : "0"}\n`
      : read(file, encoding)) as typeof fs.readFileSync);
  try {
    const observe = (target: string) => attemptReferencesClear(target, target, scan, async () => true, inventory);
    expect(await observe(held)).toBeFalse();
    expect(await observe(clear)).toBeTrue();
    expect(inventory.unchangedAll(scan)).toBeTrue();
    const gone = path.join(parent, "gone"), previous = process.cwd();
    fs.mkdirSync(gone);
    try {
      process.chdir(gone);
      fs.rmdirSync(gone);
      const cwd = fs.readlinkSync("/proc/self/cwd");
      expect(cwd.endsWith(" (deleted)")).toBeTrue();
      const other = { ...proc, pid: process.pid, procDirectory: "/proc/" + process.pid, cwd, paths: [cwd] };
      const mixed = { ...scan, processes: [proc, other] };
      expect(await attemptReferencesClear(clear, clear, mixed, async () => true, inventory)).toBeTrue();
      expect(inventory.unchangedAll(mixed)).toBeTrue();
      other.paths.push(clear);
      expect(await attemptReferencesClear(clear, clear, mixed, async () => true, inventory)).toBeFalse();
      other.paths.pop();
      other.cwd = gone + "-other (deleted)";
      expect(inventory.unchangedAll(mixed)).toBeFalse();
      other.cwd = cwd;
      process.chdir(previous);
      expect(inventory.unchangedAll(mixed)).toBeFalse();
    } finally { process.chdir(previous); }
    expect(retained.size).toBe(0);
    expect(inventory.walks).toEqual([repo]);
    privileged = true;
    expect(inventory.unchangedAll(scan)).toBeFalse();
    await expect(observe(clear)).rejects.toMatchObject({ code: "EACCES" });
    privileged = false;
    proc.paths.push(privateDir);
    expect(inventory.unchangedAll(scan)).toBeFalse();
    proc.paths.pop();
    searchable = true;
    expect(inventory.unchangedAll(scan)).toBeFalse();
    await expect(observe(clear)).rejects.toMatchObject({ code: "EACCES" });
    searchable = false;
    expect(await observe(clear)).toBeTrue();
    groupSearch = true;
    expect(await observe(clear)).toBeTrue();
    extraGroup = true;
    expect(inventory.unchangedAll(scan)).toBeFalse();
    await expect(observe(clear)).rejects.toMatchObject({ code: "EACCES" });
    extraGroup = false;
    await expect(repositoryReferencesAttemptTemp(repo, clear, clear, inventory)).rejects.toMatchObject({ code: "EACCES" });
  } finally { status.mockRestore(); search.mockRestore(); listing.mockRestore(); stat.mockRestore(); permissions.mockRestore(); }
});

test.skipIf(process.platform !== "linux")("shared checkout proof accepts unrelated file writes and fails on a late link or watch loss", async () => {
  const { attemptMutationCurrent } = await import("./attemptMutationFence");
  const parent = root(), repo = path.join(parent, "checkout"), branch = path.join(repo, "nested");
  fs.mkdirSync(branch, { recursive: true });
  fs.mkdirSync(path.join(repo, ".git"));
  const file = path.join(parent, "log");
  fs.writeFileSync(file, "");
  fs.symlinkSync(file, path.join(repo, "alias"));
  const inventory = new RepositoryLinkInventory({ shareWatches: true });
  try {
    await inventory.targets(repo);
    const fence = (write: () => void) => attemptMutationCurrent(inventory.mutationDirectories(), () => {
      const current = inventory.unchangedAll();
      write();
      return current;
    }, 5000, undefined, inventory.queues);
    expect(inventory.queues).toHaveLength(1);
    expect(fence(() => fs.appendFileSync(file, "noise"))).toBeTrue();
    expect(fence(() => fs.symlinkSync(parent, path.join(branch, "late")))).toBeFalse();
    expect(await inventory.targets(repo)).toContain(parent);
    expect(fence(() => fs.renameSync(branch, branch + "-old"))).toBeFalse();
  } finally { inventory.close(); }
  expect(inventory.queues).toHaveLength(0);
});

test.skipIf(process.platform !== "linux")("an exited holder releases stale directory watches but never a direct checkout", async () => {
  const { attemptMutationCurrent } = await import("./attemptMutationFence");
  for (const direct of [false, true]) {
    const repo = path.join(root(), "gone");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const inventory = new RepositoryLinkInventory();
    inventory.repositoryOf(repo, [2147483646]);
    await inventory.targets(repo, !direct);
    fs.rmSync(repo, { recursive: true });
    expect(attemptMutationCurrent(inventory.mutationDirectories(), () => inventory.unchangedAll())).toBe(!direct);
  }
});

test.skipIf(process.platform !== "linux")("partial proc data holds until an exit is confirmed in the same readable procfs", () => {
  const proc = root(), pid = path.join(proc, "42");
  for (const name of ["self", "42"]) {
    fs.mkdirSync(path.join(proc, name, "ns"), { recursive: true });
    fs.writeFileSync(path.join(proc, name, "ns/mnt"), "");
  }
  fs.unlinkSync(path.join(pid, "ns/mnt"));
  fs.symlinkSync("mnt:[1]", path.join(pid, "ns/mnt"));
  const scan = scanProcesses(proc);
  expect(attemptProcessScanComplete(scan, proc)).toBeFalse();
  fs.rmSync(pid, { recursive: true });
  expect(attemptProcessScanComplete(scan, proc)).toBeTrue();
  fs.mkdirSync(pid);
  expect(attemptProcessScanComplete(scan, proc)).toBeFalse();
});
