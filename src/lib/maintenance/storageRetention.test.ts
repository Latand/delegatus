import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backupKind, loginSessionSshd, removeStorageTree, retainStorage, STORAGE_RETENTION, type StorageRoots } from "./storageRetention";
import { SWEEP_RSS_CAP_BYTES } from "./limits";
import type { ProcessScan } from "@/lib/tempSweep";

const DAY = 86_400_000;
const NOW = Date.UTC(2035, 0, 20);
const EMPTY: ProcessScan = { ownNamespace: null, processes: [] };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "storage-retention-")));
  roots.push(root);
  const storage: StorageRoots = { backups: path.join(root, "state/backups"), legacyEvidence: [path.join(root, "share/delegatus-evidence")],
    bunCache: path.join(root, "bun/install/cache"), npmCache: path.join(root, "npm/_cacache") };
  for (const directory of [storage.backups, ...storage.legacyEvidence, storage.bunCache!]) fs.mkdirSync(directory, { recursive: true });
  const write = (file: string, age: number, content = "x".repeat(4096)) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    age_(file, age);
    return file;
  };
  const age_ = (file: string, age: number) => { const time = new Date(NOW - age); fs.utimesSync(file, time, time); };
  return { root, storage, file: path.join(root, "state/storage-retention.json"), write, age: age_ };
}

test("a backup's kind is its name up to the first part with a digit", () => {
  expect(backupKind("agent-registry-before-9a284fa2-20261129T125518665148Z.sqlite")).toBe("agent-registry-before");
  expect(backupKind("agent-registry-seat868-20261215.sqlite")).toBe("agent-registry");
  expect(backupKind("tasks.json.bak-20261112")).toBe("tasks-json-bak");
  expect(backupKind("20261112.sqlite")).toBe("other");
});

test("backups keep the newest two of each kind and young copies; the managed rotation is never read", async () => {
  const h = fixture();
  const copies = [1, 9, 10, 30].map(days => h.write(path.join(h.storage.backups, `agent-registry-before-${days}abc-2026.sqlite`), days * DAY));
  const seat = [h.write(path.join(h.storage.backups, "agent-registry-seat868-old.sqlite"), 40 * DAY)];
  const young = [h.write(path.join(h.storage.backups, "loop-profiler-1.json"), 1 * DAY), h.write(path.join(h.storage.backups, "loop-profiler-2.json"), 2 * DAY),
    h.write(path.join(h.storage.backups, "loop-profiler-3.json"), 3 * DAY)];
  const managed = [h.write(path.join(h.storage.backups, "sqlite/state-2026-old.sqlite"), 90 * DAY),
    h.write(path.join(h.storage.backups, "engine-memory/import_1/file.json"), 90 * DAY)];
  const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, deadline: NOW + 10_000, roots: h.storage, scan: () => EMPTY });
  expect(report.state).toBe("complete");
  // Newest two of the four (1 and 9 days) stay; 10 and 30 days are past the bound.
  expect(copies.map(file => fs.existsSync(file))).toEqual([true, true, false, false]);
  // A kind's only copy is its newest, however old.
  expect(fs.existsSync(seat[0]!)).toBeTrue();
  // A third copy younger than seven days stays.
  expect(young.every(file => fs.existsSync(file))).toBeTrue();
  expect(managed.every(file => fs.existsSync(file))).toBeTrue();
  expect(report.classes.backups).toMatchObject({ remove: 2 });
  expect(report.classes.backups.bytes).toBeGreaterThan(0);
  expect(report.items.filter(row => row.action === "remove").map(row => path.basename(row.path)).sort())
    .toEqual(["agent-registry-before-10abc-2026.sqlite", "agent-registry-before-30abc-2026.sqlite"]);
});

test("legacy evidence goes once nothing under it changed for fourteen days; a nested new file keeps it", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence;
  const old = h.write(path.join(evidence!, "old-run/report.md"), 20 * DAY);
  h.age(path.dirname(old), 20 * DAY);
  h.write(path.join(evidence!, "active-run/deep/frame.png"), 2 * DAY);
  h.age(path.join(evidence!, "active-run/deep"), 20 * DAY);
  h.age(path.join(evidence!, "active-run"), 20 * DAY);
  const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY });
  expect(fs.existsSync(path.dirname(old))).toBeFalse();
  expect(fs.existsSync(path.join(evidence!, "active-run/deep/frame.png"))).toBeTrue();
  expect(report.classes["legacy-evidence"]).toMatchObject({ remove: 1, kept: 1 });
  // The report lists what goes and what is held for a reason; a young entry is neither.
  expect(report.items.map(row => row.path)).toEqual([path.dirname(old)]);
});

test("a process inside an expired entry or an open task naming it keeps it at its path", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence;
  for (const name of ["held-by-cwd", "named-in-task-12345", "free"]) { h.write(path.join(evidence!, name, "a.txt"), 30 * DAY); h.age(path.join(evidence!, name), 30 * DAY); }
  const held = path.join(evidence!, "held-by-cwd");
  const scans: string[][] = [];
  // The inventory runs after the move: a process that was inside follows the rename.
  const scan = (directories: string[]): ProcessScan => {
    scans.push(directories);
    const moved = fs.readdirSync(evidence!).find(name => name.includes("held-by-cwd") && name !== "held-by-cwd");
    return { ownNamespace: null, processes: [{ pid: 4242, namespace: null, stamped: false, paths: moved ? [path.join(evidence!, moved, "a.txt")] : [] }] };
  };
  const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan,
    references: target => target.endsWith("named-in-task-12345") });
  expect(scans).toHaveLength(1);
  expect(fs.existsSync(path.join(held, "a.txt"))).toBeTrue();
  expect(fs.existsSync(path.join(evidence!, "named-in-task-12345/a.txt"))).toBeTrue();
  expect(fs.existsSync(path.join(evidence!, "free"))).toBeFalse();
  expect(fs.readdirSync(evidence!).sort()).toEqual(["held-by-cwd", "named-in-task-12345"]);
  expect(report.items).toContainEqual(expect.objectContaining({ path: held, action: "keep", reason: "in-use" }));
  expect(report.items).toContainEqual(expect.objectContaining({ path: path.join(evidence!, "named-in-task-12345"), reason: "open-task" }));
});

test("an inventory that cannot read every process removes nothing and restores every entry", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence;
  for (const name of ["one", "two"]) { h.write(path.join(evidence!, name, "a.txt"), 30 * DAY); h.age(path.join(evidence!, name), 30 * DAY); }
  // An unreadable process that is not a verified user service could be inside any entry.
  const unknown: ProcessScan = { ownNamespace: null, processes: [{ pid: 2 ** 30, namespace: null, stamped: false, paths: [], uninspectable: "custom-daemon" }] };
  for (const scan of [() => ({ ...EMPTY, unverified: true }), () => { throw new Error("proc unreadable"); }, () => unknown]) {
    fs.rmSync(h.file, { force: true });
    const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan });
    expect(fs.readdirSync(evidence!).sort()).toEqual(["one", "two"]);
    expect(report.items.map(row => row.reason)).toEqual(["owners-unreadable", "owners-unreadable"]);
    expect(report.classes["legacy-evidence"].remove).toBe(0);
    // A pass that put everything back did not happen: it is counted and comes back within the hour.
    expect(report).toMatchObject({ state: "deferred", errors: 1, notBefore: NOW + STORAGE_RETENTION.continueAfterMs });
    expect(JSON.parse(fs.readFileSync(h.file, "utf8"))).toMatchObject({ state: "deferred", errors: 1 });
  }
  // The same unreadable process, once recognised as a user service, holds nothing it does not name.
  fs.rmSync(h.file);
  const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => unknown, scanComplete: () => true });
  expect(report.classes["legacy-evidence"].remove).toBe(2);
  expect(fs.readdirSync(evidence!)).toEqual([]);
});

/** A procfs of the given processes, as the kernel writes their files. */
function procfs(root: string, rows: { pid: number; comm: string; cmdline: string; cgroup: string; uid: number; ppid: number; session: number; start: number }[]) {
  const proc = path.join(root, "proc");
  for (const row of rows) {
    const dir = path.join(proc, String(row.pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "stat"), `${row.pid} (${row.comm}) S ${row.ppid} ${row.session} ${row.session} 0 -1 4194624 312 0 0 0 3 7 0 0 20 0 1 0 ${row.start} 15396864 1580\n`);
    fs.writeFileSync(path.join(dir, "comm"), row.comm + "\n");
    fs.writeFileSync(path.join(dir, "cmdline"), row.cmdline);
    fs.writeFileSync(path.join(dir, "cgroup"), row.cgroup + "\n");
    fs.writeFileSync(path.join(dir, "status"), `Name:\t${row.comm}\nUid:\t${row.uid}\t${row.uid}\t${row.uid}\t${row.uid}\n`);
  }
  return proc;
}

/** A login session as OpenSSH leaves it: the root `[priv]` monitor leads the
 * session and its child runs as the user, unreadable. */
function sshSession(root: string, overrides: { leader?: Partial<Parameters<typeof procfs>[1][number]>; child?: Partial<Parameters<typeof procfs>[1][number]> } = {}) {
  const uid = process.getuid!(), user = os.userInfo().username, scope = `0::/user.slice/user-${uid}.slice/session-8.scope`;
  return procfs(root, [
    { pid: 52777, comm: "sshd", cmdline: `sshd: ${user} [priv]\0\0`, cgroup: scope, uid: 0, ppid: 2415, session: 52777, start: 1872, ...overrides.leader },
    { pid: 52823, comm: "sshd", cmdline: `sshd: ${user}\0\0\0\0`, cgroup: scope, uid, ppid: 52777, session: 52777, start: 1942, ...overrides.child },
  ]);
}
const SSHD_ROW = { pid: 52823, namespace: null, stamped: false, paths: [], uninspectable: "sshd" } satisfies ProcessScan["processes"][number];

test("a login session's own SSH server is recognised by its root-led lineage, and nothing that only resembles it", () => {
  const h = fixture(), uid = process.getuid!(), user = os.userInfo().username;
  const at = (name: string) => path.join(h.root, name);
  expect(loginSessionSshd(SSHD_ROW, sshSession(at("plain")))).toBeTrue();
  // OpenSSH 9.8 and later name the per-session process sshd-session.
  expect(loginSessionSshd({ ...SSHD_ROW, uninspectable: "sshd-session" }, sshSession(at("split"), {
    leader: { comm: "sshd-session", cmdline: `sshd-session: ${user} [priv]\0` },
    child: { comm: "sshd-session", cmdline: `sshd-session: ${user}@notty\0` } }))).toBeTrue();
  for (const [name, variant] of [
    // The same user, or any user other than root when the suite itself runs as root.
    ["leader-not-root", { leader: { uid: uid === 0 ? 1000 : uid } }],
    ["leader-not-priv", { leader: { cmdline: `sshd: ${user}\0` } }],
    ["other-user", { child: { cmdline: "sshd: someone-else\0" } }],
    ["other-session", { child: { cgroup: `0::/user.slice/user-${uid}.slice/session-9.scope` } }],
    ["outside-session", { leader: { cgroup: "0::/system.slice/ssh.service" }, child: { cgroup: "0::/system.slice/ssh.service" } }],
    ["not-leader", { leader: { session: 2415 } }],
    ["child-older", { child: { start: 1000 } }],
    ["renamed", { child: { comm: "bash" } }],
  ] as const) expect(loginSessionSshd(SSHD_ROW, sshSession(at(name), variant as Parameters<typeof sshSession>[1])), name).toBeFalse();
  // Only a refused row named sshd is considered at all.
  expect(loginSessionSshd({ ...SSHD_ROW, uninspectable: "custom-daemon" }, sshSession(at("named")))).toBeFalse();
  expect(loginSessionSshd({ ...SSHD_ROW, pid: 52999 }, sshSession(at("absent")))).toBeFalse();
});

test("a login session's SSH server lets expired entries go; any other unreadable process still restores all of them", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence, procRoot = sshSession(h.root);
  for (const name of ["one", "two"]) { h.write(path.join(evidence!, name, "a.txt"), 30 * DAY); h.age(path.join(evidence!, name), 30 * DAY); }
  const unknown = { pid: 2 ** 30, namespace: null, stamped: false, paths: [], uninspectable: "custom-daemon" };
  const held = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, procRoot,
    scan: () => ({ ownNamespace: null, processes: [SSHD_ROW, unknown] }) });
  expect(held).toMatchObject({ state: "deferred", errors: 1, notBefore: NOW + STORAGE_RETENTION.continueAfterMs });
  expect(fs.readdirSync(evidence!).sort()).toEqual(["one", "two"]);
  const next = NOW + STORAGE_RETENTION.continueAfterMs;
  const report = await retainStorage({ mode: "on", file: h.file, now: () => next, roots: h.storage, procRoot,
    scan: () => ({ ownNamespace: null, processes: [SSHD_ROW] }) });
  expect(report).toMatchObject({ state: "complete", errors: 0 });
  expect(report.classes["legacy-evidence"].remove).toBe(2);
  expect(fs.readdirSync(evidence!)).toEqual([]);
});

test("removal stops at the pass deadline, writes a partial report, and the next pass finishes", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence;
  for (let i = 0; i < 5; i++) { h.write(path.join(evidence!, `run-${i}`, "a.txt"), 30 * DAY); h.age(path.join(evidence!, `run-${i}`), 30 * DAY); }
  let clock = NOW;
  // Each removal takes three seconds of a ten-second pass.
  const slow = async (target: string) => { clock += 3000; fs.rmSync(target, { recursive: true, force: true }); };
  const first = await retainStorage({ mode: "on", file: h.file, now: () => clock, deadline: NOW + 10_000, roots: h.storage, scan: () => EMPTY, remove: slow });
  expect(first).toMatchObject({ state: "partial", errors: 0, notBefore: clock + STORAGE_RETENTION.continueAfterMs });
  expect(first.classes["legacy-evidence"]).toMatchObject({ remove: 4, kept: 1 });
  expect(first.items).toContainEqual(expect.objectContaining({ path: path.join(evidence!, "run-4"), action: "keep", reason: "deadline" }));
  // The entry the pass did not reach went back under its own name.
  expect(fs.readdirSync(evidence!)).toEqual(["run-4"]);
  expect(JSON.parse(fs.readFileSync(h.file, "utf8"))).toMatchObject({ state: "partial", notBefore: first.notBefore });
  clock = first.notBefore!;
  const second = await retainStorage({ mode: "on", file: h.file, now: () => clock, deadline: clock + 10_000, roots: h.storage, scan: () => EMPTY, remove: slow });
  expect(second).toMatchObject({ state: "complete", errors: 0 });
  expect(fs.readdirSync(evidence!)).toEqual([]);
});

test("a tree too large for one pass is removed entry by entry up to the deadline and its rest goes on the next pass", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence, tree = path.join(evidence!, "frames");
  for (let i = 0; i < 400; i++) h.write(path.join(tree, `batch-${i % 8}`, `frame-${i}.png`), 30 * DAY, "png");
  for (let i = 0; i < 8; i++) h.age(path.join(tree, `batch-${i}`), 30 * DAY);
  h.age(tree, 30 * DAY);
  let clock = NOW, checks = 0;
  // The real removal, under a clock that moves ten milliseconds per entry.
  const remove = (target: string, expired: () => boolean) => removeStorageTree(target, () => { checks++; clock += 10; return expired(); });
  const first = await retainStorage({ mode: "on", file: h.file, now: () => clock, deadline: NOW + 2000, roots: h.storage, scan: () => EMPTY, remove });
  expect(first).toMatchObject({ state: "partial", errors: 0 });
  expect(first.items).toContainEqual(expect.objectContaining({ path: tree, action: "keep", reason: "deadline" }));
  expect(checks).toBeLessThan(200);
  const [trash] = fs.readdirSync(evidence!);
  expect(trash).toStartWith(".delegatus-storage-trash-frames-");
  const left = fs.readdirSync(path.join(evidence!, trash!), { recursive: true }).length;
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThan(408);
  clock = first.notBefore!;
  const second = await retainStorage({ mode: "on", file: h.file, now: () => clock, roots: h.storage, scan: () => EMPTY });
  expect(second).toMatchObject({ state: "complete", errors: 0 });
  expect(second.items).toContainEqual(expect.objectContaining({ reason: "leftover-trash", action: "remove" }));
  expect(fs.readdirSync(evidence!)).toEqual([]);
});

test("removing a tree yields between entries, so a timer can end it", async () => {
  const h = fixture(), tree = path.join(h.root, "tree");
  for (let i = 0; i < 300; i++) h.write(path.join(tree, `d-${i % 10}`, `f-${i}`), 0, "x");
  let fired = false;
  setTimeout(() => { fired = true; }, 0);
  expect(await removeStorageTree(tree, () => fired)).toBeFalse();
  expect(fs.existsSync(tree)).toBeTrue();
  expect(await removeStorageTree(tree, () => false)).toBeTrue();
  expect(fs.existsSync(tree)).toBeFalse();
  // A link is removed, never followed.
  const target = h.write(path.join(h.root, "outside/keep.txt"), 0, "keep");
  fs.mkdirSync(tree); fs.symlinkSync(path.dirname(target), path.join(tree, "link"));
  expect(await removeStorageTree(tree, () => false)).toBeTrue();
  expect(fs.readFileSync(target, "utf8")).toBe("keep");
});

test("bun cache entries go after fourteen days without a read; a dry run lists them and keeps their access time", async () => {
  // Access times only move forward from the real clock, so this case anchors
  // its frozen clock there: the walk's own read must not refresh an entry.
  const NOW = Math.floor(Date.now() / 1000) * 1000;
  const h = fixture(), cache = h.storage.bunCache!;
  const age = (file: string, ms: number) => { const time = new Date(NOW - ms); fs.utimesSync(file, time, time); };
  const unused = path.join(cache, "left-pad-1.0.0"), used = path.join(cache, "react-18.2.0");
  h.write(path.join(unused, "index.js"), 0); age(path.join(unused, "index.js"), 40 * DAY); age(unused, 40 * DAY);
  h.write(path.join(used, "index.js"), 0); age(path.join(used, "index.js"), 40 * DAY);
  // Read yesterday by an install, written long ago.
  fs.utimesSync(used, new Date(NOW - DAY), new Date(NOW - 40 * DAY));
  const manifest = h.write(path.join(cache, "0123456789abcdef.npm"), 0); age(manifest, 30 * DAY);
  const dry = await retainStorage({ mode: "dry-run", file: h.file, now: () => NOW, roots: h.storage, scan: () => { throw new Error("dry run scans nothing"); } });
  expect(dry.state).toBe("dry-run");
  expect(dry.items.filter(row => row.action === "remove").map(row => path.basename(row.path)).sort()).toEqual(["0123456789abcdef.npm", "left-pad-1.0.0"]);
  expect(dry.classes["bun-cache"].remove).toBe(2);
  expect(fs.existsSync(unused) && fs.existsSync(manifest)).toBeTrue();
  // Measuring the entry read it; its access time is put back.
  expect(Math.abs(fs.statSync(unused).atimeMs - (NOW - 40 * DAY))).toBeLessThan(1000);
  const report = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY });
  expect(fs.existsSync(unused)).toBeFalse();
  expect(fs.existsSync(manifest)).toBeFalse();
  expect(fs.existsSync(path.join(used, "index.js"))).toBeTrue();
  expect(report.classes["bun-cache"]).toMatchObject({ remove: 2 });
});

test("the npm cache is cleared past its size bound and kept below it", async () => {
  const h = fixture(), cache = h.storage.npmCache!;
  for (let i = 0; i < 8; i++) h.write(path.join(cache, `content-v2/sha512/${i}`), DAY, "y".repeat(64 * 1024));
  const within = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY, limits: { npmCacheBytes: 4 * 1024 ** 2 } });
  expect(fs.existsSync(cache)).toBeTrue();
  expect(within.classes["npm-cache"]).toMatchObject({ remove: 0, kept: 1 });
  fs.rmSync(h.file);
  const over = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY, limits: { npmCacheBytes: 256 * 1024 } });
  expect(fs.existsSync(cache)).toBeFalse();
  expect(over.classes["npm-cache"].remove).toBe(1);
  expect(over.classes["npm-cache"].bytes).toBeGreaterThanOrEqual(8 * 64 * 1024);
});

test("a removal that fails leaves a quarantine the next pass removes", async () => {
  const h = fixture(), [evidence] = h.storage.legacyEvidence;
  h.write(path.join(evidence!, "stale/a.txt"), 30 * DAY); h.age(path.join(evidence!, "stale"), 30 * DAY);
  const first = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY,
    remove: async () => { throw new Error("disk went away"); } });
  expect(first.errors).toBe(1);
  const [trash] = fs.readdirSync(evidence!);
  expect(trash).toStartWith(".delegatus-storage-trash-stale-");
  fs.rmSync(h.file);
  const second = await retainStorage({ mode: "on", file: h.file, now: () => NOW, roots: h.storage, scan: () => EMPTY });
  expect(fs.readdirSync(evidence!)).toEqual([]);
  expect(second.items).toContainEqual(expect.objectContaining({ class: "legacy-evidence", reason: "leftover-trash", action: "remove" }));
});

test("a backlog past one pass continues within the hour; a finished pass waits a day; across process restarts", async () => {
  const h = fixture(), cache = h.storage.bunCache!;
  for (let i = 0; i < 10; i++) { h.write(path.join(cache, `pkg${i}-1.0.0/index.js`), 40 * DAY); h.age(path.join(cache, `pkg${i}-1.0.0`), 40 * DAY); }
  const script = path.join(h.root, "run.ts");
  fs.writeFileSync(script, `import { retainStorage } from ${JSON.stringify(path.join(import.meta.dir, "storageRetention.ts"))};
    const [file, roots, now] = process.argv.slice(2);
    const report = await retainStorage({ mode: "on", file, now: () => Number(now), roots: JSON.parse(roots),
      scan: () => ({ ownNamespace: null, processes: [] }), limits: { removalLimit: 4 } });
    console.log(JSON.stringify({ state: report.state, removed: report.classes["bun-cache"].remove, notBefore: report.notBefore }));`);
  const run = async (at: number) => {
    const child = Bun.spawn([process.execPath, script, h.file, JSON.stringify(h.storage), String(at)], { stdout: "pipe", stderr: "pipe" });
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  expect(await run(NOW)).toEqual({ state: "partial", removed: 4, notBefore: NOW + STORAGE_RETENTION.continueAfterMs });
  expect(await run(NOW + 60_000)).toMatchObject({ removed: 0 });
  expect(fs.readdirSync(cache)).toHaveLength(6);
  expect(await run(NOW + STORAGE_RETENTION.continueAfterMs)).toMatchObject({ state: "partial", removed: 4 });
  const last = NOW + 2 * STORAGE_RETENTION.continueAfterMs;
  expect(await run(last)).toEqual({ state: "complete", removed: 2, notBefore: last + DAY });
  expect(fs.readdirSync(cache)).toEqual([]);
  expect(await run(last + DAY - 1)).toMatchObject({ removed: 0 });
});

test("an installation-sized tree finishes over successive passes in a child process under the sweep helper's memory cap", async () => {
  const h = fixture(), cache = h.storage.bunCache!, [evidence] = h.storage.legacyEvidence;
  // 2,000 cache entries, 20 evidence runs of 1,000 files and one 30,000-file run, all expired.
  for (let i = 0; i < 2000; i++) {
    const entry = path.join(cache, `package-${i}-1.0.0`);
    fs.mkdirSync(path.join(entry, "lib"), { recursive: true });
    for (const name of ["package.json", "lib/index.js"]) fs.writeFileSync(path.join(entry, name), "{}");
    h.age(entry, 30 * DAY);
  }
  for (let run = 0; run < 21; run++) {
    const directory = path.join(evidence!, `run-${run}`), frames = run === 20 ? 30_000 : 1000;
    for (let frame = 0; frame < frames; frame++) {
      if (frame % 100 === 0) fs.mkdirSync(path.join(directory, `batch-${frame / 100}`), { recursive: true });
      fs.writeFileSync(path.join(directory, `batch-${Math.floor(frame / 100)}`, `frame-${frame}.txt`), "frame");
    }
    for (const entry of fs.readdirSync(directory)) {
      for (const file of fs.readdirSync(path.join(directory, entry))) h.age(path.join(directory, entry, file), 30 * DAY);
      h.age(path.join(directory, entry), 30 * DAY);
    }
    h.age(directory, 30 * DAY);
  }
  // The pass runs as the sweep helper runs it: its own process, the real
  // removal, and a clock that moves in real time from the fixture's day. Each
  // next pass starts when the last one said it may. The peak is the child's
  // own VmHWM: getrusage keeps a forked parent's peak across exec.
  const script = path.join(h.root, "passes.ts");
  fs.writeFileSync(script, `import fs from "node:fs";
    import { retainStorage } from ${JSON.stringify(path.join(import.meta.dir, "storageRetention.ts"))};
    const [file, roots, base] = process.argv.slice(2);
    const started = Date.now();
    let skipped = 0, passes = 0, removed = 0, last = null;
    const now = () => Number(base) + (Date.now() - started) + skipped;
    for (; passes < 80; passes++) {
      last = await retainStorage({ mode: "on", file, now, roots: JSON.parse(roots), scan: () => ({ ownNamespace: null, processes: [] }) });
      removed += Object.values(last.classes).reduce((sum, row) => sum + row.remove, 0);
      if (last.errors) break;
      if (last.state === "complete") break;
      skipped += Math.max(0, last.notBefore - now());
    }
    console.log(JSON.stringify({ passes: passes + 1, removed, state: last.state, errors: last.errors, peakRss: Number(/^VmHWM:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? process.resourceUsage().maxRSS) * 1024 }));`);
  const child = Bun.spawn([process.execPath, script, h.file, JSON.stringify(h.storage), String(NOW)], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, error).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  console.log(`storage retention, installation-sized: ${JSON.stringify(result)}`);
  expect(result).toMatchObject({ state: "complete", errors: 0, removed: 2021 });
  expect(result.passes).toBeGreaterThanOrEqual(Math.ceil(2021 / STORAGE_RETENTION.removalLimit));
  expect(fs.readdirSync(cache)).toEqual([]);
  expect(fs.readdirSync(evidence!)).toEqual([]);
  expect(result.peakRss).toBeLessThan(SWEEP_RSS_CAP_BYTES);
}, 240_000);

test("a test run refuses roots outside its private temp tree before any read", async () => {
  const h = fixture();
  await expect(retainStorage({ mode: "dry-run", file: h.file, now: () => NOW, roots: { ...h.storage, bunCache: "/nonexistent-storage-retention-root/cache" },
    scan: () => EMPTY })).rejects.toThrow("outside its private temp root");
  expect(fs.existsSync(h.file)).toBeFalse();
});
