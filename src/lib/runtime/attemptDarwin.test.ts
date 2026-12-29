import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { runCleanerSweep } from "@/lib/cleaner/diskSweep";
import { createCleanerJournal, diskCleanerStateFile } from "@/lib/cleaner/diskJournal";
import { savePipelines } from "@/lib/pipelines/store";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { attemptTempJournalPath, readAttemptTempTrash, type ProcessScan } from "@/lib/tempSweep";
import { plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";
import * as filesystem from "./attemptTempFilesystem";
import { checkBusyUnlink, restoreDarwinScratch } from "./attemptDarwinRemoval";
import { attemptReferencesClear } from "./attemptTempFilesystem";
import { attemptMutationCurrent, attemptPathWatches } from "./attemptMutationFence";
import { darwinAttemptScan, darwinOwners, darwinTreeIdle } from "./attemptDarwinScan";
import { attemptScratchAuthority, recordingAttemptTempState } from "./attemptTempProduction";
import { AttemptTempStore, sweepAttemptTemps, type AttemptTempSweepOptions } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";

const mac = process.platform === "darwin";
const now = () => Date.UTC(2032, 1, 1);
const cleanup: Array<() => void> = [];
afterEach(() => { removeKeepMarkers(); for (const end of cleanup.splice(0).reverse()) end(); });

function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "scratch-owners-"));
  const cwd = process.cwd();
  const env = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CLEANER: process.env.LLV_CLEANER, PORT: process.env.PORT };
  cleanup.push(() => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { force: true, recursive: true });
  });
  const state = process.env.LLV_STATE_DIR = path.join(root, "state");
  // Authority checks open a process-wide registry bound to this state root.
  cleanup.push(closeAgentRegistryForTests);
  delete process.env.PORT;
  process.env.LLV_CLEANER = "on";
  const lane = finishedLane(root, new Date(now() - 3 * 86400_000).toISOString());
  lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: lane.stages[0]!.effectiveRole,
    launchId: "scratch-launch", conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: lane.closedAt!, completedAt: lane.closedAt!, input: null, activatedBy: null, output: null, verdict: null, error: null });
  savePipelines([lane]);
  const store = new AttemptTempStore();
  cleanup.push(() => store.close());
  const directory = path.join(state, "scratch", "llv-stage-mac001");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const payload = path.join(directory, "payload");
  fs.writeFileSync(payload, Buffer.alloc(8192, 3));
  store.register({ directory, pipelineId: lane.id, launchId: "scratch-launch", retainUntilClose: false, createdAt: now() - 4 * 86400_000 });
  store.release(directory);
  store.measure(directory, 8192, now());
  store.retainRoot(directory, now() - 86400_000);
  const authority: NonNullable<AttemptTempSweepOptions["authority"]> = (owner, inventory) => attemptScratchAuthority(owner, inventory, now);
  const ordinary = (scan: AttemptTempSweepOptions["scan"]) => sweepAttemptTemps(store, {
    ...(!mac ? { references: (original: string, current: string, observed: ProcessScan) =>
      attemptReferencesClear(original, current, observed, async () => true) } : {}),
    scan, now, scheduledOnly: true, requireExpired: true, authority, state: recordingAttemptTempState(store, authority),
    availableBytes: () => 1e12, totalBytes: () => 2e12, mode: "on",
  });
  const id = "a".repeat(36);
  const cleaner = (scan: AttemptTempSweepOptions["scan"]) => {
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now(), project: lane.project, mode: "on", episode: null, before: [] });
    return runCleanerSweep({ id, class: "attempt-temp", after: "" }, { now, scan, ...(!mac ? { containerReferences: async () => true } : {}) });
  };
  return { root, directory, payload, ordinary, cleaner };
}

const record = (...fields: string[]) => fields.join("\0") + "\0\n";
const census = new Map([[process.pid, ["program"]]]);
const valid = record("p" + process.pid) + record("fcwd", "tDIR", "D0x1", "i22", "n/") + record("ftxt", "tREG", "D0x1", "i23", "n/program");

test("scratch guarded unlink requires rejection while open and success after close", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-probe-"));
  cleanup.push(() => fs.rmdirSync(parent));
  expect(() => checkBusyUnlink(parent, () => 0)).toThrow("permits unlink");
  expect(() => checkBusyUnlink(parent, () => -1)).toThrow("guarded unlink unavailable");
  let first = true;
  checkBusyUnlink(parent, file => {
    if (first) { first = false; return -1; }
    fs.unlinkSync(file);
    return 0;
  });
  expect(fs.readdirSync(parent)).toEqual([]);
});

test("scratch owner proof rejects truncated, missing and refused owners", () => {
  for (const data of ["", valid.slice(0, -1), valid.split("ftxt")[0]!, valid + record("f4", "tREG", "n/payload"),
    valid + record("f5", "nFD info error: Operation not permitted"), valid + record("f6", "nno more information"),
    valid + record("f7", "n(revoked)"), valid + record("f8", "tFIFO", "n/payload")])
    expect(darwinOwners(data, census, [], () => false).unverified).toBeTrue();
  const owners = new Map(census);
  const missing = process.pid + 1;
  owners.set(missing, ["missing"]);
  expect(darwinOwners(valid, owners, [], () => false).unverified).toBeTrue();
  expect(darwinOwners(valid, owners, [], pid => pid === missing).unverified).toBeUndefined();
  const directory = record("f4", "tDIR", "D0x1", "i24", "n/checkout/private/subdir");
  expect(darwinOwners(valid + directory, census, ["/scratch"], () => false).processes[0]?.paths)
    .toContain("/checkout/private/subdir");
});

test.skipIf(process.platform === "win32")("scratch named pipe without a device matches its inode even through a hardlink", () => {
  const f = fixture(), pipe = path.join(f.directory, "pipe"), alias = path.join(f.root, "alias");
  expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
  fs.linkSync(pipe, alias);
  const inode = fs.statSync(pipe, { bigint: true }).ino;
  const scan = (id: bigint, file: string) => darwinOwners(valid + record("f3", "tFIFO", "i" + id, "n" + file),
    census, [f.directory], () => false);
  expect(darwinTreeIdle(f.directory, scan(inode + BigInt(1), "/outside"))).toBeTrue();
  for (const file of [pipe, alias]) expect(darwinTreeIdle(f.directory, scan(inode, file))).toBeFalse();
});

test("scratch owner proof matches an external hardlink by device and inode", () => {
  const f = fixture();
  const st = fs.statSync(f.payload, { bigint: true });
  const scan = darwinOwners(valid + record("f4", "tREG", "D0x" + st.dev.toString(16), "i" + st.ino, "n/outside"), census, [f.directory], () => false);
  expect(darwinTreeIdle(f.directory, scan)).toBeFalse();
  expect(darwinTreeIdle(f.directory, darwinOwners(valid, census, [], () => false))).toBeTrue();
});

test.each(["ordinary", "cleaner"] as const)("scratch %s reports kept bytes and the failed owner check", async route => {
  const f = fixture(), scan = () => darwinOwners("", census, [], () => false);
  const result = await f[route](scan);
  const rows = "kept" in result ? result.kept : result.outcomes;
  expect(rows.some(row => row.bytes > 0 && row.reason.includes("incomplete listing")), JSON.stringify(rows)).toBeTrue();
  expect(fs.existsSync(f.payload)).toBeTrue();
});

test.skipIf(!mac)("scratch vnode fence catches late pins, hardlink writes, absent names and authority changes", () => {
  const f = fixture(), alias = path.join(f.root, "alias");
  fs.linkSync(f.payload, alias);
  expect(attemptMutationCurrent([f.directory], () => true)).toBeTrue();
  expect(attemptMutationCurrent([f.directory], () => {
    const pin = path.join(f.directory, ".delegatus-keep");
    plantKeepMarker(pin, "keep"); fs.unlinkSync(pin); return true;
  })).toBeFalse();
  expect(attemptMutationCurrent([{ file: f.payload }], () => { fs.appendFileSync(alias, "change"); return true; })).toBeFalse();
  const missing = path.join(f.root, "new");
  expect(attemptMutationCurrent(attemptPathWatches([missing]), () => { fs.mkdirSync(missing); return true; })).toBeFalse();
  expect(() => attemptMutationCurrent([f.directory], () => true, 5000, () => false)).toThrow("authority changed");
  expect(() => attemptMutationCurrent([f.directory], () => true, 0)).toThrow("budget");
  expect(() => attemptMutationCurrent([alias + "-absent"], () => true)).toThrow("watch unavailable");
});

function nativeScan(root: string, pids: number[] = []) {
  process.chdir(root);
  return (directories: readonly string[]) => darwinAttemptScan(directories, pids);
}

for (const route of ["ordinary", "cleaner"] as const) {
  test(`scratch ${route} accounts for a refused vnode among complete cwd and text rows`, async () => {
    const f = fixture();
    const result = await f[route](() => darwinOwners(valid + record("f3", "nno more information"), census, [], () => false));
    const rows = "kept" in result ? result.kept : result.outcomes;
    expect(rows.some(row => row.bytes > 0 && row.reason.includes("lsof refused")), JSON.stringify(rows)).toBeTrue();
    expect(fs.existsSync(f.payload)).toBeTrue();
  });

  test.skipIf(process.platform === "win32")(`scratch ${route} names an inventory timeout only at final native dispatch`, async () => {
    const f = fixture(), read = mac ? nativeScan(f.root) : () => ({ ownNamespace: null, processes: [] });
    const remove = filesystem.removeAttemptTree;
    let final = false, injected = 0;
    const hook = spyOn(filesystem, "removeAttemptTree").mockImplementation(async (...args) => {
      const guard = args[4]!;
      let calls = 0;
      args[4] = () => {
        final = ++calls === 3;
        try { return guard(); } finally { final = false; }
      };
      return remove(...args);
    });
    try {
      const result = await f[route](directories => {
        if (!final) return read(directories);
        injected++;
        return { ownNamespace: null, processes: [], unverified: true, reason: "macOS process inventory unavailable (lsof failed or timed out)" };
      });
      const rows = "kept" in result ? result.kept : result.outcomes;
      expect(injected, JSON.stringify(rows)).toBe(1);
      expect(rows.some(row => row.bytes > 0 && row.reason.includes("lsof failed or timed out")), JSON.stringify(rows)).toBeTrue();
      expect(fs.existsSync(f.payload)).toBeTrue();
    } finally { hook.mockRestore(); }
  }, 60000);

  test.skipIf(!mac)(`scratch ${route} vetoes a read-only open after the final snapshot`, async () => {
    const f = fixture(), read = nativeScan(f.root);
    const remove = filesystem.removeAttemptTree;
    let fd: number | undefined;
    const hook = spyOn(filesystem, "removeAttemptTree").mockImplementation(async (...args) => {
      const settings = args[8]!, before = settings.beforeRemoval;
      settings.beforeRemoval = () => {
        before?.();
        fd = fs.openSync(path.join(args[0], "payload"), "r");
      };
      return remove(...args);
    });
    try {
      const report = await f[route](read);
      expect(fd, JSON.stringify(report)).toBeDefined();
      expect(report.removed).toBe(0);
      expect(fs.statSync(f.payload).ino).toBe(fs.fstatSync(fd!).ino);
      expect(fs.existsSync(attemptTempJournalPath(f.directory))).toBeFalse();
    } finally { hook.mockRestore(); if (fd !== undefined) fs.closeSync(fd); }
  }, 60000);

  test.skipIf(!mac)(`scratch ${route} covers a privileged holder outside the login census`, async () => {
    const f = fixture(), read = nativeScan(f.root);
    const child = spawn("/usr/bin/sudo", ["-n", "/bin/sh", "-c",
      'exec 3<"$1" || exit 1; /usr/bin/id -u; read done', "fixture", f.payload], { stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    try {
      const ready = await Promise.race([once(child.stdout, "data"), closed]);
      expect(String(ready[0]).trim()).toBe("0");
      const report = await f[route](read);
      const rows = "kept" in report ? report.kept : report.outcomes;
      expect(report.removed).toBe(0);
      expect(rows.some(row => row.bytes > 0 && row.reason.includes("vnode in use")), JSON.stringify(rows)).toBeTrue();
      expect(fs.existsSync(f.payload)).toBeTrue();
    } finally { child.stdin.end("done\n"); await closed; }
  }, 60000);

  const descriptorCase = `scratch ${route} fits a 300-directory checkout under a 256 descriptor limit`;
  test.skipIf(!mac)(descriptorCase, async () => {
    // RLIMIT_NOFILE covers the whole process. Give each route the same
    // starting budget regardless of the fixtures that ran before it.
    if (process.env.LLV_DARWIN_DESCRIPTOR_CASE !== route) {
      const child = spawnSync(process.execPath, ["test", import.meta.path, "--test-name-pattern", `^${descriptorCase}$`], {
        env: { ...process.env, LLV_DARWIN_DESCRIPTOR_CASE: route }, encoding: "utf8", timeout: 65_000,
      });
      if (child.error) throw child.error;
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toContain(descriptorCase);
      return;
    }
    const f = fixture(), repo = path.join(f.root, "checkout");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const dirs = Array.from({ length: 300 }, (_, n) => path.join(repo, String(n)));
    for (const directory of dirs) fs.mkdirSync(directory);
    const { dlopen, ptr } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      getrlimit: { args: ["i32", "ptr"], returns: "i32" }, setrlimit: { args: ["i32", "ptr"], returns: "i32" },
    });
    // Enter the fixture before limiting descriptors. The scan and mutation
    // fence both run under the limit.
    const scan = nativeScan(repo);
    const saved = Buffer.alloc(16);
    expect(lib.symbols.getrlimit(8, ptr(saved))).toBe(0);
    const limited = Buffer.from(saved);
    limited.writeBigUInt64LE(BigInt(256));
    try {
      expect(lib.symbols.setrlimit(8, ptr(limited))).toBe(0);
      const report = await f[route](scan);
      expect(report.removed, JSON.stringify(report)).toBe(1);
      expect(attemptMutationCurrent(dirs.map(directory => ({ directory, content: false })), () => {
        fs.symlinkSync(f.directory, path.join(dirs[299]!, "late"));
        return true;
      })).toBeFalse();
    } finally { lib.symbols.setrlimit(8, ptr(saved)); lib.close(); }
    // A filter matching no test must not count as a successful child.
    console.log(descriptorCase);
  }, process.env.LLV_DARWIN_DESCRIPTOR_CASE === route ? 60_000 : 70_000);

  test.skipIf(process.platform === "win32")(`scratch ${route} deletes quiet scratch and leaves the target of an outgoing symlink`, async () => {
    const f = fixture(), external = path.join(f.root, "outside");
    fs.mkdirSync(external); fs.writeFileSync(path.join(external, "item"), "external");
    fs.symlinkSync(external, path.join(f.directory, "link"));
    const report = await f[route](mac ? nativeScan(f.root) : () => ({ ownNamespace: null, processes: [] }));
    expect(report.removed, JSON.stringify(report)).toBe(1);
    expect(fs.existsSync(f.directory)).toBeFalse();
    expect(fs.readFileSync(path.join(external, "item"), "utf8")).toBe("external");
  }, 60000);

  test.skipIf(!mac).each(["cwd", "file", "program", "late file"])(`scratch ${route} preserves a live %s`, async kind => {
    const f = fixture();
    const program = kind === "program" ? path.join(f.directory, "reader") : "/bin/cat";
    if (kind === "program") { fs.copyFileSync("/bin/cat", program); fs.chmodSync(program, 0o700); }
    const child = spawn(program, [], { cwd: kind === "cwd" ? f.directory : f.root, stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    let fd: number | undefined;
    try {
      child.stdin.write("ready\n");
      await once(child.stdout, "data");
      const read = nativeScan(f.root, [child.pid!]);
      let sawHolder = false;
      const scan = (directories: readonly string[]) => {
        if (fd === undefined && (kind === "file" || kind === "late file" && !fs.existsSync(f.directory)))
          fd = fs.openSync(path.join(directories.at(-1)!, "payload"), "r");
        const observation = read(directories);
        expect(observation.unverified, observation.reason).toBeUndefined();
        sawHolder ||= observation.processes.some(proc => proc.paths.some(file =>
          file === directories.at(-1) || file.startsWith(directories.at(-1)! + "/")));
        if (kind === "program") for (const proc of observation.processes) proc.references = [];
        return observation;
      };
      const report = await f[route](scan);
      expect(report.removed, JSON.stringify(report)).toBe(0);
      expect(sawHolder, JSON.stringify(report)).toBeTrue();
      if (kind.endsWith("file")) expect(fd).toBeDefined();
      expect(fs.existsSync(f.payload)).toBeTrue();
      expect(fs.existsSync(attemptTempJournalPath(f.directory))).toBeFalse();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      child.stdin.end(); await closed;
    }
  }, 60000);
}

test.skipIf(process.platform === "win32")("scratch crash after journaled rename rechecks a live file and restores the original inode", async () => {
  const f = fixture();
  const before = fs.lstatSync(f.directory);
  const child = spawnSync(process.execPath, ["-e", `
    const { removeTreeViaTrash, attemptTempJournalPath } = await import("./src/lib/tempSweep");
    const directory = process.argv[1];
    await removeTreeViaTrash(directory, { journal: attemptTempJournalPath(directory), disposable: true, held() { process.exit(83); } });
  `, f.directory], { timeout: 15000 });
  expect(child.status, String(child.stderr)).toBe(83);
  const journal = attemptTempJournalPath(f.directory);
  const intent = readAttemptTempTrash(journal, path.dirname(f.directory))!;
  expect(intent.identity).toBe(before.dev + ":" + before.ino);
  const file = path.join(intent.trash, "payload");
  const fd = fs.openSync(file, "r");
  try {
    const scan = mac ? nativeScan(f.root) : (): ProcessScan => ({
      ownNamespace: null, processes: [{ pid: process.pid, paths: [file], namespace: null, stamped: false }],
    });
    const report = await f.ordinary(scan);
    expect(report.removed).toBe(0);
    expect(fs.existsSync(journal), JSON.stringify(report)).toBeFalse();
    expect(fs.statSync(f.directory).ino).toBe(before.ino);
    expect(fs.statSync(f.payload).ino).toBe(fs.fstatSync(fd).ino);
  } finally { fs.closeSync(fd); }
}, 60000);


test.skipIf(!mac)("scratch interrupted native claim reassembles nested inodes before replay", () => {
  const f = fixture(), nested = path.join(f.directory, "sub");
  fs.mkdirSync(nested);
  const file = path.join(nested, "nested-payload");
  fs.writeFileSync(file, "held");
  const inode = fs.statSync(file).ino;
  const child = spawnSync(process.execPath, ["-e", `
    const { removeDarwinScratch } = await import("./src/lib/runtime/attemptDarwinRemoval");
    const fs = require("node:fs"), directory = process.argv[1], stat = fs.lstatSync(directory);
    const chmod = fs.fchmodSync;
    fs.fchmodSync = (fd, mode) => { chmod(fd, mode); process.exit(83); };
    removeDarwinScratch(directory, stat.dev + ":" + stat.ino, () => process.exit(84));
  `, f.directory], { timeout: 15000 });
  expect(child.status, String(child.stderr)).toBe(83);
  const parent = path.dirname(f.directory);
  const claim = path.join(parent, fs.readdirSync(parent).find(name => name.startsWith(".delegatus-trash-claim-") && !name.endsWith(".guard"))!);
  restoreDarwinScratch(claim);
  expect(fs.statSync(path.join(claim, "sub", "nested-payload")).ino).toBe(inode);
  expect(fs.existsSync(path.join(claim, "payload"))).toBeTrue();
  expect(fs.existsSync(claim + ".guard")).toBeFalse();
});
